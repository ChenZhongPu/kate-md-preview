import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { renderMarkdown } from "./renderer.mjs";
import { getCacheRoot } from "./browser.mjs";
import { canonicalizePath, createTrustStore, getPathIdentity, writeFileAtomic0600 } from "./trust.mjs";
import { isPreviewSecurityLevel, LOOPBACK_IMAGE_HOSTS, PREVIEW_SECURITY } from "./preview-security.mjs";
import { getUserDropDirectories } from "./user-directories.mjs";
import { createWorkspaces } from "./workspace.mjs";

const require = createRequire(import.meta.url);
const pkg = require("../package.json");
const ASSETS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "assets");

// Bump when a daemon from the same package version must no longer serve this CLI.
export const DAEMON_PROTOCOL_VERSION = 5;

const IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const MAX_OPEN_BODY_BYTES = 64 * 1024;
const MAX_TRUST_BODY_BYTES = 4 * 1024;
const FILE_CHECK_MS = 2000;
const SESSION_EXPIRED_MESSAGE = "The preview file or folder changed. Reopen the Markdown file to start a new preview.";
const SESSION_EXPIRED_EVENT = "event: session-expired\ndata: {}\n\n";

export function getStateFilePath({ env = process.env, platform = process.platform } = {}) {
  if (env.XDG_RUNTIME_DIR) {
    return path.join(env.XDG_RUNTIME_DIR, "kate-md-preview.json");
  }
  return path.join(getCacheRoot({ platform, env }), "daemon.json");
}

const MIME_TYPES = {
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".pdf": "application/pdf",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".ogg": "audio/ogg",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
};

const MARKDOWN_EXTS = new Set([".md", ".markdown", ".mdown", ".mkd", ".mdx"]);

// Strict static file allowlist for files served inside a previewed repository/folder.
// Excludes .html/.htm/.js/.json/.env/source code to prevent same-origin script execution and secret leakage.
const SAFE_STATIC_EXTS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif", ".ico", ".bmp",
  ".svg", ".mp4", ".webm", ".ogg", ".mp3", ".wav", ".pdf",
]);

const ALLOWED_DOT_SEGMENTS = new Set([".github"]);

const SENSITIVE_FILE_PATTERNS = [
  /^id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?$/i,
  /\.(?:pem|key|p12|pfx|kdbx|jks)$/i,
];

function isMarkdownFile(filePath) {
  return MARKDOWN_EXTS.has(path.extname(filePath).toLowerCase());
}

function isSensitiveRelPath(relPath) {
  const segments = relPath.split(/[\\/]/).filter(Boolean);
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const lower = seg.toLowerCase();
    // Block all hidden dotfiles/dot-directories inside a session except .github
    if (seg.startsWith(".") && !ALLOWED_DOT_SEGMENTS.has(lower)) return true;
    if (i === segments.length - 1) {
      if (SENSITIVE_FILE_PATTERNS.some((re) => re.test(seg))) return true;
    }
  }
  return false;
}

export function getDefaultRestrictedDirs({
  homeDir = os.homedir(),
  tmpDir = os.tmpdir(),
  platform = process.platform,
  env = process.env,
} = {}) {
  const dirs = new Set();
  const candidates = [
    homeDir,
    tmpDir,
    path.parse(homeDir).root,
    path.parse(tmpDir).root,
    path.join(homeDir, "Downloads"),
    path.join(homeDir, "Desktop"),
    path.join(homeDir, "Public"),
    ...getUserDropDirectories({ platform, env, homeDir }),
  ];
  for (const candidate of candidates) {
    if (candidate) dirs.add(canonicalizePath(candidate));
  }
  return dirs;
}

function resolveSessionScope(realFile, restrictedDirs) {
  const fsRoot = path.parse(realFile).root;
  const parentDir = path.dirname(realFile);
  const restrictedIdentities = new Set([...restrictedDirs].map(getPathIdentity).filter(Boolean));

  function isRestricted(dir) {
    return dir === fsRoot || restrictedDirs.has(dir) || restrictedIdentities.has(getPathIdentity(dir));
  }

  let cur = parentDir;
  for (let i = 0; i < 20; i++) {
    // Never climb into or accept filesystem root, $HOME, /tmp, or shared drop folders as a repo root
    if (isRestricted(cur)) {
      break;
    }
    if (fs.existsSync(path.join(cur, ".git"))) {
      return { rootDir: cur, trustTarget: cur, singleFile: null };
    }
    cur = path.dirname(cur);
  }

  if (isRestricted(parentDir)) {
    // Shared/top-level directory without a dedicated repo: lock session & trust to this single file
    return { rootDir: parentDir, trustTarget: realFile, singleFile: realFile };
  }

  return { rootDir: parentDir, trustTarget: parentDir, singleFile: null };
}

function pathComponents(absPath) {
  return absPath.slice(path.parse(absPath).root.length).split(path.sep).filter(Boolean);
}

function relativeToSessionRoot(realTarget, session) {
  const components = pathComponents(realTarget);
  if (components.length < session.rootDepth) return null;
  const root = path.parse(realTarget).root;
  const ancestor = path.join(root, ...components.slice(0, session.rootDepth));
  return getPathIdentity(ancestor) === session.rootIdentity
    ? components.slice(session.rootDepth).join(path.sep)
    : null;
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function contentHash(str) {
  return crypto.createHash("sha1").update(str).digest("hex");
}

function timingSafeEqualStr(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function readBodyWithLimit(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const contentLength = Number(req.headers["content-length"]);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      const err = new Error("Payload too large");
      err.code = "PAYLOAD_TOO_LARGE";
      req.pause();
      reject(err);
      return;
    }
    let total = 0;
    let exceeded = false;
    const chunks = [];
    req.on("data", (chunk) => {
      if (exceeded) return;
      total += chunk.length;
      if (total > maxBytes) {
        exceeded = true;
        chunks.length = 0;
        req.pause();
        const err = new Error("Payload too large");
        err.code = "PAYLOAD_TOO_LARGE";
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!exceeded) resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", (err) => {
      if (!exceeded) reject(err);
    });
  });
}

function resolveAssets() {
  const katexCss = require.resolve("katex/dist/katex.min.css");
  const katexFontsDir = path.join(path.dirname(katexCss), "fonts");
  const assetMap = new Map([
    [
      "/assets/github-markdown-light.css",
      require.resolve("github-markdown-css/github-markdown-light.css"),
    ],
    [
      "/assets/github-markdown-dark.css",
      require.resolve("github-markdown-css/github-markdown-dark.css"),
    ],
    [
      "/assets/hljs-light.css",
      require.resolve("highlight.js/styles/github.min.css"),
    ],
    [
      "/assets/hljs-dark.css",
      require.resolve("highlight.js/styles/github-dark.min.css"),
    ],
    ["/assets/katex/katex.min.css", katexCss],
    ["/assets/icon.svg", path.join(ASSETS_DIR, "icon.svg")],
    ["/assets/icon-256.png", path.join(ASSETS_DIR, "icon-256.png")],
    ["/favicon.ico", path.join(ASSETS_DIR, "kate-md-preview.ico")],
    ["/assets/preview.js", path.join(ASSETS_DIR, "preview.js")],
    ["/assets/redirect.js", path.join(ASSETS_DIR, "redirect.js")],
    ["/assets/workspace.js", path.join(ASSETS_DIR, "workspace.js")],
    ["/assets/workspace.css", path.join(ASSETS_DIR, "workspace.css")],
  ]);
  return { assetMap, katexFontsDir };
}

const WEB_MANIFEST = JSON.stringify({
  name: "Markdown Preview",
  short_name: "MD Preview",
  display: "standalone",
  icons: [
    { src: "/assets/icon-256.png", sizes: "256x256", type: "image/png" },
    { src: "/favicon.ico", sizes: "16x16 32x32 48x48 256x256", type: "image/x-icon" },
    { src: "/assets/icon.svg", sizes: "any", type: "image/svg+xml" },
  ],
});

const BASE_SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Cross-Origin-Opener-Policy": "same-origin",
  "X-Frame-Options": "DENY",
};

function buildPreviewCsp(securityLevel, embedded = false) {
  const imgSources = securityLevel === PREVIEW_SECURITY.DEFAULT ? ["'self'", "data:"] : ["'self'", "https:", "data:"];
  if (securityLevel === PREVIEW_SECURITY.LOCAL_HTTP) {
    imgSources.push(...LOOPBACK_IMAGE_HOSTS.map((host) => `http://${host}:*`));
  }
  return [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    `img-src ${imgSources.join(" ")}`,
    "font-src 'self'",
    "connect-src 'self'",
    "media-src 'self'",
    "manifest-src 'self'",
    "object-src 'none'",
    "frame-src 'none'",
    `frame-ancestors '${embedded ? "self" : "none"}'`,
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
}

function buildWorkspaceHtml(id, csrfToken) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="kmp-workspace" content="${id}">
  <meta name="kmp-csrf" content="${csrfToken}">
  <title>Markdown Preview</title>
  <link rel="icon" href="/favicon.ico">
  <link rel="manifest" href="/manifest.webmanifest">
  <link rel="stylesheet" href="/assets/workspace.css">
  <script src="/assets/workspace.js" defer></script>
</head>
<body>
  <div id="tabs" role="tablist" aria-label="Open Markdown files"></div>
  <main id="viewer" role="tabpanel">
    <p id="status" role="status">Connecting to Markdown Preview…</p>
  </main>
</body>
</html>`;
}

function buildRedirectCsp() {
  return [
    "default-src 'none'",
    "script-src 'self'",
    "img-src 'self'",
    "manifest-src 'self'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
  ].join("; ");
}

const SECURITY_OPTIONS = [
  [PREVIEW_SECURITY.DEFAULT, "Default Protection", "Load images served by the preview."],
  [PREVIEW_SECURITY.HTTPS, "Allow HTTPS", "Also load remote HTTPS images."],
  [PREVIEW_SECURITY.LOCAL_HTTP, "Allow Local HTTP", "Also load HTTP images from localhost and 127.0.0.1."],
];

function buildPageHtml({
  title,
  relPath,
  sessionId,
  encodedRelPath,
  renderedHtml,
  hash,
  port,
  pid,
  csrfToken,
  securityLevel,
  securityPath,
  singleFile,
  remoteImages,
  blockedRemoteImages,
  offlineForced,
}) {
  const fragmentUrl = `/api/fragment?session=${encodeURIComponent(sessionId)}&file=${encodeURIComponent(encodedRelPath)}`;
  const eventsUrl = `/api/events?session=${encodeURIComponent(sessionId)}&file=${encodeURIComponent(encodedRelPath)}&level=${securityLevel}`;

  return `<!DOCTYPE html>
<html lang="en" data-theme="auto">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="referrer" content="no-referrer" />
  <meta name="kmp-csrf" content="${escapeHtml(csrfToken)}" />
  <title>${escapeHtml(title)} — Markdown Preview</title>
  <link rel="icon" href="/favicon.ico" sizes="any" />
  <link rel="icon" type="image/png" sizes="256x256" href="/assets/icon-256.png" />
  <link rel="icon" type="image/svg+xml" href="/assets/icon.svg" />
  <link rel="manifest" href="/manifest.webmanifest" />
  <link id="gh-css-light" rel="stylesheet" href="/assets/github-markdown-light.css" media="(prefers-color-scheme: light)" />
  <link id="gh-css-dark" rel="stylesheet" href="/assets/github-markdown-dark.css" media="(prefers-color-scheme: dark)" />
  <link id="hljs-css-light" rel="stylesheet" href="/assets/hljs-light.css" media="(prefers-color-scheme: light)" />
  <link id="hljs-css-dark" rel="stylesheet" href="/assets/hljs-dark.css" media="(prefers-color-scheme: dark)" />
  <link rel="stylesheet" href="/assets/katex/katex.min.css" />
  <style>
    :root {
      --page-bg: #ffffff;
      --page-fg: #1f2328;
      --bar-bg: rgba(246, 248, 250, 0.9);
      --bar-border: #d0d7de;
      --chip-bg: rgba(175, 184, 193, 0.16);
      --chip-hover: rgba(175, 184, 193, 0.28);
      --thumb-shadow: 0 1px 2px rgba(31, 35, 40, 0.12);
      --drawer-bg: rgba(255, 255, 255, 0.94);
      --drawer-shadow: 0 8px 24px rgba(31, 35, 40, 0.12), 0 1px 3px rgba(31, 35, 40, 0.06);
      --muted-fg: #656d76;
      --alert-note: #0969da;
      --alert-tip: #1a7f37;
      --alert-important: #8250df;
      --alert-warning: #9a6700;
      --alert-caution: #cf222e;
      --trust-warn-bg: rgba(154, 103, 0, 0.1);
      --trust-warn-border: rgba(154, 103, 0, 0.35);
      --trust-ok-bg: rgba(26, 127, 55, 0.1);
      --trust-ok-border: rgba(26, 127, 55, 0.32);
      --pele-bg: #ffffff;
      --pele-fg: #1f2328;
      --pele-muted: #59636e;
      --pele-line: #59636e;
      --pele-surface: #f6f8fa;
      --pele-surface-alt: #ddf4ff;
      --pele-border: #d0d7de;
      --pele-accent: #0969da;
    }

    @media (prefers-color-scheme: dark) {
      :root[data-theme="auto"] {
        --page-bg: #0d1117;
        --page-fg: #e6edf3;
        --bar-bg: rgba(22, 27, 34, 0.9);
        --bar-border: #30363d;
        --chip-bg: rgba(110, 118, 129, 0.18);
        --chip-hover: rgba(110, 118, 129, 0.32);
        --thumb-shadow: 0 1px 2px rgba(0, 0, 0, 0.45);
        --drawer-bg: rgba(22, 27, 34, 0.94);
        --drawer-shadow: 0 10px 28px rgba(0, 0, 0, 0.45), 0 1px 3px rgba(0, 0, 0, 0.3);
        --muted-fg: #8b949e;
        --alert-note: #4493f8;
        --alert-tip: #3fb950;
        --alert-important: #ab7df8;
        --alert-warning: #d29922;
        --alert-caution: #f85149;
        --trust-warn-bg: rgba(210, 153, 34, 0.14);
        --trust-warn-border: rgba(210, 153, 34, 0.38);
        --trust-ok-bg: rgba(63, 185, 80, 0.12);
        --trust-ok-border: rgba(63, 185, 80, 0.34);
        --pele-bg: #0d1117;
        --pele-fg: #e6edf3;
        --pele-muted: #8b949e;
        --pele-line: #8b949e;
        --pele-surface: #161b22;
        --pele-surface-alt: #1f2937;
        --pele-border: #30363d;
        --pele-accent: #58a6ff;
      }
    }

    :root[data-theme="dark"] {
      --page-bg: #0d1117;
      --page-fg: #e6edf3;
      --bar-bg: rgba(22, 27, 34, 0.9);
      --bar-border: #30363d;
      --chip-bg: rgba(110, 118, 129, 0.18);
      --chip-hover: rgba(110, 118, 129, 0.32);
      --thumb-shadow: 0 1px 2px rgba(0, 0, 0, 0.45);
      --drawer-bg: rgba(22, 27, 34, 0.94);
      --drawer-shadow: 0 10px 28px rgba(0, 0, 0, 0.45), 0 1px 3px rgba(0, 0, 0, 0.3);
      --muted-fg: #8b949e;
      --alert-note: #4493f8;
      --alert-tip: #3fb950;
      --alert-important: #ab7df8;
      --alert-warning: #d29922;
      --alert-caution: #f85149;
      --trust-warn-bg: rgba(210, 153, 34, 0.14);
      --trust-warn-border: rgba(210, 153, 34, 0.38);
      --trust-ok-bg: rgba(63, 185, 80, 0.12);
      --trust-ok-border: rgba(63, 185, 80, 0.34);
      --pele-bg: #0d1117;
      --pele-fg: #e6edf3;
      --pele-muted: #8b949e;
      --pele-line: #8b949e;
      --pele-surface: #161b22;
      --pele-surface-alt: #1f2937;
      --pele-border: #30363d;
      --pele-accent: #58a6ff;
    }

    * { box-sizing: border-box; }

    body {
      margin: 0;
      background: var(--page-bg);
      color: var(--page-fg);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans", Helvetica, Arial, sans-serif;
    }

    .topbar {
      position: sticky;
      top: 0;
      z-index: 20;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 6px 16px;
      background: var(--bar-bg);
      backdrop-filter: blur(8px);
      border-bottom: 1px solid var(--bar-border);
      font-size: 12px;
      color: var(--muted-fg);
    }

    .topbar-left {
      display: flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
    }

    .status-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: #2da44e;
      flex: none;
    }

    .status-dot.disconnected { background: #d29922; }

    .session-expired {
      margin: 10px 16px;
      padding: 8px 12px;
      border: 1px solid var(--trust-warn-border);
      border-radius: 6px;
      background: var(--trust-warn-bg);
      color: var(--page-fg);
      font-size: 13px;
    }

    .filepath {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    }

    .server-meta {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      flex: none;
    }

    .meta-toggle {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 20px;
      height: 20px;
      padding: 0;
      border: none;
      border-radius: 5px;
      background: transparent;
      color: var(--muted-fg);
      opacity: 0.62;
      cursor: pointer;
      transition: opacity 0.15s ease, background-color 0.15s ease, color 0.15s ease;
    }

    .meta-toggle:hover,
    .meta-toggle[aria-expanded="true"] {
      opacity: 1;
      background: var(--chip-bg);
      color: var(--page-fg);
    }

    .meta-toggle:focus-visible {
      outline: 1.5px solid var(--alert-note);
      outline-offset: 1px;
    }

    .meta-pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 2px 8px;
      border-radius: 999px;
      border: 1px solid var(--bar-border);
      background: var(--chip-bg);
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 11px;
      font-variant-numeric: tabular-nums;
      line-height: 1.4;
      color: var(--muted-fg);
      user-select: text;
      white-space: nowrap;
      animation: meta-fade-in 0.14s ease;
    }

    .meta-pill[hidden] { display: none; }
    .meta-pill strong { font-weight: 500; color: var(--page-fg); }
    .meta-sep { opacity: 0.45; user-select: none; }

    @keyframes meta-fade-in {
      from { opacity: 0; transform: translateX(-3px); }
      to { opacity: 1; transform: translateX(0); }
    }

    .topbar-actions {
      display: flex;
      align-items: center;
      gap: 6px;
      flex: none;
    }

    .trust-btn {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      height: 26px;
      padding: 0 9px;
      border-radius: 999px;
      border: 1px solid var(--bar-border);
      background: var(--chip-bg);
      color: var(--muted-fg);
      font-size: 11px;
      font-weight: 500;
      white-space: nowrap;
      cursor: pointer;
      transition: opacity 0.15s ease, color 0.15s ease, background-color 0.15s ease, border-color 0.15s ease;
    }

    .trust-btn[hidden] { display: none; }

    .trust-btn[data-state="blocked"] {
      color: var(--alert-warning);
      background: var(--trust-warn-bg);
      border-color: var(--trust-warn-border);
    }

    .trust-btn[data-state="blocked"]:hover {
      background: var(--page-bg);
      border-color: var(--alert-warning);
    }

    .trust-btn[data-state="trusted"] {
      color: var(--alert-tip);
      background: var(--trust-ok-bg);
      border-color: var(--trust-ok-border);
      opacity: 0.85;
    }

    .trust-btn[data-state="trusted"]:hover {
      opacity: 1;
      background: var(--page-bg);
    }

    .trust-btn:disabled {
      cursor: default;
      opacity: 0.65;
    }

    .trust-menu {
      position: absolute;
      top: calc(100% + 6px);
      right: 12px;
      width: min(340px, calc(100vw - 24px));
      box-sizing: border-box;
      padding: 12px;
      border: 1px solid var(--bar-border);
      border-radius: 9px;
      background: var(--page-bg);
      box-shadow: 0 6px 18px rgba(0, 0, 0, 0.18);
      font-size: 13px;
    }

    .trust-scope {
      margin: 4px 0 10px;
      color: var(--muted-fg);
      overflow-wrap: anywhere;
    }

    .trust-option {
      display: block;
      width: 100%;
      padding: 7px 9px;
      border: 1px solid transparent;
      border-radius: 5px;
      color: inherit;
      background: transparent;
      font: inherit;
      text-align: left;
      cursor: pointer;
    }

    .trust-option:hover,
    .trust-option[aria-pressed="true"] { background: var(--chip-bg); }
    .trust-option[aria-pressed="true"] { border-color: var(--alert-note); }
    .trust-option[aria-pressed="true"] strong::after { content: " ✓"; }
    .trust-option span { display: block; margin-top: 2px; color: var(--muted-fg); font-size: 12px; }
    .trust-error { margin: 6px 0 0; color: var(--alert-caution); }

    .trust-btn:focus-visible,
    .trust-option:focus-visible,
    .theme-opt:focus-visible,
    .outline-toggle:focus-visible,
    .width-toggle:focus-visible,
    .zoom-btn:focus-visible {
      outline: 1.5px solid var(--alert-note);
      outline-offset: 1px;
    }

    .theme-switch {
      display: inline-flex;
      align-items: center;
      gap: 2px;
      padding: 2px;
      border-radius: 999px;
      border: 1px solid var(--bar-border);
      background: var(--chip-bg);
    }

    .theme-opt {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 24px;
      height: 20px;
      padding: 0;
      border: none;
      border-radius: 999px;
      background: transparent;
      color: var(--muted-fg);
      opacity: 0.65;
      cursor: pointer;
      transition: opacity 0.15s ease, color 0.15s ease, background-color 0.15s ease, box-shadow 0.15s ease;
    }

    .theme-opt:hover { opacity: 1; color: var(--page-fg); }

    .theme-opt[aria-checked="true"] {
      opacity: 1;
      background: var(--page-bg);
      color: var(--page-fg);
      box-shadow: var(--thumb-shadow);
    }

    .zoom-control {
      display: inline-flex;
      align-items: center;
      gap: 1px;
      height: 26px;
      padding: 2px;
      border-radius: 999px;
      border: 1px solid var(--bar-border);
      background: var(--chip-bg);
    }

    .zoom-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      height: 20px;
      padding: 0;
      border: none;
      border-radius: 999px;
      background: transparent;
      color: var(--muted-fg);
      opacity: 0.72;
      cursor: pointer;
      transition: opacity 0.15s ease, color 0.15s ease, background-color 0.15s ease;
    }

    .zoom-btn.zoom-step { width: 20px; }

    .zoom-btn.zoom-reset {
      min-width: 38px;
      padding: 0 5px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 11px;
      font-variant-numeric: tabular-nums;
      letter-spacing: -0.02em;
    }

    .zoom-btn.zoom-reset.is-zoomed { color: var(--page-fg); opacity: 1; }
    .zoom-btn:hover:not(:disabled) { opacity: 1; color: var(--page-fg); background: var(--page-bg); }
    .zoom-btn:disabled { opacity: 0.28; cursor: default; }

    .outline-toggle {
      position: fixed;
      top: 84px;
      right: 10px;
      z-index: 25;
      display: flex;
      flex-direction: column;
      align-items: flex-end;
      gap: 6px;
      padding: 10px 8px;
      border: 1px solid transparent;
      border-radius: 10px;
      background: transparent;
      cursor: pointer;
      transition: background-color 0.16s ease, border-color 0.16s ease, opacity 0.16s ease;
    }

    .outline-toggle[hidden] { display: none; }

    .outline-toggle:hover {
      background: var(--drawer-bg);
      border-color: var(--bar-border);
      backdrop-filter: blur(8px);
      box-shadow: var(--thumb-shadow);
    }

    .outline-bar {
      display: block;
      height: 2px;
      border-radius: 999px;
      background: var(--muted-fg);
      opacity: 0.34;
      transition: opacity 0.16s ease, background-color 0.16s ease, width 0.16s ease;
    }

    .outline-bar.d0 { width: 16px; }
    .outline-bar.d1 { width: 12px; }
    .outline-bar.d2 { width: 8px; }
    .outline-toggle:hover .outline-bar { opacity: 0.65; }
    .outline-bar.active, .outline-toggle:hover .outline-bar.active { opacity: 1; background: var(--page-fg); }

    .outline-close {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 20px;
      height: 20px;
      padding: 0;
      border: none;
      border-radius: 5px;
      background: transparent;
      color: var(--muted-fg);
      opacity: 0.65;
      cursor: pointer;
      transition: opacity 0.15s ease, color 0.15s ease, background-color 0.15s ease;
    }

    .outline-close:hover { opacity: 1; color: var(--page-fg); background: var(--chip-bg); }
    .outline-close:focus-visible { outline: 1.5px solid var(--alert-note); outline-offset: 1px; }
    .outline-header-left { display: inline-flex; align-items: center; gap: 6px; }

    .width-toggle {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 28px;
      height: 26px;
      padding: 0;
      border-radius: 999px;
      border: 1px solid var(--bar-border);
      background: var(--chip-bg);
      color: var(--muted-fg);
      opacity: 0.78;
      cursor: pointer;
      transition: opacity 0.15s ease, color 0.15s ease, background-color 0.15s ease, box-shadow 0.15s ease;
    }

    .width-toggle:hover { opacity: 1; color: var(--page-fg); }
    .width-toggle[aria-pressed="true"] {
      opacity: 1;
      background: var(--page-bg);
      color: var(--page-fg);
      box-shadow: var(--thumb-shadow);
    }

    .page-layout { position: relative; }

    .container {
      max-width: 1012px;
      margin: 0 auto;
      padding: 32px 44px 64px 32px;
    }

    :root[data-width="wide"] .container {
      max-width: none;
      width: 100%;
      padding: 32px 52px 64px 44px;
    }

    @media (max-width: 767px) {
      .container, :root[data-width="wide"] .container { padding: 16px 36px 48px 16px; }
    }

    .outline-panel[hidden] { display: none; }

    .outline-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 2px 8px 8px;
      font-size: 11px;
      font-weight: 600;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      color: var(--muted-fg);
    }

    .outline-count {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 10px;
      font-weight: 500;
      font-variant-numeric: tabular-nums;
      padding: 1px 6px;
      border-radius: 999px;
      background: var(--chip-bg);
      color: var(--muted-fg);
    }

    .outline-nav { display: flex; flex-direction: column; gap: 1px; }

    .outline-link {
      display: block;
      padding: 4px 8px 4px calc(10px + var(--depth, 0) * 12px);
      border-left: 2px solid transparent;
      border-radius: 0 5px 5px 0;
      font-size: 12.5px;
      line-height: 1.45;
      color: var(--muted-fg);
      text-decoration: none;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      transition: color 0.12s ease, background-color 0.12s ease, border-color 0.12s ease;
    }

    .outline-link:hover { color: var(--page-fg); background: var(--chip-bg); }
    .outline-link.active {
      color: var(--page-fg);
      font-weight: 500;
      border-left-color: var(--alert-note);
      background: var(--chip-bg);
    }

    .outline-empty { padding: 8px; font-size: 12px; color: var(--muted-fg); opacity: 0.75; }

    @media (min-width: 1280px) {
      .page-layout.outline-open {
        display: flex;
        justify-content: center;
        align-items: flex-start;
        gap: 24px;
        max-width: 1320px;
        margin: 0 auto;
        padding-right: 24px;
      }

      :root[data-width="wide"] .page-layout.outline-open {
        max-width: none;
        width: 100%;
        padding-right: 32px;
      }

      .page-layout.outline-open .container { flex: 1 1 auto; min-width: 0; margin: 0; }

      .page-layout.outline-open .outline-panel {
        position: sticky;
        top: 52px;
        width: 248px;
        flex: none;
        max-height: calc(100vh - 68px);
        overflow-y: auto;
        margin-top: 28px;
        padding: 2px 0 16px 12px;
        border-left: 1px solid var(--bar-border);
      }
    }

    @media (max-width: 1279px) {
      .outline-panel {
        position: fixed;
        top: 44px;
        right: 14px;
        z-index: 30;
        width: min(272px, calc(100vw - 28px));
        max-height: calc(100vh - 64px);
        overflow-y: auto;
        padding: 10px 8px 10px;
        border-radius: 10px;
        border: 1px solid var(--bar-border);
        background: var(--drawer-bg);
        backdrop-filter: blur(12px);
        box-shadow: var(--drawer-shadow);
        animation: outline-pop 0.14s ease;
      }
    }

    @keyframes outline-pop {
      from { opacity: 0; transform: translateY(-4px); }
      to { opacity: 1; transform: translateY(0); }
    }

    .markdown-body [id] { scroll-margin-top: 52px; }
    .markdown-body { background: transparent !important; }

    .markdown-body .kmp-blocked-img {
      display: inline-block;
      padding: 2px 8px;
      margin: 2px;
      border-radius: 5px;
      border: 1px dashed var(--bar-border);
      background: var(--chip-bg);
      color: var(--muted-fg);
      font-size: 11px;
      line-height: 1.4;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      vertical-align: middle;
    }

    .markdown-body div[align="center"],
    .markdown-body p[align="center"] { text-align: center; }
    .markdown-body div[align="center"] > p,
    .markdown-body div[align="center"] > h1,
    .markdown-body div[align="center"] > h2,
    .markdown-body div[align="center"] > h3 { text-align: center; }
    .markdown-body div[align="center"] img { display: inline-block; vertical-align: middle; }

    .markdown-body pre.hljs { padding: 16px; overflow: auto; border-radius: 6px; }
    .markdown-body pre.hljs code { background: transparent; padding: 0; }

    .markdown-body .markdown-alert {
      padding: 0.5rem 1rem;
      margin-bottom: 16px;
      color: inherit;
      border-left: 0.25em solid var(--alert-note);
    }
    .markdown-body .markdown-alert > :first-child { margin-top: 0; }
    .markdown-body .markdown-alert > :last-child { margin-bottom: 0; }
    .markdown-body .markdown-alert .markdown-alert-title {
      display: flex;
      font-weight: 600;
      align-items: center;
      line-height: 1;
      margin-bottom: 8px;
    }
    .markdown-body .markdown-alert .markdown-alert-title svg { margin-right: 8px; fill: currentColor; flex: none; }
    .markdown-body .markdown-alert-note { border-left-color: var(--alert-note); }
    .markdown-body .markdown-alert-note .markdown-alert-title { color: var(--alert-note); }
    .markdown-body .markdown-alert-tip { border-left-color: var(--alert-tip); }
    .markdown-body .markdown-alert-tip .markdown-alert-title { color: var(--alert-tip); }
    .markdown-body .markdown-alert-important { border-left-color: var(--alert-important); }
    .markdown-body .markdown-alert-important .markdown-alert-title { color: var(--alert-important); }
    .markdown-body .markdown-alert-warning { border-left-color: var(--alert-warning); }
    .markdown-body .markdown-alert-warning .markdown-alert-title { color: var(--alert-warning); }
    .markdown-body .markdown-alert-caution { border-left-color: var(--alert-caution); }
    .markdown-body .markdown-alert-caution .markdown-alert-title { color: var(--alert-caution); }

    .markdown-body .math-block { margin: 16px 0; overflow-x: auto; overflow-y: hidden; padding: 4px 0; }
    .markdown-body .katex-display { margin: 0.4em 0; }

    .markdown-body .pele-mermaid { margin: 16px 0; max-width: 100%; overflow-x: auto; }
    .markdown-body .pele-mermaid-diagram > svg { display: block; margin: 0 auto; max-width: 100%; height: auto; }
    .markdown-body .pele-mermaid-error { color: var(--alert-caution); font-size: 13px; margin-bottom: 6px; }

    .markdown-body ul.contains-task-list { list-style: none; padding-left: 1.5em; }
    .markdown-body .task-list-item-checkbox { margin: 0 0.4em 0.2em -1.4em; vertical-align: middle; }
  </style>
</head>
<body
  data-fragment-url="${escapeHtml(fragmentUrl)}"
  data-events-url="${escapeHtml(eventsUrl)}"
  data-session-id="${escapeHtml(sessionId)}"
  data-content-hash="${hash}"
  data-trusted="${securityLevel !== PREVIEW_SECURITY.DEFAULT}"
  data-security-level="${securityLevel}"
  data-remote-images="${remoteImages}"
  data-blocked-remote-images="${blockedRemoteImages}"
  data-offline-forced="${offlineForced ? "true" : "false"}"
>
  <header class="topbar">
    <div class="topbar-left">
      <span id="status-dot" class="status-dot" title="Live reload connected"></span>
      <span class="filepath" title="${escapeHtml(relPath)}">${escapeHtml(relPath)}</span>
      <span class="server-meta">
        <button id="meta-toggle" class="meta-toggle" type="button" aria-expanded="false" aria-controls="server-meta-pill" title="Show server port and PID">
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <circle cx="8" cy="8" r="6.25" />
            <path d="M8 7.25v3.5" />
            <circle cx="8" cy="4.85" r="0.6" fill="currentColor" stroke="none" />
          </svg>
        </button>
        <span id="server-meta-pill" class="meta-pill" hidden>
          <span>port <strong>${escapeHtml(port)}</strong></span>
          <span class="meta-sep">·</span>
          <span>pid <strong>${escapeHtml(pid)}</strong></span>
        </span>
      </span>
    </div>
    <div class="topbar-actions">
      <button id="trust-btn" class="trust-btn" type="button" aria-expanded="false" aria-controls="trust-menu" hidden>
        <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M8 1.75L2.75 4v3.8c0 3.25 2.25 5.85 5.25 6.45 3-.6 5.25-3.2 5.25-6.45V4L8 1.75z" />
        </svg>
        <span id="trust-label">${offlineForced ? "Offline" : "Preview Security"}</span>
      </button>
      <div id="trust-menu" class="trust-menu" role="group" aria-label="Preview security" hidden>
        <strong>Preview security</strong>
        <p class="trust-scope">${singleFile ? "File" : "Folder"} <code>${escapeHtml(securityPath)}</code></p>
        ${SECURITY_OPTIONS.map(([level, label, description]) => `
          <button type="button" class="trust-option" data-security-level="${level}" aria-pressed="${level === securityLevel}">
            <strong>${label}</strong><span>${description}</span>
          </button>`).join("")}
        <p class="trust-error" role="status" hidden>Could not save the security setting. Reopen the preview and try again.</p>
      </div>
      <div id="zoom-control" class="zoom-control" role="group" aria-label="Zoom">
        <button id="zoom-out" class="zoom-btn zoom-step" type="button" aria-label="Zoom out" title="Zoom out (Ctrl+-)">
          <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true">
            <path d="M3.25 8h9.5" />
          </svg>
        </button>
        <button id="zoom-reset" class="zoom-btn zoom-reset" type="button" aria-label="Reset zoom" title="Reset zoom (Ctrl+0)">100%</button>
        <button id="zoom-in" class="zoom-btn zoom-step" type="button" aria-label="Zoom in" title="Zoom in (Ctrl+=)">
          <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true">
            <path d="M8 3.25v9.5M3.25 8h9.5" />
          </svg>
        </button>
      </div>
      <button id="width-toggle" class="width-toggle" type="button" aria-pressed="false" aria-label="Toggle full width" title="Full width">
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M5 4.75L1.75 8 5 11.25M11 4.75L14.25 8 11 11.25M2.25 8h11.5" />
        </svg>
      </button>
      <div id="theme-switch" class="theme-switch" role="radiogroup" aria-label="Color theme">
        <button class="theme-opt" type="button" role="radio" data-theme-opt="auto" aria-checked="true" aria-label="System theme" title="Theme: System">
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <rect x="2" y="2.75" width="12" height="8.5" rx="1.5" />
            <path d="M5.5 13.75h5M8 11.25v2.5" />
          </svg>
        </button>
        <button class="theme-opt" type="button" role="radio" data-theme-opt="light" aria-checked="false" aria-label="Light theme" title="Theme: Light">
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <circle cx="8" cy="8" r="2.75" />
            <path d="M8 1.75v1.5M8 12.75v1.5M1.75 8h1.5M12.75 8h1.5M3.58 3.58l1.06 1.06M11.36 11.36l1.06 1.06M12.42 3.58l-1.06 1.06M4.64 11.36l-1.06 1.06" />
          </svg>
        </button>
        <button class="theme-opt" type="button" role="radio" data-theme-opt="dark" aria-checked="false" aria-label="Dark theme" title="Theme: Dark">
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M13.25 9.85A5.5 5.5 0 0 1 6.15 2.75a5.5 5.5 0 1 0 7.1 7.1z" />
          </svg>
        </button>
      </div>
    </div>
  </header>
  <p id="kmp-session-expired" class="session-expired" role="status" hidden>${SESSION_EXPIRED_MESSAGE}</p>
  <div id="page-layout" class="page-layout">
    <main class="container">
      <article id="markdown-body" class="markdown-body">${renderedHtml}</article>
    </main>
    <button id="outline-toggle" class="outline-toggle" type="button" aria-expanded="false" aria-controls="outline-panel" aria-label="Show document outline" title="Show outline" hidden></button>
    <aside id="outline-panel" class="outline-panel" aria-label="Document outline" hidden>
      <div class="outline-header">
        <span class="outline-header-left">
          <span>Outline</span>
          <span id="outline-count" class="outline-count">0</span>
        </span>
        <button id="outline-close" class="outline-close" type="button" aria-label="Hide document outline" title="Hide outline (Esc)">
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true">
            <path d="M4 4l8 8M12 4l-8 8" />
          </svg>
        </button>
      </div>
      <nav id="outline-nav" class="outline-nav"></nav>
    </aside>
  </div>
  <script src="/assets/preview.js" defer></script>
</body>
</html>`;
}

function serveStaticFile(res, filePath, { sandboxSvg = false, fd } = {}) {
  if (fd === undefined && (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile())) {
    res.writeHead(404, { ...BASE_SECURITY_HEADERS, "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not Found");
    return;
  }
  const ext = path.extname(filePath).toLowerCase();
  const headers = {
    ...BASE_SECURITY_HEADERS,
    "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
    "Cache-Control": "no-cache",
  };
  if (sandboxSvg && ext === ".svg") {
    headers["Content-Security-Policy"] = "default-src 'none'; sandbox";
  }
  res.writeHead(200, headers);
  const stream = fs.createReadStream(filePath, { fd });
  stream.on("error", () => res.destroy());
  res.on("close", () => stream.destroy());
  stream.pipe(res);
}

export function startServer({
  port = 0,
  writeState = true,
  idleTimeoutMs = IDLE_TIMEOUT_MS,
  trustStore = createTrustStore({ persist: writeState }),
  offline = false,
  restrictedDirs = getDefaultRestrictedDirs(),
} = {}) {
  const token = crypto.randomBytes(24).toString("hex");
  const csrfToken = crypto.randomBytes(24).toString("hex");
  const sessionsById = new Map();
  const sessionIdByKey = new Map();
  const workspaces = createWorkspaces();
  const watchers = new Map();
  const { assetMap, katexFontsDir } = resolveAssets();
  const stateFile = getStateFilePath();
  const restrictedSet = new Set(Array.from(restrictedDirs, (d) => canonicalizePath(d)));

  let lastActivity = Date.now();
  let totalClients = 0;

  function isSessionOffline(session) {
    return offline || Boolean(session?.offline);
  }

  function isSessionCurrent(session) {
    return getPathIdentity(session.rootDir) === session.rootIdentity &&
      (!session.singleFile || getPathIdentity(session.singleFile) === session.trustIdentity);
  }

  function getSessionSecurityLevel(session) {
    if (isSessionOffline(session)) return PREVIEW_SECURITY.DEFAULT;
    return trustStore.getSecurityLevel(session.trustTarget, session.trustIdentity);
  }

  function setSessionSecurityLevel(session, level) {
    if (!isSessionCurrent(session)) {
      throw new Error("Preview scope changed. Reopen the preview to change security settings.");
    }
    return trustStore.setSecurityLevel(session.trustTarget, level, session.trustIdentity);
  }

  function getOrCreateSession(absFile, { offline: reqOffline = false } = {}) {
    const realFile = fs.realpathSync(absFile);
    const { rootDir, trustTarget, singleFile } = resolveSessionScope(realFile, restrictedSet);
    const rootIdentity = getPathIdentity(rootDir);
    const trustIdentity = singleFile ? getPathIdentity(singleFile) : rootIdentity;
    if (!rootIdentity || !trustIdentity) {
      throw new Error("Preview scope changed or is unavailable.");
    }
    const sessionOffline = offline || Boolean(reqOffline);
    const sessionKey = [rootDir, rootIdentity, trustTarget, trustIdentity, sessionOffline].join("\0");
    let id = sessionIdByKey.get(sessionKey);
    if (!id) {
      id = crypto.randomBytes(12).toString("hex");
      sessionIdByKey.set(sessionKey, id);
      sessionsById.set(id, {
        rootDir,
        rootIdentity,
        rootDepth: pathComponents(rootDir).length,
        trustTarget,
        trustIdentity,
        singleFile,
        offline: sessionOffline,
      });
    }
    const relPath = path
      .relative(rootDir, realFile)
      .split(path.sep)
      .map(encodeURIComponent)
      .join("/");
    return { id, relPath, session: sessionsById.get(id) };
  }

  function resolveSessionPath(sessionId, encodedRelPath, { allowMissing = false } = {}) {
    const session = sessionsById.get(sessionId);
    if (!session) return null;
    if (!isSessionCurrent(session)) return { blocked: true, reason: "scope-changed" };
    const decodedRel = encodedRelPath
      .split("/")
      .map((seg) => {
        try {
          return decodeURIComponent(seg);
        } catch {
          return seg;
        }
      })
      .join(path.sep);
    const resolved = path.resolve(session.rootDir, decodedRel);
    const lexicalRel = path.relative(session.rootDir, resolved);
    if (lexicalRel.startsWith("..") || path.isAbsolute(lexicalRel)) {
      return { blocked: true, reason: "traversal" };
    }
    if (isSensitiveRelPath(lexicalRel)) {
      return { blocked: true, reason: "sensitive" };
    }
    // Realpath check blocks symlinks pointing outside the session root
    let realTarget;
    let stat;
    try {
      realTarget = fs.realpathSync(resolved);
      stat = fs.lstatSync(realTarget);
    } catch {
      return allowMissing ? { absPath: resolved, session, missing: true } : null;
    }
    const realRel = relativeToSessionRoot(realTarget, session);
    if (realRel === null) {
      return { blocked: true, reason: "symlink" };
    }
    if (isSensitiveRelPath(realRel)) {
      return { blocked: true, reason: "sensitive" };
    }
    if (session.singleFile && realTarget !== session.singleFile) {
      return { blocked: true, reason: "single-file" };
    }
    if (!stat.isFile() && !stat.isDirectory()) return { blocked: true, reason: "file-type" };

    return {
      blocked: false,
      absPath: realTarget,
      stat,
      session,
      relPath: realRel.split(path.sep).join("/"),
    };
  }

  function openSessionFile(absPath, session) {
    const { O_RDONLY, O_NONBLOCK, O_NOFOLLOW } = fs.constants;
    const fd = fs.openSync(absPath, O_RDONLY | (O_NONBLOCK ?? 0) | (O_NOFOLLOW ?? 0));
    try {
      const opened = fs.fstatSync(fd, { bigint: true });
      const current = fs.lstatSync(absPath, { bigint: true });
      if (
        !opened.isFile() ||
        !current.isFile() ||
        opened.dev !== current.dev ||
        opened.ino !== current.ino ||
        fs.realpathSync(absPath) !== absPath ||
        relativeToSessionRoot(absPath, session) === null ||
        !isSessionCurrent(session)
      ) {
        throw new Error("Preview file or scope changed.");
      }
      return fd;
    } catch (err) {
      fs.closeSync(fd);
      throw err;
    }
  }

  function readSessionFile(absPath, session) {
    const fd = openSessionFile(absPath, session);
    try {
      return fs.readFileSync(fd, "utf8");
    } finally {
      fs.closeSync(fd);
    }
  }

  function readAndRenderFile(absPath, session, sessionId) {
    const source = readSessionFile(absPath, session);
    const securityLevel = getSessionSecurityLevel(session);
    const { html, title, remoteImages, blockedRemoteImages } = renderMarkdown(source, {
      securityLevel,
      rootUrl: `/s/${sessionId}`,
    });
    return {
      html,
      title: title || path.basename(absPath),
      hash: contentHash(source),
      securityLevel,
      remoteImages,
      blockedRemoteImages,
    };
  }

  function isValidHostHeader(req) {
    const addr = server.address();
    if (!addr || typeof addr === "string") return false;
    const host = String(req.headers.host || "").trim().toLowerCase();
    return host === `127.0.0.1:${addr.port}` || host === `localhost:${addr.port}`;
  }

  function isSameOriginBrowserRequest(req) {
    const addr = server.address();
    if (!addr || typeof addr === "string") return false;
    const secFetchSite = req.headers["sec-fetch-site"];
    if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
      return false;
    }
    const origin = req.headers.origin;
    if (origin) {
      const normalized = String(origin).trim().toLowerCase();
      if (normalized !== `http://127.0.0.1:${addr.port}` && normalized !== `http://localhost:${addr.port}`) {
        return false;
      }
    }
    return true;
  }

  function resolveWorkspaceTab(target, workspace = null) {
    if (typeof target !== "string") return null;
    const match = /^\/s\/([0-9a-f]{24})\/([^?#]+)$/.exec(target);
    if (!match) return null;
    const [, sessionId, encodedPath] = match;
    if (workspace && !workspaces.hasSession(workspace, sessionId)) return null;
    let resolved = resolveSessionPath(sessionId, encodedPath);
    if (resolved?.stat?.isDirectory()) {
      resolved = resolveSessionPath(sessionId, `${encodedPath.replace(/\/$/, "")}/README.md`);
    }
    if (!resolved || resolved.blocked || !resolved.stat?.isFile() || !isMarkdownFile(resolved.absPath)) return null;
    return {
      path: `/s/${sessionId}/${resolved.relPath.split("/").map(encodeURIComponent).join("/")}`,
      name: path.basename(resolved.absPath),
      folder: path.basename(path.dirname(resolved.absPath)),
      label: [path.basename(resolved.session.rootDir), resolved.relPath].filter(Boolean).join("/"),
    };
  }

  function subscribeFileWatch(sessionId, fileParam, resolved, res) {
    const key = `${sessionId}\0${fileParam}`;
    let entry = watchers.get(key);
    if (!entry) {
      const state = {
        watcher: null,
        clients: new Set(),
        timer: null,
        poll: null,
        lastHash: null,
      };

      function checkContent() {
        let hash = null;
        try {
          const current = resolveSessionPath(sessionId, fileParam);
          if (current?.stat?.isFile() && isMarkdownFile(current.absPath)) {
            hash = contentHash(readSessionFile(current.absPath, current.session));
          }
        } catch {
          // An editor may temporarily remove or replace the file while saving.
        }
        if (hash === state.lastHash) return;
        state.lastHash = hash;
        if (hash) {
          const update = `event: update\ndata: ${JSON.stringify({ hash })}\n\n`;
          for (const client of state.clients) {
            if (!client.writableEnded && !client.destroyed) client.write(update);
          }
        }
      }

      if (!resolved.missing) {
        try {
          state.watcher = fs.watch(path.dirname(resolved.absPath), { persistent: false }, () => {
            clearTimeout(state.timer);
            state.timer = setTimeout(checkContent, 70);
          });
          state.watcher.on("error", () => state.watcher.close());
        } catch {
          // Periodic checks cover mounts that cannot emit reliable notifications.
        }
      }
      checkContent();
      state.poll = setInterval(checkContent, FILE_CHECK_MS);
      state.poll.unref();
      watchers.set(key, state);
      entry = state;
    }

    entry.clients.add(res);
    totalClients++;

    function unsubscribe() {
      entry.clients.delete(res);
      totalClients = Math.max(0, totalClients - 1);
      if (entry.clients.size === 0) {
        clearTimeout(entry.timer);
        clearInterval(entry.poll);
        try {
          entry.watcher?.close();
        } catch {
          // ignore
        }
        watchers.delete(key);
      }
    }
    return { hash: entry.lastHash, unsubscribe };
  }

  const server = http.createServer(async (req, res) => {
    lastActivity = Date.now();

    // Block DNS rebinding by strictly validating Host against the bound loopback port
    if (!isValidHostHeader(req)) {
      res.writeHead(403, { ...BASE_SECURITY_HEADERS, "Content-Type": "text/plain; charset=utf-8" });
      res.end("Forbidden Host");
      return;
    }

    const url = new URL(req.url || "/", "http://127.0.0.1");

    if (req.method === "GET" && url.pathname === "/health") {
      res.writeHead(200, { ...BASE_SECURITY_HEADERS, "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          pid: process.pid,
          version: pkg.version,
          protocolVersion: DAEMON_PROTOCOL_VERSION,
          clients: totalClients,
          sessions: sessionsById.size,
        })
      );
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/stop" && writeState) {
      if (!timingSafeEqualStr(req.headers["x-preview-token"], token)) {
        res.writeHead(403, BASE_SECURITY_HEADERS).end();
        return;
      }
      res.writeHead(202, { ...BASE_SECURITY_HEADERS, Connection: "close" });
      res.end(shutdown);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/open") {
      if (!timingSafeEqualStr(req.headers["x-preview-token"], token)) {
        res.writeHead(403, { ...BASE_SECURITY_HEADERS, "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Forbidden" }));
        return;
      }
      try {
        const body = await readBodyWithLimit(req, MAX_OPEN_BODY_BYTES);
        const { file, trust, offline: reqOffline } = JSON.parse(body);
        if (!file || typeof file !== "string") {
          res.writeHead(400, { ...BASE_SECURITY_HEADERS, "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Missing file path" }));
          return;
        }
        let absFile = path.resolve(file);
        if (fs.existsSync(absFile) && fs.statSync(absFile).isDirectory()) {
          const readme = path.join(absFile, "README.md");
          if (fs.existsSync(readme)) absFile = readme;
        }
        if (!fs.existsSync(absFile) || !fs.statSync(absFile).isFile()) {
          res.writeHead(404, { ...BASE_SECURITY_HEADERS, "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "File not found" }));
          return;
        }
        const { id, relPath, session } = getOrCreateSession(absFile, {
          offline: Boolean(reqOffline),
        });
        if (typeof trust === "boolean" && !isSessionOffline(session)) {
          setSessionSecurityLevel(session, trust ? PREVIEW_SECURITY.HTTPS : PREVIEW_SECURITY.DEFAULT);
        }
        const addr = server.address();
        const docPath = `/s/${id}/${relPath}`;
        const previewUrl = `http://127.0.0.1:${addr.port}${docPath}`;
        const appUrl = `http://127.0.0.1:${addr.port}/kate-md-preview?target=${encodeURIComponent(docPath)}`;
        res.writeHead(200, { ...BASE_SECURITY_HEADERS, "Content-Type": "application/json" });
        res.end(JSON.stringify({
          url: previewUrl, appUrl, trusted: getSessionSecurityLevel(session) !== PREVIEW_SECURITY.DEFAULT,
        }));
      } catch (err) {
        const statusCode = err?.code === "PAYLOAD_TOO_LARGE" ? 413 : 400;
        const headers = {
          ...BASE_SECURITY_HEADERS,
          "Content-Type": "application/json",
          ...(statusCode === 413 ? { Connection: "close" } : {}),
        };
        res.writeHead(statusCode, headers);
        res.end(JSON.stringify({ error: err.message }));
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/trust") {
      if (
        !isSameOriginBrowserRequest(req) ||
        !timingSafeEqualStr(req.headers["x-preview-csrf"], csrfToken)
      ) {
        res.writeHead(403, { ...BASE_SECURITY_HEADERS, "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Forbidden" }));
        return;
      }
      try {
        const body = await readBodyWithLimit(req, MAX_TRUST_BODY_BYTES);
        const { session: sessionId, trusted, level } = JSON.parse(body);
        const session = sessionsById.get(sessionId);
        const legacyRequest = level === undefined && typeof trusted === "boolean";
        const requestedLevel = legacyRequest
          ? (trusted ? PREVIEW_SECURITY.HTTPS : PREVIEW_SECURITY.DEFAULT)
          : level;
        if (!session || !isPreviewSecurityLevel(requestedLevel) || (!legacyRequest && trusted !== undefined)) {
          res.writeHead(400, { ...BASE_SECURITY_HEADERS, "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Invalid preview security request" }));
          return;
        }
        if (isSessionOffline(session)) {
          res.writeHead(409, { ...BASE_SECURITY_HEADERS, "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Offline mode enabled" }));
          return;
        }
        const nextLevel = setSessionSecurityLevel(session, requestedLevel);
        res.writeHead(200, { ...BASE_SECURITY_HEADERS, "Content-Type": "application/json" });
        res.end(JSON.stringify(legacyRequest
          ? { ok: true, trusted: nextLevel !== PREVIEW_SECURITY.DEFAULT }
          : { ok: true, level: nextLevel }));
      } catch (err) {
        const statusCode = err?.code === "PAYLOAD_TOO_LARGE" ? 413 : 400;
        const headers = {
          ...BASE_SECURITY_HEADERS,
          "Content-Type": "application/json",
          ...(statusCode === 413 ? { Connection: "close" } : {}),
        };
        res.writeHead(statusCode, headers);
        res.end(JSON.stringify({ error: err.message }));
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/workspace/launch") {
      if (!timingSafeEqualStr(req.headers["x-preview-token"], token)) {
        res.writeHead(403, BASE_SECURITY_HEADERS).end();
        return;
      }
      try {
        const { browser, target, workspace: id, attempt } = JSON.parse(await readBodyWithLimit(req, MAX_OPEN_BODY_BYTES));
        if (typeof attempt === "string") {
          const workspace = workspaces.get(id);
          if (workspace) workspaces.launchFailed(workspace, attempt);
          res.writeHead(204, BASE_SECURITY_HEADERS).end();
          return;
        }
        if (typeof browser !== "string" || !browser || browser.length > 4096) {
          res.writeHead(400, BASE_SECURITY_HEADERS).end();
          return;
        }
        const tab = resolveWorkspaceTab(target);
        const reservation = tab ? workspaces.open(browser, tab) : null;
        res.writeHead(200, { ...BASE_SECURITY_HEADERS, "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(JSON.stringify(reservation));
      } catch {
        res.writeHead(400, { ...BASE_SECURITY_HEADERS, Connection: "close" }).end();
      }
      return;
    }

    if (url.pathname === "/api/workspace/events" || url.pathname === "/api/workspace/tabs") {
      const workspace = workspaces.get(url.searchParams.get("workspace"));
      if (!isSameOriginBrowserRequest(req)) {
        res.writeHead(403, BASE_SECURITY_HEADERS).end();
        return;
      }
      if (!workspace) {
        res.writeHead(404, BASE_SECURITY_HEADERS).end();
        return;
      }
      if (req.method === "GET" && url.pathname.endsWith("/events")) {
        res.writeHead(200, {
          ...BASE_SECURITY_HEADERS,
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-store",
          Connection: "keep-alive",
        });
        totalClients += 1;
        const unsubscribe = workspaces.subscribe(workspace, res);
        const keepalive = setInterval(() => res.write(": ping\n\n"), 25_000);
        res.on("close", () => {
          unsubscribe();
          totalClients -= 1;
          lastActivity = Date.now();
          clearInterval(keepalive);
        });
        return;
      }
      if (req.method === "POST" && url.pathname.endsWith("/tabs")) {
        if (!timingSafeEqualStr(req.headers["x-preview-csrf"], csrfToken)) {
          res.writeHead(403, BASE_SECURITY_HEADERS).end();
          return;
        }
        try {
          const { action, target, hash } = JSON.parse(await readBodyWithLimit(req, MAX_OPEN_BODY_BYTES));
          let ok = false;
          if (action === "select") ok = workspaces.select(workspace, target);
          if (action === "close") ok = workspaces.close(workspace, target);
          if (action === "open") {
            const tab = resolveWorkspaceTab(target, workspace);
            if (tab) {
              if (typeof hash === "string" && hash.startsWith("#")) tab.hash = hash;
              workspaces.addTab(workspace, tab);
              ok = true;
            }
          }
          res.writeHead(ok ? 204 : 404, BASE_SECURITY_HEADERS).end();
        } catch {
          res.writeHead(400, { ...BASE_SECURITY_HEADERS, Connection: "close" }).end();
        }
        return;
      }
      res.writeHead(405, BASE_SECURITY_HEADERS).end();
      return;
    }

    if (req.method === "GET" && url.pathname === "/kate-md-preview") {
      if (url.searchParams.has("workspace")) {
        const workspace = workspaces.get(url.searchParams.get("workspace"));
        if (!workspace || !isSameOriginBrowserRequest(req)) {
          res.writeHead(404, BASE_SECURITY_HEADERS).end("Workspace unavailable. Reopen a Markdown file to start a workspace.");
          return;
        }
        res.writeHead(200, {
          ...BASE_SECURITY_HEADERS,
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; frame-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
          "Cache-Control": "no-store",
        });
        res.end(buildWorkspaceHtml(workspace.id, csrfToken));
        return;
      }
      const target = url.searchParams.get("target") || "";
      if (!/^\/s\/[0-9a-f]+\/[^\r\n\\<>"'\s]+$/.test(target) || target.startsWith("//")) {
        res.writeHead(400, { ...BASE_SECURITY_HEADERS, "Content-Type": "text/plain; charset=utf-8" });
        res.end("Invalid target");
        return;
      }
      const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="referrer" content="no-referrer" />
  <meta name="kmp-target" content="${escapeHtml(target)}" />
  <title>Markdown Preview</title>
  <link rel="icon" href="/favicon.ico" sizes="any" />
  <link rel="icon" type="image/png" sizes="256x256" href="/assets/icon-256.png" />
  <link rel="icon" type="image/svg+xml" href="/assets/icon.svg" />
  <link rel="manifest" href="/manifest.webmanifest" />
  <meta http-equiv="refresh" content="0;url=${escapeHtml(target)}" />
</head>
<body>
  <script src="/assets/redirect.js" defer></script>
</body>
</html>`;
      res.writeHead(200, {
        ...BASE_SECURITY_HEADERS,
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": buildRedirectCsp(),
        "Cache-Control": "no-store",
      });
      res.end(html);
      return;
    }

    if (req.method === "GET" && url.pathname === "/manifest.webmanifest") {
      res.writeHead(200, {
        ...BASE_SECURITY_HEADERS,
        "Content-Type": "application/manifest+json; charset=utf-8",
        "Cache-Control": "no-cache",
      });
      res.end(WEB_MANIFEST);
      return;
    }

    if (req.method === "GET" && assetMap.has(url.pathname)) {
      serveStaticFile(res, assetMap.get(url.pathname));
      return;
    }

    if (req.method === "GET" && url.pathname.startsWith("/assets/katex/fonts/")) {
      const fontName = path.basename(url.pathname);
      serveStaticFile(res, path.join(katexFontsDir, fontName));
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/fragment") {
      if (!isSameOriginBrowserRequest(req)) {
        res.writeHead(403, { ...BASE_SECURITY_HEADERS, "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Forbidden" }));
        return;
      }
      const sessionId = url.searchParams.get("session") || "";
      const fileParam = url.searchParams.get("file") || "";
      const resolved = resolveSessionPath(sessionId, fileParam);
      if (!resolved) {
        res.writeHead(404, { ...BASE_SECURITY_HEADERS, "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Not Found" }));
        return;
      }
      if (resolved.blocked || !isMarkdownFile(resolved.absPath)) {
        res.writeHead(403, { ...BASE_SECURITY_HEADERS, "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Forbidden" }));
        return;
      }
      try {
        const { html, title, hash, securityLevel, remoteImages, blockedRemoteImages } = readAndRenderFile(
          resolved.absPath,
          resolved.session,
          sessionId
        );
        res.writeHead(200, {
          ...BASE_SECURITY_HEADERS,
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(JSON.stringify({
          html, title, hash, securityLevel, trusted: securityLevel !== PREVIEW_SECURITY.DEFAULT,
          remoteImages, blockedRemoteImages,
        }));
      } catch (err) {
        res.writeHead(500, { ...BASE_SECURITY_HEADERS, "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: err.message }));
      }
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/events") {
      if (!isSameOriginBrowserRequest(req)) {
        res.writeHead(403, BASE_SECURITY_HEADERS);
        res.end();
        return;
      }
      const sessionId = url.searchParams.get("session") || "";
      const fileParam = url.searchParams.get("file") || "";
      const resolved = resolveSessionPath(sessionId, fileParam, { allowMissing: true });
      if (!resolved) {
        res.writeHead(404, BASE_SECURITY_HEADERS);
        res.end();
        return;
      }
      const expired = resolved.reason === "scope-changed";
      if (!expired && (resolved.blocked || !isMarkdownFile(resolved.absPath) || resolved.stat?.isDirectory())) {
        res.writeHead(403, BASE_SECURITY_HEADERS);
        res.end();
        return;
      }

      res.writeHead(200, {
        ...BASE_SECURITY_HEADERS,
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      if (expired) {
        res.end(SESSION_EXPIRED_EVENT);
        return;
      }
      res.write(": connected\n\n");

      const { hash, unsubscribe } = subscribeFileWatch(sessionId, fileParam, resolved, res);
      let securityLevel = getSessionSecurityLevel(resolved.session);
      res.write(`event: ready\ndata: ${JSON.stringify({ hash, securityLevel })}\n\n`);
      let lastPing = Date.now();
      const syncSession = () => {
        if (!isSessionCurrent(resolved.session)) {
          res.end(SESSION_EXPIRED_EVENT);
          return;
        }
        const current = getSessionSecurityLevel(resolved.session);
        if (current !== securityLevel) {
          securityLevel = current;
          res.write("event: update\ndata: {}\n\n");
        }
        if (Date.now() - lastPing >= 25_000) {
          lastPing = Date.now();
          res.write(": ping\n\n");
        }
      };
      const keepalive = setInterval(syncSession, 2000);

      res.on("close", () => {
        clearInterval(keepalive);
        unsubscribe();
      });
      syncSession();
      return;
    }

    if (req.method === "GET" && url.pathname.startsWith("/s/")) {
      const embedded = url.searchParams.has("workspace");
      if (embedded && (!isSameOriginBrowserRequest(req) ||
          !workspaces.get(url.searchParams.get("workspace"))?.tabs.has(url.pathname))) {
        res.writeHead(403, BASE_SECURITY_HEADERS).end("Workspace tab unavailable.");
        return;
      }
      const rest = url.pathname.slice(3);
      const slashIdx = rest.indexOf("/");
      if (slashIdx === -1) {
        res.writeHead(404, BASE_SECURITY_HEADERS);
        res.end("Not Found");
        return;
      }
      const sessionId = rest.slice(0, slashIdx);
      const encodedRelPath = rest.slice(slashIdx + 1);
      const resolved = resolveSessionPath(sessionId, encodedRelPath);
      if (!resolved) {
        res.writeHead(404, { ...BASE_SECURITY_HEADERS, "Content-Type": "text/plain; charset=utf-8" });
        res.end("File not found");
        return;
      }
      if (resolved.blocked) {
        res.writeHead(403, { ...BASE_SECURITY_HEADERS, "Content-Type": "text/plain; charset=utf-8" });
        res.end(resolved.reason === "scope-changed" ? SESSION_EXPIRED_MESSAGE : "Forbidden");
        return;
      }

      let targetAbs = resolved.absPath;
      let targetRel = resolved.relPath;
      let targetEncodedRel = encodedRelPath;

      if (resolved.stat.isDirectory()) {
        const readmeRel = encodedRelPath ? `${encodedRelPath.replace(/\/$/, "")}/README.md` : "README.md";
        const readmeResolved = resolveSessionPath(sessionId, readmeRel);
        if (readmeResolved && !readmeResolved.blocked && readmeResolved.stat.isFile()) {
          if (!url.pathname.endsWith("/")) {
            res.writeHead(302, { ...BASE_SECURITY_HEADERS, Location: `${url.pathname}/${url.search}` }).end();
            return;
          }
          targetAbs = readmeResolved.absPath;
          targetRel = readmeResolved.relPath;
          targetEncodedRel = readmeRel;
        } else {
          res.writeHead(404, { ...BASE_SECURITY_HEADERS, "Content-Type": "text/plain; charset=utf-8" });
          res.end("Directory listing disabled");
          return;
        }
      }

      if (isMarkdownFile(targetAbs)) {
        try {
          const { html, title, hash, securityLevel, remoteImages, blockedRemoteImages } = readAndRenderFile(
            targetAbs,
            resolved.session,
            sessionId
          );
          const addr = server.address();
          const page = buildPageHtml({
            title,
            relPath: targetRel,
            sessionId,
            encodedRelPath: targetEncodedRel,
            renderedHtml: html,
            hash,
            port: addr?.port ?? "",
            pid: process.pid,
            csrfToken,
            securityLevel,
            securityPath: resolved.session.trustTarget,
            singleFile: Boolean(resolved.session.singleFile),
            remoteImages,
            blockedRemoteImages,
            offlineForced: isSessionOffline(resolved.session),
          });
          res.writeHead(200, {
            ...BASE_SECURITY_HEADERS,
            ...(embedded ? { "X-Frame-Options": "SAMEORIGIN" } : {}),
            "Content-Type": "text/html; charset=utf-8",
            "Content-Security-Policy": buildPreviewCsp(securityLevel, embedded),
            "Cache-Control": "no-store",
          });
          res.end(page);
        } catch (err) {
          res.writeHead(500, { ...BASE_SECURITY_HEADERS, "Content-Type": "text/plain; charset=utf-8" });
          res.end(`Render error: ${err.message}`);
        }
        return;
      }

      const ext = path.extname(targetAbs).toLowerCase();
      if (!SAFE_STATIC_EXTS.has(ext)) {
        res.writeHead(403, { ...BASE_SECURITY_HEADERS, "Content-Type": "text/plain; charset=utf-8" });
        res.end("Forbidden file type");
        return;
      }

      let fd;
      try {
        fd = openSessionFile(targetAbs, resolved.session);
      } catch {
        res.writeHead(404, BASE_SECURITY_HEADERS);
        res.end("Not Found");
        return;
      }
      serveStaticFile(res, targetAbs, { sandboxSvg: true, fd });
      return;
    }

    res.writeHead(404, { ...BASE_SECURITY_HEADERS, "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not Found");
  });

  function cleanupState() {
    if (!writeState) return;
    try {
      if (fs.existsSync(stateFile)) {
        const data = JSON.parse(fs.readFileSync(stateFile, "utf8"));
        if (data.pid === process.pid) fs.unlinkSync(stateFile);
      }
    } catch {
      // ignore
    }
  }

  let idleTimer = null;
  if (idleTimeoutMs > 0) {
    idleTimer = setInterval(() => {
      if (totalClients === 0 && Date.now() - lastActivity > idleTimeoutMs) {
        shutdown();
      }
    }, 60_000);
    idleTimer.unref();
  }

  function shutdown() {
    if (idleTimer) clearInterval(idleTimer);
    for (const entry of watchers.values()) {
      clearTimeout(entry.timer);
      clearInterval(entry.poll);
      try {
        entry.watcher?.close();
      } catch {
        // ignore
      }
    }
    watchers.clear();
    cleanupState();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 500).unref();
  }

  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(port, "127.0.0.1", () => {
      const addr = server.address();
      if (writeState) {
        writeFileAtomic0600(
          stateFile,
          JSON.stringify({ pid: process.pid, port: addr.port, token })
        );
      }
      resolve({
        server,
        port: addr.port,
        token,
        csrfToken,
        trustStore,
        trustFile(absFile, trusted = true) {
          const { session } = getOrCreateSession(path.resolve(absFile));
          if (isSessionOffline(session)) return false;
          const level = trusted ? PREVIEW_SECURITY.HTTPS : PREVIEW_SECURITY.DEFAULT;
          return setSessionSecurityLevel(session, level) !== PREVIEW_SECURITY.DEFAULT;
        },
        openFile(absFile, opts) {
          const { id, relPath } = getOrCreateSession(path.resolve(absFile), opts);
          return `http://127.0.0.1:${addr.port}/s/${id}/${relPath}`;
        },
        openAppFile(absFile, opts) {
          const { id, relPath } = getOrCreateSession(path.resolve(absFile), opts);
          const docPath = `/s/${id}/${relPath}`;
          return `http://127.0.0.1:${addr.port}/kate-md-preview?target=${encodeURIComponent(docPath)}`;
        },
        shutdown,
      });
    });
  });
}

// Run directly as a background daemon when executed via node src/server.mjs
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startServer()
    .then(({ port, shutdown }) => {
      process.on("SIGINT", shutdown);
      process.on("SIGTERM", shutdown);
      console.log(`kate-md-preview listening on http://127.0.0.1:${port}`);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
