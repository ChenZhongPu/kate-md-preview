import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { runInNewContext } from "node:vm";
import { renderMarkdown } from "../src/renderer.mjs";
import { DAEMON_PROTOCOL_VERSION, getDefaultRestrictedDirs, getStateFilePath, startServer } from "../src/server.mjs";
import { createTrustStore } from "../src/trust.mjs";
import { PREVIEW_SECURITY } from "../src/preview-security.mjs";
import { installKateTools, uninstallKateTools } from "../src/kate.mjs";
import {
  buildWindowsLauncherCSharp,
  getWindowsOpenWithKeys,
  getWindowsRegistryKeys,
  installLinuxMenu,
  installMacMenu,
  installWindowsMenu,
  uninstallLinuxMenu,
  uninstallMacMenu,
  uninstallWindowsMenu,
} from "../src/menu.mjs";
import {
  ensureFirefoxAppProfile,
  normalizeAppMode,
  resolveBrowserLaunch,
  resolveLinuxDisplayEnv,
} from "../src/browser.mjs";
import { createFormatter, supportsColor, supportsUnicode } from "../src/terminal.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, "../bin/cli.mjs");
const execFileAsync = promisify(execFile);

test("GitHub-style headings stay unique and footnotes link back to references", () => {
  const source = [
    "# API", "# API-1", "# API", "# 中文  标题", "A fact[^note] and a repeated reference[^note].",
    "[^note]: A **source**.",
  ].join("\n\n");
  const { html } = renderMarkdown(source);
  assert.deepEqual(
    [...html.matchAll(/<h1 id="([^"]+)"/g)].map(([, id]) => id),
    ["api", "api-1", "api-2", "中文--标题"],
  );
  assert.match(html, /href="#fn-preview:footnote-1"/);
  assert.match(html, /id="fn-preview:footnote-1"[^>]*><p>A <strong>source<\/strong>/);
  assert.match(html, /href="#fnref-preview:footnote-1:1"/);
  assert.match(html, /id="fnref-preview:footnote-1:1"/);
});

test("renderer supports GitHub HTML centering, alerts, details, math, and pele Mermaid", () => {
  const md = [
    '<div align="center">',
    "",
    "# Demo Title",
    "",
    "[![badge](https://img.shields.io/badge/test-passing-green)](https://example.com)",
    "",
    "</div>",
    "",
    "> [!NOTE]",
    "> GitHub alert content.",
    "",
    "<details><summary>More</summary>Hidden body</details>",
    "",
    "Prices are $5 and $10, while $E = mc^2$ is inline math.",
    "",
    "$$",
    "\\int_0^\\infty e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}",
    "$$",
    "",
    "```math",
    "a^2 + b^2 = c^2",
    "```",
    "",
    "```mermaid",
    "graph LR",
    "  A[Editor] --> B[pele]",
    "```",
    "",
    "```mermaid",
    "invalid @@@ diagram",
    "```",
    "",
    "## Repeat",
    "## Repeat",
  ].join("\n");

  const { html, title } = renderMarkdown(md);
  assert.equal(title, "Demo Title");
  assert.match(html, /<div align="center">/);
  assert.match(html, /<h1 id="demo-title">Demo Title<\/h1>/);
  assert.match(html, /markdown-alert-note/);
  assert.match(html, /<details><summary>More<\/summary>/);
  assert.match(html, /Prices are \$5 and \$10,/);
  assert.match(html, /class="katex"/);
  assert.match(html, /class="math-block"/);
  assert.match(html, /class="pele-mermaid-diagram".*<svg/s);
  assert.match(html, /class="pele-mermaid-error"/);
  assert.match(html, /id="repeat"/);
  assert.match(html, /id="repeat-1"/);
});

test("Kate installer and uninstaller are idempotent and preserve unrelated tools", () => {
  const tmpConfig = fs.mkdtempSync(path.join(os.tmpdir(), "kate-md-test-cfg-"));
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "kate-md-test-data-"));
  const toolsDir = path.join(tmpConfig, "kate", "externaltools");
  const applicationsDir = path.join(tmpData, "applications");
  const unrelated = path.join(toolsDir, "Unrelated.ini");

  try {
    fs.mkdirSync(toolsDir, { recursive: true });
    fs.writeFileSync(unrelated, "[General]\nname=Unrelated\n");

    // 1st install: creates both .ini entries + Chromium & Firefox hidden .desktop entries
    const first = installKateTools({
      cliPath: CLI_PATH,
      nodePath: "/usr/bin/node",
      toolsDir,
      applicationsDir,
    });
    assert.equal(first.length, 4);
    assert.ok(first.every((item) => item.status === "installed"));
    for (const item of first.slice(0, 2)) {
      assert.ok(fs.existsSync(item.filePath));
      const text = fs.readFileSync(item.filePath, "utf8");
      assert.match(text, /^executable=\/usr\/bin\/node$/m);
      assert.match(text, /%\{Document:FilePath\}/);
    }
    const chromeDesktopText = fs.readFileSync(first[2].filePath, "utf8");
    assert.match(first[2].filePath, /chrome-127\.0\.0\.1__kate-md-preview-Default\.desktop$/);
    assert.match(chromeDesktopText, /^StartupWMClass=chrome-127\.0\.0\.1__kate-md-preview-Default$/m);
    assert.match(chromeDesktopText, /^NoDisplay=true$/m);
    assert.match(chromeDesktopText, /icon\.svg$/m);

    const ffDesktopText = fs.readFileSync(first[3].filePath, "utf8");
    assert.match(first[3].filePath, /kate-md-preview\.desktop$/);
    assert.match(ffDesktopText, /^StartupWMClass=kate-md-preview$/m);
    assert.match(ffDesktopText, /^NoDisplay=true$/m);

    // 2nd install: idempotent (unchanged, does not rewrite)
    const mtimeBefore = fs.statSync(first[0].filePath).mtimeMs;
    const second = installKateTools({
      cliPath: CLI_PATH,
      nodePath: "/usr/bin/node",
      toolsDir,
      applicationsDir,
    });
    assert.ok(second.every((item) => item.status === "unchanged"));
    assert.equal(fs.statSync(first[0].filePath).mtimeMs, mtimeBefore);

    // Modify one entry -> re-install updates only the changed file
    fs.writeFileSync(first[0].filePath, "[General]\nname=Stale\n");
    const third = installKateTools({
      cliPath: CLI_PATH,
      nodePath: "/usr/bin/node",
      toolsDir,
      applicationsDir,
    });
    assert.equal(third[0].status, "updated");
    assert.equal(third[1].status, "unchanged");
    assert.equal(third[2].status, "unchanged");
    assert.equal(third[3].status, "unchanged");

    // CLI install-kate / uninstall-kate repeated runs exit 0 cleanly
    const env = { ...process.env, XDG_CONFIG_HOME: tmpConfig, XDG_DATA_HOME: tmpData };
    const cliInstall1 = execFileSync(process.execPath, [CLI_PATH, "install-kate"], {
      env,
      encoding: "utf8",
    });
    assert.match(cliInstall1, /Updated:|Installed:/);
    const cliInstall2 = execFileSync(process.execPath, [CLI_PATH, "install-kate"], {
      env,
      encoding: "utf8",
    });
    assert.match(cliInstall2, /already up to date/);

    const cliUninstall1 = execFileSync(process.execPath, [CLI_PATH, "uninstall-kate"], {
      env,
      encoding: "utf8",
    });
    assert.match(cliUninstall1, /Removed:/);
    assert.equal(fs.existsSync(first[2].filePath), process.platform !== "linux");
    const cliUninstall2 = execFileSync(process.execPath, [CLI_PATH, "uninstall-kate"], {
      env,
      encoding: "utf8",
    });
    assert.match(cliUninstall2, /Already uninstalled/);

    assert.ok(fs.existsSync(unrelated), "unrelated Kate tool must remain intact");
  } finally {
    fs.rmSync(tmpConfig, { recursive: true, force: true });
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test("HTTP server serves rendered markdown, assets, fragments, and blocks path traversal", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kate-md-test-doc-"));
  const mdFile = path.join(tmpDir, "README.md");
  const siblingFile = path.join(tmpDir, "OTHER.md");
  const nestedDir = path.join(tmpDir, "guides");
  fs.mkdirSync(nestedDir);
  fs.writeFileSync(path.join(nestedDir, "README.md"), "# Guide\n\n[Home](/)\n");
  fs.writeFileSync(mdFile, "# Hello\n\nSee [Other](/OTHER.md#other).\n\n[Guide](/guides)\n");
  fs.writeFileSync(siblingFile, "# Other\n");

  const instance = await startServer({ port: 0, writeState: false, idleTimeoutMs: 0 });
  try {
    const url = instance.openFile(mdFile);
    const parsed = new URL(url);
    const origin = parsed.origin;

    const pageResp = await fetch(url);
    assert.equal(pageResp.status, 200);
    const pageHtml = await pageResp.text();
    assert.match(pageHtml, /<h1 id="hello">Hello<\/h1>/);
    assert.match(pageHtml, /href="\/assets\/icon-256\.png"/);
    assert.match(pageHtml, /href="\/manifest\.webmanifest"/);
    assert.match(pageHtml, /id="meta-toggle"[^>]*aria-expanded="false"/);
    assert.match(pageHtml, new RegExp(`id="server-meta-pill"[^>]*hidden>[\\s\\S]*port <strong>${instance.port}<\\/strong>[\\s\\S]*pid <strong>${process.pid}<\\/strong>`));
    assert.match(pageHtml, /id="theme-switch"[^>]*role="radiogroup"/);
    assert.match(pageHtml, /data-theme-opt="auto"/);
    assert.match(pageHtml, /data-theme-opt="light"/);
    assert.match(pageHtml, /data-theme-opt="dark"/);
    assert.match(pageHtml, /id="width-toggle"[^>]*aria-pressed="false"/);
    assert.match(pageHtml, /id="outline-toggle"[^>]*aria-expanded="false"/);
    assert.match(pageHtml, /id="outline-close"/);
    assert.match(pageHtml, /id="outline-panel"[^>]*hidden/);
    assert.match(pageHtml, /id="zoom-control"/);
    assert.match(pageHtml, /id="zoom-out"/);
    assert.match(pageHtml, /id="zoom-reset"[^>]*>100%<\/button>/);
    assert.match(pageHtml, /id="zoom-in"/);

    const sessionRoot = path.posix.dirname(parsed.pathname);
    const siblingHref = pageHtml.match(/href="([^"]+)"[^>]*>Other<\/a>/)?.[1];
    assert.equal(siblingHref, `${sessionRoot}/OTHER.md#other`);
    const siblingResp = await fetch(new URL(siblingHref, url));
    assert.equal(siblingResp.status, 200);
    assert.match(await siblingResp.text(), /<h1 id="other">Other<\/h1>/);
    const guide = await fetch(`${origin}${sessionRoot}/guides`);
    assert.equal(guide.url, `${origin}${sessionRoot}/guides/`);
    const homeHref = (await guide.text()).match(/href="([^"]+)"[^>]*>Home<\/a>/)?.[1];
    assert.equal(homeHref, `${sessionRoot}/`);
    assert.equal((await fetch(new URL(homeHref, url))).status, 200);

    const cssResp = await fetch(`${origin}/assets/github-markdown-light.css`);
    assert.equal(cssResp.status, 200);

    const katexResp = await fetch(`${origin}/assets/katex/katex.min.css`);
    assert.equal(katexResp.status, 200);

    const iconPngResp = await fetch(`${origin}/assets/icon-256.png`);
    assert.equal(iconPngResp.status, 200);
    assert.equal(iconPngResp.headers.get("content-type"), "image/png");

    const iconSvgResp = await fetch(`${origin}/assets/icon.svg`);
    assert.equal(iconSvgResp.status, 200);
    assert.equal(iconSvgResp.headers.get("content-type"), "image/svg+xml");

    const faviconResp = await fetch(`${origin}/favicon.ico`);
    assert.equal(faviconResp.status, 200);
    assert.equal(faviconResp.headers.get("content-type"), "image/x-icon");
    const faviconBytes = Buffer.from(await faviconResp.arrayBuffer());
    assert.equal(faviconBytes.readUInt16LE(2), 1, "/favicon.ico must be a real ICO image");

    const manifestResp = await fetch(`${origin}/manifest.webmanifest`);
    assert.equal(manifestResp.status, 200);
    const manifest = await manifestResp.json();
    assert.equal(manifest.icons[0].sizes, "256x256");

    const previewJsResp = await fetch(`${origin}/assets/preview.js`);
    assert.equal(previewJsResp.status, 200);

    const redirectJsResp = await fetch(`${origin}/assets/redirect.js`);
    assert.equal(redirectJsResp.status, 200);

    const appUrl = instance.openAppFile(mdFile);
    assert.match(appUrl, /\/kate-md-preview\?target=%2Fs%2F/);
    const appResp = await fetch(appUrl);
    assert.equal(appResp.status, 200);
    const appHtml = await appResp.text();
    assert.match(appHtml, /<meta name="kmp-target" content="\/s\//);
    assert.match(appHtml, /<script src="\/assets\/redirect\.js" defer><\/script>/);
    assert.doesNotMatch(appHtml, /<script(?![^>]*\bsrc=)/i);

    const badAppResp = await fetch(`${origin}/kate-md-preview?target=https://evil.example`);
    assert.equal(badAppResp.status, 400);

    const escapeResp = await fetch(`${origin}${path.posix.dirname(parsed.pathname)}/..%2F..%2Fetc%2Fpasswd`);
    assert.equal(escapeResp.status, 403);

    const unauthOpen = await fetch(`${origin}/api/open`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ file: mdFile }),
    });
    assert.equal(unauthOpen.status, 403);
  } finally {
    await new Promise((resolve) => instance.server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("live reload reconciles saves made before connection and when notifications are unavailable", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kate-md-reload-"));
  const mdFile = path.join(tmpDir, "README.md");
  fs.writeFileSync(mdFile, "# Initial\n");
  t.mock.method(fs, "watch", () => { throw new Error("watch unavailable"); });
  const instance = await startServer({ writeState: false, idleTimeoutMs: 0 });
  t.after(async () => {
    instance.server.closeAllConnections();
    await new Promise((resolve) => instance.server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  const url = new URL(instance.openFile(mdFile));
  const [, , session, file] = url.pathname.split("/");
  const query = new URLSearchParams({ session, file });
  const html = await (await fetch(url)).text();
  const initialHash = html.match(/data-content-hash="([0-9a-f]+)"/)?.[1];
  assert.ok(initialHash);
  fs.writeFileSync(mdFile, "# Saved before connecting\n");

  const events = await fetch(new URL(`/api/events?${query}`, url), { signal: AbortSignal.timeout(7000) });
  const reader = events.body.getReader();
  let buffer = "";
  const decoder = new TextDecoder();
  async function nextEvent() {
    for (;;) {
      const end = buffer.indexOf("\n\n");
      if (end !== -1) {
        const message = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const event = /^event: (.+)\ndata: (.+)$/.exec(message);
        if (event) return { name: event[1], ...JSON.parse(event[2]) };
      } else {
        const { done, value } = await reader.read();
        assert.equal(done, false);
        buffer += decoder.decode(value, { stream: true });
      }
    }
  }
  try {
    const ready = await nextEvent();
    assert.equal(ready.name, "ready");
    assert.notEqual(ready.hash, initialHash);
    const first = await (await fetch(new URL(`/api/fragment?${query}`, url))).json();
    assert.equal(first.hash, ready.hash);
    assert.equal(first.title, "Saved before connecting");

    const replacement = path.join(tmpDir, "draft.md");
    fs.writeFileSync(replacement, "# Atomically saved\n");
    fs.renameSync(replacement, mdFile);
    const update = await nextEvent();
    assert.equal(update.name, "update");
    const latest = await (await fetch(new URL(`/api/fragment?${query}`, url))).json();
    assert.equal(latest.hash, update.hash);
    assert.equal(latest.title, "Atomically saved");
  } finally {
    await reader.cancel();
  }
});

test("Chromium workspace queues concurrent opens and keeps preview security per tab", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kate-md-workspace-"));
  const readme = path.join(root, "README.md");
  const design = path.join(root, "Design notes.md");
  const extra = path.join(root, "Extra.md");
  fs.writeFileSync(readme, "# Readme");
  fs.writeFileSync(design, "# Design notes");
  fs.writeFileSync(extra, "# Extra");
  const instance = await startServer({ writeState: false, idleTimeoutMs: 0 });
  t.after(async () => {
    instance.server.closeAllConnections();
    await new Promise((resolve) => instance.server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  });
  instance.trustFile(readme);
  const first = new URL(instance.openFile(readme));
  const second = new URL(instance.openFile(design, { offline: true }));
  const third = new URL(instance.openFile(extra));
  const post = (url, body, headers = {}) => fetch(new URL(url, first), {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const launchPath = "/api/workspace/launch";
  const launchTab = (target) => post(launchPath, { target, browser: "chrome" }, { "X-Preview-Token": instance.token });
  assert.equal((await post(launchPath, { target: first.pathname, browser: "chrome" })).status, 403);
  const requests = await Promise.all([launchTab(first.pathname), launchTab(second.pathname)]);
  const reservations = await Promise.all(requests.map((response) => response.json()));
  const [{ id }] = reservations;
  assert.ok(reservations.every((reservation) => reservation.id === id));
  assert.equal(reservations.filter((reservation) => reservation.launch).length, 1);
  const edge = await post(launchPath, { target: third.pathname, browser: "msedge" }, {
    "X-Preview-Token": instance.token,
  });
  const edgeReservation = await edge.json();
  assert.equal(edgeReservation.launch, true);
  assert.notEqual(edgeReservation.id, id);
  const app = await fetch(new URL(`/kate-md-preview?workspace=${id}`, first));
  assert.equal(app.status, 200);
  assert.match(await app.text(), /role="tablist"/);
  assert.match(app.headers.get("content-security-policy"), /frame-src 'self'/);

  const events = await fetch(new URL(`/api/workspace/events?workspace=${id}`, first), {
    signal: AbortSignal.timeout(10_000),
  });
  const reader = events.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  async function snapshot() {
    while (!buffer.includes("\n\n")) {
      const { value, done } = await reader.read();
      assert.equal(done, false);
      buffer += decoder.decode(value, { stream: true });
    }
    const end = buffer.indexOf("\n\n");
    const data = JSON.parse(buffer.slice(6, end));
    buffer = buffer.slice(end + 2);
    return data;
  }

  try {
    assert.equal((await snapshot()).tabs.length, 2);
    assert.equal((await (await launchTab(first.pathname)).json()).launch, false);
    const selected = await snapshot();
    assert.equal(selected.tabs.length, 2);
    assert.equal(selected.active, first.pathname);

    const view = (target, id) => fetch(new URL(`${target.pathname}?workspace=${id}`, first));
    const trusted = await view(first, id);
    const offline = await view(second, id);
    const regular = await fetch(first);
    assert.match(trusted.headers.get("content-security-policy"), /img-src 'self' https:/);
    assert.match(offline.headers.get("content-security-policy"), /img-src 'self' data:/);
    assert.match(await offline.text(), /data-offline-forced="true"/);
    assert.equal(trusted.headers.get("x-frame-options"), "SAMEORIGIN");
    assert.equal(regular.headers.get("x-frame-options"), "DENY");
    assert.equal((await view(third, id)).status, 403);

    const tabsPath = `/api/workspace/tabs?workspace=${id}`;
    const close = { action: "close", target: first.pathname };
    assert.equal((await post(tabsPath, close)).status, 403);
    const csrf = { "X-Preview-Csrf": instance.csrfToken };
    assert.equal((await post(tabsPath, close, csrf)).status, 204);
    const remaining = await snapshot();
    assert.equal(remaining.tabs.length, 1);
    assert.equal(remaining.active, second.pathname);
  } finally {
    await reader.cancel();
  }
});

test("concurrent CLI opens share a daemon and stop authenticates from an install path with spaces", async () => {
  const tmpRuntime = fs.mkdtempSync(path.join(os.tmpdir(), "kate-md-test-run-"));
  const tmpDocDir = fs.mkdtempSync(path.join(os.tmpdir(), "kate-md-test-cli-"));
  const mdFile = path.join(tmpDocDir, "sample.md");
  fs.writeFileSync(mdFile, "# CLI Test\n");
  const env = { ...process.env, XDG_RUNTIME_DIR: tmpRuntime };

  try {
    const packageRoot = path.resolve(__dirname, "..");
    const installDir = path.join(tmpRuntime, "Markdown Preview");
    for (const entry of ["bin", "src", "package.json"]) {
      fs.cpSync(path.join(packageRoot, entry), path.join(installDir, entry), { recursive: true });
    }
    fs.symlinkSync(path.join(packageRoot, "node_modules"), path.join(installDir, "node_modules"), "junction");
    const cliPath = path.join(installDir, "bin", "cli.mjs");

    const opens = await Promise.all(Array.from({ length: 5 }, () =>
      execFileAsync(process.execPath, [cliPath, "--no-open", mdFile], { env, timeout: 15_000 })
    ));
    const urlOut = opens[0].stdout.trim();
    assert.match(urlOut, /^http:\/\/127\.0\.0\.1:\d+\/s\/[0-9a-f]+\/sample\.md$/);
    assert.equal(new Set(opens.map(({ stdout }) => stdout.trim())).size, 1);
    const stopUrl = new URL("/api/stop", urlOut);
    const unauthorized = await fetch(stopUrl, { method: "POST" });
    assert.equal(unauthorized.status, 403);

    const statusOut = execFileSync(process.execPath, [cliPath, "--status"], {
      env,
      encoding: "utf8",
    });
    assert.match(statusOut, /Running \(pid=\d+/);

    const stop = await execFileAsync(process.execPath, [cliPath, "--stop"], { env, timeout: 5000 });
    assert.match(stop.stdout, /Stopped kate-md-preview/);
    assert.equal(fs.existsSync(getStateFilePath({ env })), false);
  } finally {
    fs.rmSync(tmpRuntime, { recursive: true, force: true });
    fs.rmSync(tmpDocDir, { recursive: true, force: true });
  }
});

test("CLI replaces a same-version daemon without a compatible protocol before opening an offline preview", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kate-md-protocol-"));
  const env = { ...process.env, XDG_RUNTIME_DIR: tmpDir };
  const stateFile = getStateFilePath({ env });
  const openLog = path.join(tmpDir, "old-open");
  const mdFile = path.join(tmpDir, "README.md");
  fs.writeFileSync(mdFile, "# Protocol check\n\n![image](https://example.test/image.png)\n");
  const { version } = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const oldDaemon = spawn(process.execPath, ["--input-type=module", "-e", `
    import http from "node:http";
    import fs from "node:fs";
    const [stateFile, version, openLog] = process.argv.slice(1);
    const server = http.createServer(async (req, res) => {
      if (req.url === "/health") {
        res.end(JSON.stringify({ ok: true, version, pid: process.pid }));
      } else {
        let body = "";
        for await (const chunk of req) body += chunk;
        if (req.url === "/api/open" && req.headers["x-preview-token"] === "old-token" && body === "{}") {
          res.writeHead(400).end(JSON.stringify({ error: "Missing file path" }));
          return;
        }
        fs.writeFileSync(openLog, req.url);
        res.writeHead(400).end();
      }
    });
    server.listen(0, "127.0.0.1", () => {
      fs.writeFileSync(stateFile, JSON.stringify({
        pid: process.pid, port: server.address().port, token: "old-token",
      }));
      console.log("ready");
    });
  `, stateFile, version, openLog], { stdio: ["ignore", "pipe", "inherit"] });
  t.after(async () => {
    await execFileAsync(process.execPath, [CLI_PATH, "--stop"], { env, timeout: 5000 });
    oldDaemon.kill();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  await once(oldDaemon.stdout, "data", { signal: AbortSignal.timeout(5000) });

  const { stdout } = await execFileAsync(process.execPath, [CLI_PATH, "--offline", "--no-open", mdFile], {
    env,
    timeout: 10_000,
  });
  const url = new URL(stdout.trim());
  const health = await (await fetch(new URL("/health", url))).json();
  assert.equal(health.protocolVersion, DAEMON_PROTOCOL_VERSION);
  assert.notEqual(health.pid, oldDaemon.pid);
  assert.equal(fs.existsSync(openLog), false);
  const page = await fetch(url);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-security-policy"), /img-src 'self' data:/);
  assert.match(await page.text(), /data-offline-forced="true"/);
});

test("browser launcher resolves Windows Edge, Firefox chromeless profile, and macOS Safari", () => {
  assert.equal(normalizeAppMode("1"), "auto");
  assert.equal(normalizeAppMode("Firefox"), "firefox");
  assert.equal(normalizeAppMode("0"), null);
  assert.throws(() => normalizeAppMode("unknown-browser"), /Invalid --app target/);

  const url = "http://127.0.0.1:41234/s/abc/README.md";
  const appUrl = "http://127.0.0.1:41234/kate-md-preview?target=%2Fs%2Fabc%2FREADME.md";

  // Windows: detects preinstalled Microsoft Edge for --app
  const edgePath = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
  const winLaunch = resolveBrowserLaunch({
    url,
    appUrl,
    appMode: "auto",
    platform: "win32",
    env: { "PROGRAMFILES(X86)": "C:\\Program Files (x86)" },
    existsSync: (p) => p === edgePath,
    findInPath: () => null,
  });
  assert.equal(winLaunch.kind, "chromium");
  assert.equal(winLaunch.cmd, edgePath);
  assert.deepEqual(winLaunch.args, [`--app=${appUrl}`]);

  const linuxBrowsers = {
    chrome: "/usr/bin/google-chrome-stable",
    chromium: "/usr/bin/chromium",
    edge: "/usr/bin/microsoft-edge-stable",
    brave: "/usr/bin/brave-browser",
  };
  for (const [appMode, executable] of Object.entries(linuxBrowsers)) {
    const launch = resolveBrowserLaunch({
      url, appUrl, appMode, platform: "linux",
      existsSync: (candidate) => Object.values(linuxBrowsers).includes(candidate),
      findInPath: () => null,
    });
    assert.equal(launch.kind, "chromium");
    assert.equal(launch.cmd, executable);
    assert.deepEqual(launch.args, [`--app=${appUrl}`]);
  }

  const programFiles = "C:\\Program Files";
  const chromePath = path.win32.join(programFiles, "Google\\Chrome\\Application\\chrome.exe");
  const chromiumPath = path.win32.join(programFiles, "Chromium\\Application\\chrome.exe");
  const winOptions = {
    url: "http://127.0.0.1:41234/s/abc/%E4%B8%AD%20O'Connor.md",
    platform: "win32",
    env: { PROGRAMFILES: programFiles },
    findInPath: () => null,
  };
  const chromium = resolveBrowserLaunch({
    ...winOptions,
    appMode: "chromium",
    existsSync: (p) => [chromePath, chromiumPath].includes(p),
  });
  assert.equal(chromium.cmd, chromiumPath);
  assert.throws(() => resolveBrowserLaunch({
    ...winOptions,
    appMode: "chromium",
    existsSync: (p) => p === chromePath,
  }), /chromium was not found/);

  const winDefault = resolveBrowserLaunch(winOptions);
  assert.equal(winDefault.kind, "default");
  assert.equal(path.win32.basename(winDefault.cmd), "powershell.exe");
  assert.match(winDefault.args.at(-1), /-FilePath \$env:KATE_MD_PREVIEW_OPEN_URL/);
  assert.ok(winDefault.args.every((argument) => !argument.includes(winOptions.url)));
  assert.equal(winDefault.env.KATE_MD_PREVIEW_OPEN_URL, winOptions.url);

  // Linux: Chromium --app must not pass process-global --class= (would hijack normal Chrome icon)
  const linuxChrome = resolveBrowserLaunch({
    url,
    appUrl,
    appMode: "auto",
    platform: "linux",
    existsSync: (p) => p === "/usr/bin/google-chrome-stable",
    findInPath: () => null,
  });
  assert.equal(linuxChrome.kind, "chromium");
  assert.equal(linuxChrome.cmd, "/usr/bin/google-chrome-stable");
  assert.deepEqual(linuxChrome.args, [`--app=${appUrl}`]);

  // Linux: recover missing/stale display vars (e.g. inside tmux) without touching SSH or healthy GUI sessions
  assert.equal(
    resolveLinuxDisplayEnv({
      platform: "linux",
      env: { WAYLAND_DISPLAY: "wayland-1", XDG_RUNTIME_DIR: "/run/user/1000" },
      existsSync: () => true,
      readSystemdEnv: () => { throw new Error("should not query systemd when display is healthy"); },
    }),
    null
  );
  assert.equal(
    resolveLinuxDisplayEnv({
      platform: "linux",
      env: { SSH_CONNECTION: "1.2.3.4 1234 5.6.7.8 22", XDG_RUNTIME_DIR: "/run/user/1000" },
      readSystemdEnv: () => "WAYLAND_DISPLAY=wayland-1\nDISPLAY=:1\n",
    }),
    null
  );
  const tmuxRecovered = resolveLinuxDisplayEnv({
    platform: "linux",
    env: {
      TMUX: "/tmp/tmux-1000/default,1,0",
      SSH_CONNECTION: "100.102.78.24 54760 100.120.252.6 22",
      XDG_RUNTIME_DIR: "/run/user/1000",
      XDG_SESSION_TYPE: "tty",
    },
    readSystemdEnv: () => "DISPLAY=:1\nWAYLAND_DISPLAY=wayland-1\nXDG_SESSION_TYPE=wayland\nXDG_CURRENT_DESKTOP=KDE\n",
  });
  assert.equal(tmuxRecovered.WAYLAND_DISPLAY, "wayland-1");
  assert.equal(tmuxRecovered.DISPLAY, ":1");
  assert.equal(tmuxRecovered.XDG_SESSION_TYPE, "wayland");

  const staleWaylandRecovered = resolveLinuxDisplayEnv({
    platform: "linux",
    env: { WAYLAND_DISPLAY: "wayland-0", XDG_RUNTIME_DIR: "/run/user/1000" },
    existsSync: (p) => p === "/run/user/1000/wayland-1",
    readSystemdEnv: () => "",
    readdirSync: () => ["wayland-1", "wayland-1.lock"],
    lstatSync: () => ({ isSocket: () => true }),
  });
  assert.equal(staleWaylandRecovered.WAYLAND_DISPLAY, "wayland-1");
  assert.equal(staleWaylandRecovered.XDG_SESSION_TYPE, "wayland");

  // Linux: falls back to Firefox chromeless profile when Chromium is absent
  const linuxFf = resolveBrowserLaunch({
    url,
    appUrl,
    appMode: "auto",
    platform: "linux",
    existsSync: (p) => p === "/usr/bin/firefox",
    findInPath: () => null,
    prepareFirefoxProfile: () => "/tmp/ff-profile",
  });
  assert.equal(linuxFf.kind, "firefox");
  assert.equal(linuxFf.cmd, "/usr/bin/firefox");
  assert.deepEqual(linuxFf.args, ["--no-remote", "--profile", "/tmp/ff-profile", "--name", "kate-md-preview", url]);

  // macOS: falls back to Safari dedicated window via osascript when Chromium & Firefox absent
  const macSafari = resolveBrowserLaunch({
    url,
    appUrl,
    appMode: "auto",
    platform: "darwin",
    existsSync: () => false,
    findInPath: () => null,
  });
  assert.equal(macSafari.kind, "safari");
  assert.equal(macSafari.cmd, "osascript");
  assert.equal(macSafari.args[0], "-e");
  assert.equal(macSafari.args[2], url);

  // Firefox profile creation + live lock overflow handling + stale overflow pruning
  const tmpCache = fs.mkdtempSync(path.join(os.tmpdir(), "kate-md-test-ff-"));
  try {
    const linuxProfileOptions = { platform: "linux", cacheRoot: tmpCache };
    const staleOverflow = path.join(tmpCache, "firefox-app-profile-999999-1");
    fs.mkdirSync(staleOverflow, { recursive: true });

    const p1 = ensureFirefoxAppProfile(linuxProfileOptions);
    assert.equal(p1, path.join(tmpCache, "firefox-app-profile"));
    assert.ok(!fs.existsSync(staleOverflow), "stale unlocked overflow profile should be pruned");
    assert.match(fs.readFileSync(path.join(p1, "user.js"), "utf8"), /legacyUserProfileCustomizations/);
    assert.match(fs.readFileSync(path.join(p1, "chrome", "userChrome.css"), "utf8"), /#TabsToolbar/);

    // Windows hosts can exercise the Linux fallback without symlink privileges.
    const lockPath = path.join(p1, "lock");
    if (process.platform === "win32") {
      fs.writeFileSync(lockPath, "");
    } else {
      fs.symlinkSync(`127.0.1.1:+${process.pid}`, lockPath);
    }
    const p2 = ensureFirefoxAppProfile(linuxProfileOptions);
    assert.notEqual(p2, p1);
    assert.ok(fs.existsSync(path.join(p2, "chrome", "userChrome.css")));

    fs.unlinkSync(lockPath);
    fs.writeFileSync(path.join(p1, ".parentlock"), "");
    const macFirefoxPath = "/Applications/Firefox.app/Contents/MacOS/firefox";
    const macFirefox = resolveBrowserLaunch({
      url,
      appMode: "auto",
      platform: "darwin",
      existsSync: (p) => p === macFirefoxPath,
      prepareFirefoxProfile: () => ensureFirefoxAppProfile({ platform: "darwin", cacheRoot: tmpCache }),
    });
    assert.deepEqual(macFirefox, {
      kind: "firefox",
      cmd: macFirefoxPath,
      args: ["--profile", p1, "--new-window", url],
    });

    // Windows Firefox leaves parent.lock behind after releasing the actual lock.
    fs.writeFileSync(path.join(p1, "parent.lock"), "");
    const winFirefoxPath = path.win32.join(programFiles, "Mozilla Firefox\\firefox.exe");
    const winFirefox = resolveBrowserLaunch({
      ...winOptions,
      appMode: "firefox",
      existsSync: (p) => p === winFirefoxPath,
      prepareFirefoxProfile: () => ensureFirefoxAppProfile({ platform: "win32", cacheRoot: tmpCache }),
    });
    assert.deepEqual(winFirefox, {
      kind: "firefox",
      cmd: winFirefoxPath,
      args: ["--profile", p1, "--new-window", winOptions.url],
    });
  } finally {
    fs.rmSync(tmpCache, { recursive: true, force: true });
  }
});

test("Linux context menu installer and uninstaller are idempotent with proper permissions", () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "kate-md-test-menu-"));
  const applicationsDir = path.join(tmpData, "applications");
  const serviceMenusDir = path.join(tmpData, "kio", "servicemenus");
  const unrelatedDesktop = path.join(applicationsDir, "unrelated.desktop");

  try {
    fs.mkdirSync(applicationsDir, { recursive: true });
    fs.writeFileSync(unrelatedDesktop, "[Desktop Entry]\nName=Unrelated\n");

    const first = installLinuxMenu({
      cliPath: CLI_PATH,
      nodePath: "/usr/bin/node",
      applicationsDir,
      serviceMenusDir,
      refreshCaches: false,
    });
    assert.equal(first.length, 2);
    assert.ok(first.every((item) => item.status === "installed"));

    const openWithText = fs.readFileSync(first[0].filePath, "utf8");
    assert.match(openWithText, /^MimeType=text\/markdown;$/m);
    assert.match(openWithText, /^NoDisplay=true$/m);
    assert.match(openWithText, /--app %f$/m);

    const dolphinText = fs.readFileSync(first[1].filePath, "utf8");
    assert.match(dolphinText, /^Type=Service$/m);
    assert.match(dolphinText, /^MimeType=text\/markdown;$/m);
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(first[0].filePath).mode & 0o777, 0o644);
      assert.equal(fs.statSync(first[1].filePath).mode & 0o777, 0o755);
    }

    // 2nd run: idempotent
    const second = installLinuxMenu({
      cliPath: CLI_PATH,
      nodePath: "/usr/bin/node",
      applicationsDir,
      serviceMenusDir,
      refreshCaches: false,
    });
    assert.ok(second.every((item) => item.status === "unchanged"));

    // Switching to --browser updates cleanly
    const third = installLinuxMenu({
      cliPath: CLI_PATH,
      nodePath: "/usr/bin/node",
      applicationsDir,
      serviceMenusDir,
      useBrowser: true,
      refreshCaches: false,
    });
    assert.ok(third.every((item) => item.status === "updated"));
    assert.match(fs.readFileSync(third[0].filePath, "utf8"), /--browser %f$/m);

    if (process.platform === "linux") {
      const env = { ...process.env, XDG_DATA_HOME: tmpData };
      const cliInstall1 = execFileSync(process.execPath, [CLI_PATH, "install-menu"], {
        env,
        encoding: "utf8",
      });
      assert.match(cliInstall1, /Updated:|Installed:/);
      const cliInstall2 = execFileSync(process.execPath, [CLI_PATH, "install-menu"], {
        env,
        encoding: "utf8",
      });
      assert.match(cliInstall2, /already up to date/);

      const cliUninstall1 = execFileSync(process.execPath, [CLI_PATH, "uninstall-menu"], {
        env,
        encoding: "utf8",
      });
      assert.match(cliUninstall1, /Removed:/);
      const cliUninstall2 = execFileSync(process.execPath, [CLI_PATH, "uninstall-menu"], {
        env,
        encoding: "utf8",
      });
      assert.match(cliUninstall2, /Already uninstalled/);
    }

    assert.ok(fs.existsSync(unrelatedDesktop), "unrelated desktop file must remain intact");
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test("Windows context menu installs a launcher and icons and upgrades older entries", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kate-md-test-winmenu-"));
  const registry = new Map();
  const registryIcons = new Map();
  let failedWriteKey;
  let failDelete = false;

  const mockReg = (cmd, args) => {
    assert.equal(cmd, "reg");
    const op = args[0];
    const key = args[1];
    const isIconValue = args[2] === "/v" && args[3] === "Icon";
    const values = isIconValue ? registryIcons : registry;
    if (op === "query") {
      if (values.has(key)) {
        const name = isIconValue ? "Icon" : "(Default)";
        return { status: 0, stdout: `    ${name}    REG_SZ    ${values.get(key)}\r\n`, stderr: "" };
      }
      return { status: 1, stdout: "", stderr: "ERROR: The system was unable to find the specified registry key" };
    }
    if (op === "add") {
      if (key === failedWriteKey) return { status: 1, stderr: "Access denied" };
      const valIdx = args.indexOf("/d");
      values.set(key, valIdx !== -1 ? args[valIdx + 1] : "");
      return { status: 0, stdout: "", stderr: "" };
    }
    if (op === "delete") {
      if (failDelete) return { status: 1, stderr: "Access denied" };
      registryIcons.delete(key);
      for (const k of Array.from(registry.keys())) {
        if (k === key || k.startsWith(`${key}\\`)) registry.delete(k);
      }
      return { status: 0, stdout: "", stderr: "" };
    }
    throw new Error(`Unexpected reg op: ${op}`);
  };

  const nodePath = "C:\\Users\\张三\\Node JS\\node.exe";
  const cliPath = "C:\\Users\\张三\\npm\\Markdown 📘\\bin\\cli.mjs";
  const documentPath = "C:\\Users\\张三\\%TEMP%\\我的文档.md";
  const options = { cliPath, nodePath, menuDir: tmpDir, runCommand: mockReg, cscPath: null };
  try {
    const first = installWindowsMenu(options);
    assert.equal(first.length, 4);
    assert.ok(first.every((item) => item.status === "installed"));

    const launcherPath = path.join(tmpDir, "launch.js");
    const legacyPath = path.join(tmpDir, "launch.vbs");
    const iconPath = path.join(tmpDir, "kate-md-preview.ico");
    const icon = fs.readFileSync(iconPath);
    assert.equal(icon.readUInt16LE(2), 1);
    const iconSizes = Array.from({ length: icon.readUInt16LE(4) }, (_, i) => icon[6 + i * 16] || 256);
    assert.ok(iconSizes.includes(16) && iconSizes.includes(32));
    const keys = getWindowsRegistryKeys();
    for (const { shellKey } of keys) {
      assert.equal(registryIcons.get(shellKey), `"${iconPath}",0`);
    }
    const launcher = fs.readFileSync(launcherPath, "utf8");
    assert.doesNotMatch(launcher, /[^\x00-\x7f]/);
    const calls = [];
    runInNewContext(launcher, {
      WScript: { Arguments: { length: 1, Item: () => documentPath } },
      ActiveXObject: function (name) {
        assert.equal(name, "Shell.Application");
        this.ShellExecute = (...args) => calls.push(args);
      },
    });
    assert.deepEqual(calls, [[nodePath, `"${cliPath}" --app "${documentPath}"`, "", "open", 0]]);

    // 2nd run: idempotent
    const second = installWindowsMenu(options);
    assert.ok(second.every((item) => item.status === "unchanged"));

    // Existing JScript installations have valid commands but no icon registration.
    registryIcons.clear();
    fs.unlinkSync(iconPath);
    failedWriteKey = keys[0].commandKey;
    const withIcons = installWindowsMenu(options);
    assert.equal(withIcons[0].status, "unchanged");
    assert.deepEqual(withIcons.slice(2).map((item) => item.status), ["updated", "updated"]);
    assert.deepEqual(fs.readFileSync(iconPath), icon);
    assert.equal(registryIcons.size, 2);

    fs.writeFileSync(legacyPath, "legacy launcher");
    for (const { commandKey } of keys) {
      registry.set(commandKey, `wscript.exe "${legacyPath}" "%1"`);
    }
    failedWriteKey = keys[1].commandKey;
    assert.throws(() => installWindowsMenu({ ...options, useBrowser: true }), /Access denied/);
    assert.ok(fs.existsSync(legacyPath));
    assert.match(registry.get(keys[0].commandKey), /\/\/E:JScript.+launch\.js/);
    assert.match(registry.get(keys[1].commandKey), /launch\.vbs/);
    failedWriteKey = undefined;
    installWindowsMenu({ ...options, useBrowser: true });
    assert.match(fs.readFileSync(launcherPath, "utf8"), /--browser/);
    assert.ok(!fs.existsSync(legacyPath));

    failDelete = true;
    assert.throws(() => uninstallWindowsMenu(options), /Access denied/);
    assert.ok(fs.existsSync(launcherPath));
    assert.ok(fs.existsSync(iconPath));
    failDelete = false;
    const removed1 = uninstallWindowsMenu({ menuDir: tmpDir, runCommand: mockReg });
    assert.equal(removed1.length, 4);
    assert.ok(!fs.existsSync(launcherPath));
    assert.ok(!fs.existsSync(iconPath));
    assert.equal(registryIcons.size, 0);
    assert.equal(registry.size, 0);

    const removed2 = uninstallWindowsMenu({ menuDir: tmpDir, runCommand: mockReg });
    assert.equal(removed2.length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Windows context menu compiles native exe via csc.exe for Open With and falls back cleanly on failure", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kate-md-test-winexe-"));
  // regStore: Map<key, Map<valueName, value>>  (valueName "" represents (Default))
  const regStore = new Map();
  let cscCalls = 0;
  let failCsc = false;
  const fakeCsc = "C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe";

  const setReg = (key, name, val) => {
    if (!regStore.has(key)) regStore.set(key, new Map());
    regStore.get(key).set(name, val);
  };

  const mockCmd = (cmd, args) => {
    if (cmd === fakeCsc) {
      cscCalls++;
      if (failCsc) return { status: 1, stdout: "", stderr: "csc blocked by policy" };
      assert.ok(args.includes("/target:winexe"));
      const outArg = args.find((a) => a.startsWith("/out:"));
      const iconArg = args.find((a) => a.startsWith("/win32icon:"));
      const csFile = args.at(-1);
      assert.ok(outArg && iconArg && csFile);
      assert.ok(fs.existsSync(iconArg.slice("/win32icon:".length)));
      const csSource = fs.readFileSync(csFile, "utf8");
      assert.doesNotMatch(csSource, /[^\x00-\x7f]/);
      assert.match(csSource, /AssemblyTitle\("Markdown Preview"\)/);
      assert.match(csSource, /CreateNoWindow = true/);
      fs.writeFileSync(outArg.slice("/out:".length), Buffer.from("MZ-FAKE-WINEXE"));
      return { status: 0, stdout: "", stderr: "" };
    }

    assert.equal(cmd, "reg");
    const op = args[0];
    const key = args[1];
    const vIdx = args.indexOf("/v");
    const valueName = vIdx !== -1 ? args[vIdx + 1] : args.includes("/ve") ? "" : null;

    if (op === "query") {
      const bucket = regStore.get(key);
      if (!bucket) return { status: 1, stdout: "", stderr: "not found" };
      if (valueName === null) return { status: 0, stdout: key, stderr: "" };
      if (!bucket.has(valueName)) return { status: 1, stdout: "", stderr: "value not found" };
      const label = valueName === "" ? "(Default)" : valueName;
      return { status: 0, stdout: `    ${label}    REG_SZ    ${bucket.get(valueName)}\r\n`, stderr: "" };
    }

    if (op === "add") {
      const dIdx = args.indexOf("/d");
      setReg(key, valueName ?? "", dIdx !== -1 ? args[dIdx + 1] : "");
      return { status: 0, stdout: "", stderr: "" };
    }

    if (op === "delete") {
      if (valueName !== null) {
        const bucket = regStore.get(key);
        if (bucket) bucket.delete(valueName);
      } else {
        for (const k of Array.from(regStore.keys())) {
          if (k === key || k.startsWith(`${key}\\`)) regStore.delete(k);
        }
      }
      return { status: 0, stdout: "", stderr: "" };
    }

    throw new Error(`Unexpected command: ${cmd} ${args.join(" ")}`);
  };

  const nodePath = "C:\\Users\\张三\\nodejs\\node.exe";
  const cliPath = "C:\\Users\\张三\\npm\\cli.mjs";
  const ow = getWindowsOpenWithKeys();

  try {
    // Seed an unrelated app in .md\OpenWithProgids to verify we never clobber it
    setReg(ow.openWithProgidsKeys[0].key, "OtherApp.Markdown", "");
    // Seed an old JScript launcher to verify upgrade cleans it up
    const oldJscriptPath = path.join(tmpDir, "launch.js");
    fs.writeFileSync(oldJscriptPath, "// old jscript");

    const csSample = buildWindowsLauncherCSharp({ nodePath, cliPath, useBrowser: false });
    assert.doesNotMatch(csSample, /[^\x00-\x7f]/);

    // 1st install: compiles native exe and registers both shell menu and Open With
    const first = installWindowsMenu({
      cliPath,
      nodePath,
      menuDir: tmpDir,
      runCommand: mockCmd,
      cscPath: fakeCsc,
    });
    assert.equal(cscCalls, 1);
    assert.ok(first.some((r) => r.name === "Windows Native Launcher" && r.status === "installed"));
    assert.ok(first.some((r) => r.name === "Windows Open With" && r.status === "installed"));
    const exePath = path.join(tmpDir, "kate-md-preview.exe");
    assert.ok(fs.existsSync(exePath));
    assert.ok(!fs.existsSync(oldJscriptPath), "stale launch.js should be removed after exe install");
    assert.equal(regStore.get(ow.progIdCommandKey)?.get(""), `"${exePath}" "%1"`);
    assert.equal(regStore.get(ow.progIdAppKey)?.get("ApplicationName"), "Markdown Preview");
    assert.equal(regStore.get(ow.progIdAppKey)?.get("ApplicationIcon"), `"${exePath}",0`);
    assert.equal(regStore.get(ow.appKey)?.get("ApplicationIcon"), `"${exePath}",0`);
    assert.equal(regStore.get(ow.appIconKey)?.get(""), `"${exePath}",0`);
    assert.equal(regStore.get(ow.appCommandKey)?.get(""), `"${exePath}" "%1"`);
    assert.ok(regStore.get(ow.openWithProgidsKeys[0].key)?.has(ow.progId));
    assert.ok(regStore.get(ow.openWithProgidsKeys[0].key)?.has("OtherApp.Markdown"));

    // 2nd install: fully idempotent (does not recompile)
    const second = installWindowsMenu({
      cliPath,
      nodePath,
      menuDir: tmpDir,
      runCommand: mockCmd,
      cscPath: fakeCsc,
    });
    assert.equal(cscCalls, 1);
    assert.ok(second.every((r) => r.status === "unchanged"));

    // Changing --browser recompiles cleanly
    const third = installWindowsMenu({
      cliPath,
      nodePath,
      menuDir: tmpDir,
      useBrowser: true,
      runCommand: mockCmd,
      cscPath: fakeCsc,
    });
    assert.equal(cscCalls, 2);
    assert.equal(third[0].status, "updated");

    // Automatic fallback when csc.exe fails: writes launch.js and cleans up stale exe + Open With
    failCsc = true;
    const fallback = installWindowsMenu({
      cliPath,
      nodePath,
      menuDir: tmpDir,
      useBrowser: false,
      runCommand: mockCmd,
      cscPath: fakeCsc,
    });
    assert.ok(fallback.some((r) => r.name === "Windows Silent Launcher"));
    assert.ok(!fallback.some((r) => r.name === "Windows Open With"));
    assert.ok(fs.existsSync(path.join(tmpDir, "launch.js")));
    assert.ok(!fs.existsSync(exePath));
    assert.ok(!regStore.has(ow.progIdKey));
    assert.ok(!regStore.get(ow.openWithProgidsKeys[0].key)?.has(ow.progId));
    assert.ok(regStore.get(ow.openWithProgidsKeys[0].key)?.has("OtherApp.Markdown"));

    // Re-enable csc.exe, install again, then verify uninstall preserves OtherApp.Markdown
    failCsc = false;
    installWindowsMenu({
      cliPath,
      nodePath,
      menuDir: tmpDir,
      runCommand: mockCmd,
      cscPath: fakeCsc,
    });
    const removed1 = uninstallWindowsMenu({ menuDir: tmpDir, runCommand: mockCmd });
    assert.ok(removed1.length > 0);
    assert.ok(!fs.existsSync(exePath));
    assert.ok(!fs.existsSync(path.join(tmpDir, "launcher.json")));
    assert.ok(!regStore.has(ow.progIdKey));
    assert.ok(!regStore.has(ow.appKey));
    assert.ok(!regStore.get(ow.openWithProgidsKeys[0].key)?.has(ow.progId));
    assert.ok(
      regStore.get(ow.openWithProgidsKeys[0].key)?.has("OtherApp.Markdown"),
      "unrelated OpenWithProgids entry must remain intact"
    );

    const removed2 = uninstallWindowsMenu({ menuDir: tmpDir, runCommand: mockCmd });
    assert.equal(removed2.length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("macOS Finder Open With installer builds .app bundle with Markdown plist idempotently", () => {
  const tmpApps = fs.mkdtempSync(path.join(os.tmpdir(), "kate-md-test-macmenu-"));
  const plistValues = new Map();
  let compileCount = 0;
  const cliPath = path.join(tmpApps, 'Path with apostrophe\'s and "quotes"', "cli.mjs");
  const nodePath = process.execPath;

  const runCommand = (cmd, args) => {
    if (cmd === "osacompile") {
      compileCount++;
      assert.deepEqual(args.slice(0, 3), ["-l", "JavaScript", "-o"]);
      const script = fs.readFileSync(args[4], "utf8");
      assert.match(script, /function openDocuments\(documents\)/);
      assert.ok(script.includes(JSON.stringify(cliPath)));
    }
    if (cmd === "plutil" && args[0] === "-replace") plistValues.set(args[1], args[3]);
    if (cmd === "codesign") {
      assert.ok(fs.existsSync(path.join(args.at(-1), "Contents", "Resources", "kate-md-preview.json")));
    }
    if (process.platform === "darwin" && !cmd.endsWith("lsregister")) {
      return spawnSync(cmd, args, { encoding: "utf8" });
    }
    return { status: 0, stdout: "", stderr: "" };
  };
  const options = { cliPath, nodePath, applicationsDir: tmpApps, runCommand };

  try {
    const first = installMacMenu(options);
    assert.equal(first.length, 1);
    assert.equal(first[0].status, "installed");
    assert.equal(compileCount, 1);

    const appPath = first[0].filePath;
    assert.equal(plistValues.get("CFBundleIconFile"), "kate-md-preview.icns");
    assert.equal(plistValues.get("LSUIElement"), "YES");
    const [documentType] = JSON.parse(plistValues.get("CFBundleDocumentTypes"));
    assert.equal(documentType.LSHandlerRank, "Alternate");
    assert.deepEqual(documentType.LSItemContentTypes, ["net.daringfireball.markdown"]);
    const [importedType] = JSON.parse(plistValues.get("UTImportedTypeDeclarations"));
    assert.deepEqual(importedType.UTTypeTagSpecification["public.filename-extension"], ["md", "markdown", "mdown", "mkd"]);

    const second = installMacMenu(options);
    assert.equal(second[0].status, "unchanged");
    assert.equal(compileCount, 1);

    // Launcher version 3 generated an icon with a single 256 x 256 representation.
    const markerPath = path.join(appPath, "Contents", "Resources", "kate-md-preview.json");
    const marker = JSON.parse(fs.readFileSync(markerPath, "utf8"));
    fs.writeFileSync(markerPath, JSON.stringify({ ...marker, launcherVersion: 3 }));
    const updated = installMacMenu(options);
    assert.equal(updated[0].status, "updated");
    assert.equal(compileCount, 2);

    const icon = fs.readFileSync(path.join(path.dirname(markerPath), "kate-md-preview.icns"));
    assert.equal(icon.toString("ascii", 0, 4), "icns");
    assert.equal(icon.readUInt32BE(4), icon.length);
    const sizes = new Map();
    for (let offset = 8; offset < icon.length;) {
      const type = icon.toString("ascii", offset, offset + 4);
      const chunkSize = icon.readUInt32BE(offset + 4);
      assert.ok(chunkSize >= 8 && offset + chunkSize <= icon.length);
      if (icon.toString("ascii", offset + 9, offset + 12) === "PNG") {
        sizes.set(type, icon.readUInt32BE(offset + 24));
      }
      offset += chunkSize;
    }
    assert.equal(sizes.get("icp4"), 16);
    assert.equal(sizes.get("ic11"), 32);
    assert.equal(sizes.get("ic12"), 64);
    if (process.platform === "darwin") {
      const plistPath = path.join(appPath, "Contents", "Info.plist");
      const plist = JSON.parse(execFileSync("plutil", ["-convert", "json", "-o", "-", plistPath], { encoding: "utf8" }));
      assert.equal(plist.CFBundleIconFile, "kate-md-preview.icns");
      assert.equal(plist.CFBundleIconName, undefined);
      execFileSync("codesign", ["--verify", "--strict", appPath]);
    }

    const removed1 = uninstallMacMenu(options);
    assert.equal(removed1.length, 1);
    assert.ok(!fs.existsSync(appPath));

    const removed2 = uninstallMacMenu(options);
    assert.equal(removed2.length, 0);
  } finally {
    fs.rmSync(tmpApps, { recursive: true, force: true });
  }
});

test("terminal formatter applies ANSI colors and cross-platform Unicode/ASCII glyphs cleanly", () => {
  assert.equal(supportsColor({ stream: { isTTY: true }, env: {} }), true);
  assert.equal(supportsColor({ stream: { isTTY: false }, env: {} }), false);
  assert.equal(supportsColor({ stream: { isTTY: true }, env: { NO_COLOR: "1" } }), false);
  assert.equal(supportsColor({ stream: { isTTY: false }, env: { FORCE_COLOR: "1" } }), true);
  assert.equal(supportsColor({ stream: { isTTY: true }, env: { TERM: "dumb" } }), false);
  assert.equal(supportsColor({ stream: { isTTY: true, hasColors: () => false }, env: {} }), false);

  // Cross-platform Unicode detection
  assert.equal(supportsUnicode({ platform: "linux", env: { LANG: "en_US.UTF-8" } }), true);
  assert.equal(supportsUnicode({ platform: "darwin", env: {} }), true);
  assert.equal(supportsUnicode({ platform: "linux", env: { LC_ALL: "C" } }), false);
  assert.equal(supportsUnicode({ platform: "win32", env: {} }), false);
  assert.equal(supportsUnicode({ platform: "win32", env: { WT_SESSION: "abc" } }), true);
  assert.equal(supportsUnicode({ platform: "win32", env: { TERM_PROGRAM: "vscode" } }), true);

  const plainUnicode = createFormatter({ color: false, unicode: true });
  assert.equal(plainUnicode.ok("Done"), "✓ Done");
  assert.doesNotMatch(plainUnicode.url("http://127.0.0.1:3000"), /\x1b\[/);

  const asciiFallback = createFormatter({ color: false, unicode: false });
  assert.equal(asciiFallback.ok("Done"), "+ Done");
  assert.equal(asciiFallback.err("Boom"), "x Boom");
  assert.equal(asciiFallback.glyphs.arrow, "->");
  assert.doesNotMatch(
    [
      asciiFallback.brand("app"),
      asciiFallback.ok("ok"),
      asciiFallback.update("up"),
      asciiFallback.warn("w"),
      asciiFallback.err("e"),
      asciiFallback.note("n"),
    ].join(" "),
    /[^\x00-\x7f]/
  );

  const styled = createFormatter({ color: true, unicode: true });
  assert.match(styled.ok("Done"), /\x1b\[32m✓\x1b\[0m Done/);
  assert.match(styled.err("Boom"), /\x1b\[31m✗\x1b\[0m Boom/);
  assert.match(styled.url("http://127.0.0.1:3000"), /\x1b\[36m\x1b\[4mhttp:\/\/127\.0\.0\.1:3000\x1b\[0m/);

  const uniBanner = plainUnicode.banner({ version: "1.4.0", subtitle: "foreground preview", active: true });
  assert.equal(uniBanner.split("\n").length, 3);
  assert.match(uniBanner, /█▄ ▄█/);
  assert.match(uniBanner, /\(●\)/);

  const asciiActive = asciiFallback.banner({ version: "1.4.0", subtitle: "daemon status", active: true });
  assert.equal(asciiActive.split("\n").length, 3);
  assert.doesNotMatch(asciiActive, /[^\x00-\x7f]/);
  assert.match(asciiActive, /\(o\)/);

  const asciiIdle = asciiFallback.banner({ version: "1.4.0", subtitle: "daemon status", active: false });
  assert.equal(asciiIdle.split("\n").length, 3);
  assert.doesNotMatch(asciiIdle, /[^\x00-\x7f]/);
  assert.match(asciiIdle, /<  ---  >/);
});

test("security: renderer strips XSS payloads, unsafe schemes, inline styles, and forged slots while preserving safe GitHub HTML", () => {
  const malicious = [
    '<script>alert("xss")</script>',
    "",
    '<img src="x" onerror="alert(1)">',
    "",
    '<img src="https://evil.test/track.png" alt="<script>alert(2)</script>">',
    "",
    '<iframe srcdoc="<script>alert(3)</script>"></iframe>',
    "",
    '<object data="javascript:alert(4)"></object>',
    "",
    '<svg onload="alert(5)"><script>alert(6)</script><foreignObject><img src="https://evil.test/in-svg.png"><div>x</div></foreignObject></svg>',
    "",
    '<style>body { background: url(https://evil.test/css.png); }</style>',
    "",
    '<a href="javascript:alert(7)" name="trust-btn">js-link</a>',
    "",
    '<a href="vbscript:msgbox(1)">vb</a>',
    "",
    '<a href="data:text/html,<script>alert(8)</script>">data-link</a>',
    "",
    '<div style="background:url(https://evil.test/leak.png)">styled</div>',
    "",
    '<input type="text" value="phish">',
    "",
    '<div id="outline-panel" data-kmp-slot="000000000000000000000000-0">forged</div>',
    "",
    "## Outline Nav",
    "",
    "Inline math attack: $\\href{javascript:alert(9)}{mathlink}$",
    "",
    '<div align="center">Centered</div>',
    "",
    "- [x] Done task",
    "- [ ] Pending task",
    "",
    "![local diagram](diagram.png)",
    "![inline pixel](data:image/png;base64,iVBORw0KGgo=)",
    "[docs](https://example.com/docs)",
  ].join("\n");

  const { html, remoteImages, blockedRemoteImages } = renderMarkdown(malicious);
  assert.equal(remoteImages, 1);
  assert.equal(blockedRemoteImages, 1);

  assert.doesNotMatch(html, /<script/i);
  assert.doesNotMatch(html, /onerror\s*=/i);
  assert.doesNotMatch(html, /onload\s*=/i);
  assert.doesNotMatch(html, /<iframe/i);
  assert.doesNotMatch(html, /<object/i);
  assert.doesNotMatch(html, /<svg/i);
  assert.doesNotMatch(html, /<foreignObject/i);
  assert.doesNotMatch(html, /<style/i);
  assert.doesNotMatch(html, /href="javascript:/i);
  assert.doesNotMatch(html, /href="vbscript:/i);
  assert.doesNotMatch(html, /href="data:text\/html/i);
  assert.doesNotMatch(html, /style="[^"]*background/i);
  assert.doesNotMatch(html, /<input[^>]*type="text"/i);
  assert.doesNotMatch(html, /data-kmp-slot=/i);
  assert.doesNotMatch(html, /data-kmp-(?:rm|blk)=/i);
  assert.doesNotMatch(html, /https:\/\/evil\.test/i);
  // KaTeX trust:false refuses \href{javascript:...} (renders error color or plain text, never a link)
  assert.doesNotMatch(html, /<a[^>]*mathlink/i);

  // Reserved preview shell IDs & names are prefixed to prevent DOM clobbering
  assert.doesNotMatch(html, /\bid="outline-panel"/);
  assert.doesNotMatch(html, /\bid="outline-nav"/);
  assert.doesNotMatch(html, /\bname="trust-btn"/);
  assert.match(html, /<div id="user-content-outline-panel">forged<\/div>/);
  assert.match(html, /<h2 id="user-content-outline-nav">Outline Nav<\/h2>/);
  assert.match(html, /<a name="user-content-trust-btn">js-link<\/a>/);

  // Blocked remote image alt text is safely escaped inside a span placeholder
  assert.match(html, /<span[^>]*class="kmp-blocked-img"[^>]*data-remote-blocked="true"[^>]*>Remote image blocked: &lt;script&gt;alert\(2\)&lt;\/script&gt;<\/span>/);

  // Safe GitHub HTML & local/data images remain intact
  assert.match(html, /<div align="center">Centered<\/div>/);
  assert.match(html, /<input[^>]*type="checkbox"[^>]*disabled/);
  assert.match(html, /<img src="diagram\.png" alt="local diagram"/);
  assert.match(html, /<img src="data:image\/png;base64,iVBORw0KGgo=" alt="inline pixel"/);
  assert.match(html, /<a href="https:\/\/example\.com\/docs"[^>]*rel="noopener noreferrer"[^>]*target="_blank"/);
});

test("security: pele Mermaid SVG disables clickable links, external images, and active script content", () => {
  const md = [
    "```mermaid",
    "graph LR",
    '  A["<script>alert(1)</script>Start"] --> B[End]',
    '  click A "javascript:alert(1)" "Exploit"',
    '  click B "https://evil.test/steal" "Track"',
    "```",
  ].join("\n");

  const { html } = renderMarkdown(md);
  assert.match(html, /class="pele-mermaid-diagram"[\s\S]*<svg/);
  assert.doesNotMatch(html, /<script/i);
  assert.doesNotMatch(html, /<foreignObject/i);
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i);
  assert.doesNotMatch(html, /javascript:/i);
  assert.doesNotMatch(html, /https:\/\/evil\.test/i);
  assert.doesNotMatch(html, /<a\b[^>]*href=/i);
});

test("security: server enforces realpath symlink boundary, sensitive file denylist, static allowlist, SVG sandbox, and Markdown-only APIs", async () => {
  const outerDir = fs.mkdtempSync(path.join(os.tmpdir(), "kate-md-sec-outer-"));
  const repoDir = path.join(outerDir, "repo");
  const outsideSecret = path.join(outerDir, "secret.txt");
  fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, ".config"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, ".vscode"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, ".github"), { recursive: true });
  fs.writeFileSync(outsideSecret, "TOP_SECRET_OUTSIDE_REPO");
  fs.writeFileSync(path.join(repoDir, ".git", "config"), "[core]\n\trepositoryformatversion = 0\n");
  fs.writeFileSync(path.join(repoDir, ".config", "secret.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  fs.writeFileSync(path.join(repoDir, ".vscode", "notes.md"), "# Hidden IDE\n");
  fs.writeFileSync(path.join(repoDir, ".github", "CONTRIBUTING.md"), "# Contributing\n");
  fs.writeFileSync(path.join(repoDir, ".env"), "API_KEY=supersecret\n");
  fs.writeFileSync(path.join(repoDir, "id_rsa"), "PRIVATE KEY");
  fs.writeFileSync(path.join(repoDir, "cert.pem"), "CERT");
  fs.writeFileSync(path.join(repoDir, "evil.html"), "<script>alert(1)</script>");
  fs.writeFileSync(path.join(repoDir, "app.js"), "console.log(1);");
  fs.writeFileSync(path.join(repoDir, "data.json"), '{"secret":true}');
  fs.writeFileSync(path.join(repoDir, "notes.txt"), "plain text");
  fs.writeFileSync(path.join(repoDir, "photo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  fs.writeFileSync(path.join(repoDir, "diagram.svg"), '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  fs.writeFileSync(path.join(repoDir, "README.md"), "# Safe Repo\n");

  let hasSymlinks = false;
  if (process.platform !== "win32") {
    fs.symlinkSync(outsideSecret, path.join(repoDir, "escape.png"));
    fs.symlinkSync(outsideSecret, path.join(repoDir, "escape.md"));
    hasSymlinks = true;
  }

  const instance = await startServer({ port: 0, writeState: false, idleTimeoutMs: 0 });
  try {
    const url = instance.openFile(path.join(repoDir, "README.md"));
    const parsed = new URL(url);
    const origin = parsed.origin;
    const base = `${origin}${path.posix.dirname(parsed.pathname)}`;
    const sessionId = parsed.pathname.split("/")[2];

    for (const blocked of [
      ".env",
      ".git/config",
      ".config/secret.png",
      ".vscode/notes.md",
      "id_rsa",
      "cert.pem",
      "evil.html",
      "app.js",
      "data.json",
      "notes.txt",
    ]) {
      const resp = await fetch(`${base}/${blocked}`);
      assert.equal(resp.status, 403, `Expected 403 for ${blocked}, got ${resp.status}`);
    }

    // .github markdown files remain accessible
    const ghResp = await fetch(`${base}/.github/CONTRIBUTING.md`);
    assert.equal(ghResp.status, 200);

    if (hasSymlinks) {
      const escPng = await fetch(`${base}/escape.png`);
      assert.equal(escPng.status, 403, "symlink pointing outside root (.png) must be blocked");
      const escMd = await fetch(`${base}/escape.md`);
      assert.equal(escMd.status, 403, "symlink pointing outside root (.md) must be blocked");
      const escFrag = await fetch(`${origin}/api/fragment?session=${sessionId}&file=escape.md`);
      assert.equal(escFrag.status, 403, "symlink escape via /api/fragment must be blocked");
    }

    // Safe image asset allowed
    const pngResp = await fetch(`${base}/photo.png`);
    assert.equal(pngResp.status, 200);
    assert.equal(pngResp.headers.get("content-type"), "image/png");
    assert.equal(pngResp.headers.get("x-content-type-options"), "nosniff");

    // Static SVG served with strict sandbox CSP
    const svgResp = await fetch(`${base}/diagram.svg`);
    assert.equal(svgResp.status, 200);
    assert.equal(svgResp.headers.get("content-type"), "image/svg+xml");
    assert.equal(svgResp.headers.get("content-security-policy"), "default-src 'none'; sandbox");

    // /api/fragment rejects non-Markdown files and accepts Markdown
    const nonMdFrag = await fetch(`${origin}/api/fragment?session=${sessionId}&file=notes.txt`);
    assert.equal(nonMdFrag.status, 403);
    const envFrag = await fetch(`${origin}/api/fragment?session=${sessionId}&file=.env`);
    assert.equal(envFrag.status, 403);
    const mdFrag = await fetch(`${origin}/api/fragment?session=${sessionId}&file=README.md`);
    assert.equal(mdFrag.status, 200);
  } finally {
    await new Promise((resolve) => instance.server.close(resolve));
    fs.rmSync(outerDir, { recursive: true, force: true });
  }
});

test("security: server blocks DNS rebinding Host, cross-origin requests, missing CSRF, oversized bodies, and redirect injection", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kate-md-sec-http-"));
  const mdFile = path.join(tmpDir, "README.md");
  fs.writeFileSync(mdFile, "# HTTP Security\n");

  const instance = await startServer({ port: 0, writeState: false, idleTimeoutMs: 0 });
  try {
    const url = instance.openFile(mdFile);
    const parsed = new URL(url);
    const origin = parsed.origin;
    const sessionId = parsed.pathname.split("/")[2];

    // DNS Rebinding: arbitrary Host header must be rejected with 403
    const rebindStatus = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port: instance.port,
          path: "/health",
          method: "GET",
          headers: { Host: `evil.example:${instance.port}` },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        }
      );
      req.on("error", reject);
      req.end();
    });
    assert.equal(rebindStatus, 403);

    // Cross-site / bad-origin requests to /api/fragment and /api/events must be rejected
    const crossFrag = await fetch(`${origin}/api/fragment?session=${sessionId}&file=README.md`, {
      headers: { "Sec-Fetch-Site": "cross-site" },
    });
    assert.equal(crossFrag.status, 403);

    const badOriginEvents = await fetch(`${origin}/api/events?session=${sessionId}&file=README.md`, {
      headers: { Origin: "https://evil.example" },
    });
    assert.equal(badOriginEvents.status, 403);

    // POST /api/trust requires valid CSRF token and same-origin headers
    const noCsrf = await fetch(`${origin}/api/trust`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: sessionId, trusted: true }),
    });
    assert.equal(noCsrf.status, 403);

    const wrongCsrf = await fetch(`${origin}/api/trust`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Preview-Csrf": "0".repeat(instance.csrfToken.length),
      },
      body: JSON.stringify({ session: sessionId, trusted: true }),
    });
    assert.equal(wrongCsrf.status, 403);

    const crossSiteTrust = await fetch(`${origin}/api/trust`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Preview-Csrf": instance.csrfToken,
        "Sec-Fetch-Site": "cross-site",
      },
      body: JSON.stringify({ session: sessionId, trusted: true }),
    });
    assert.equal(crossSiteTrust.status, 403);

    // Oversized /api/open body (> 64 KB) must return 413
    const hugeResp = await fetch(`${origin}/api/open`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Preview-Token": instance.token,
      },
      body: JSON.stringify({ file: "a".repeat(70_000) }),
    });
    assert.equal(hugeResp.status, 413);
    assert.deepEqual(await hugeResp.json(), { error: "Payload too large" });

    // /kate-md-preview rejects script-breakout / protocol-relative targets
    const injectTarget = await fetch(
      `${origin}/kate-md-preview?target=${encodeURIComponent(`/s/${sessionId}/</script><script>alert(1)</script>`)}`
    );
    assert.equal(injectTarget.status, 400);

    const protoRelTarget = await fetch(
      `${origin}/kate-md-preview?target=${encodeURIComponent("//evil.example/a.md")}`
    );
    assert.equal(protoRelTarget.status, 400);
  } finally {
    await new Promise((resolve) => instance.server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("security: local HTTP applies only to loopback image URLs and picture sources", () => {
  const markdown = [
    "![Loopback](http://127.0.0.1:9000/a.png)",
    "![LAN](http://192.168.0.25:9000/b.png)",
    '<img src="http://localhost.example.test/c.png" alt="Public">',
    '<picture><source srcset="http://localhost:9000/d,wide.png 1x, http://public.example.test/e.png 2x"><img src="fallback.png" referrerpolicy="unsafe-url"></picture>',
    '<picture><source srcset="data:image/png;base64,AAAA 320w"><img src="fallback.png"></picture>',
  ].join("\n\n");
  const https = renderMarkdown(markdown, { allowRemoteImages: true });
  assert.doesNotMatch(https.html, /(?:src|srcset)="http:/);
  assert.equal(https.blockedRemoteImages, 5);

  const localHttp = renderMarkdown(markdown, { securityLevel: PREVIEW_SECURITY.LOCAL_HTTP });
  assert.match(localHttp.html, /src="http:\/\/127\.0\.0\.1:9000\/a\.png"/);
  assert.match(localHttp.html, /srcset="http:\/\/localhost:9000\/d,wide\.png 1x"/);
  assert.match(localHttp.html, /srcset="data:image\/png;base64,AAAA 320w"/);
  assert.match(localHttp.html, /src="fallback\.png" referrerpolicy="no-referrer"/);
  assert.doesNotMatch(localHttp.html, /192\.168\.0\.25|localhost\.example\.test|public\.example\.test/);
  assert.equal(localHttp.blockedRemoteImages, 3);
});

test("security: preview presets persist by workspace, update open tabs, and honor offline mode", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kate-md-sec-trust-"));
  const trustFile = path.join(tmpDir, "config", "trusted.json");
  const recordsDir = `${trustFile}.d`;
  const repoDir = path.join(tmpDir, "repo");
  const subDir = path.join(repoDir, "docs");
  fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });
  fs.mkdirSync(subDir, { recursive: true });
  const mdFile = path.join(subDir, "guide.md");
  fs.writeFileSync(
    mdFile,
    [
      "# Trust Flow",
      "",
      "![npm badge](https://img.shields.io/npm/v/kate-md-preview)",
      "![plain http](http://insecure.example/logo.png)",
      "![local server](http://localhost:43210/logo.png)",
      "![local pic](local.png)",
      '<script>window.__pwned = true;</script>',
    ].join("\n")
  );

  const trustStore = createTrustStore({ filePath: trustFile, persist: true });
  const instance = await startServer({
    port: 0,
    writeState: false,
    idleTimeoutMs: 0,
    trustStore,
  });

  try {
    const url = instance.openFile(mdFile);
    const parsed = new URL(url);
    const origin = parsed.origin;
    const sessionId = parsed.pathname.split("/")[2];

    // 1. Default untrusted state
    const resp1 = await fetch(url);
    assert.equal(resp1.status, 200);
    const csp1 = resp1.headers.get("content-security-policy") || "";
    assert.match(csp1, /script-src 'self'/);
    assert.match(csp1, /img-src 'self' data:/);
    assert.match(csp1, /frame-ancestors 'none'/);
    assert.equal(resp1.headers.get("referrer-policy"), "no-referrer");
    assert.equal(resp1.headers.get("cross-origin-resource-policy"), "same-origin");
    assert.equal(resp1.headers.get("x-frame-options"), "DENY");

    const html1 = await resp1.text();
    assert.match(html1, /data-trusted="false"/);
    assert.match(html1, /data-security-level="default"/);
    assert.match(html1, /data-remote-images="2"/);
    assert.match(html1, /data-blocked-remote-images="3"/);
    assert.match(html1, /id="trust-btn"/);
    assert.match(html1, /data-remote-blocked="true"/);
    assert.doesNotMatch(html1, /https:\/\/img\.shields\.io/);
    assert.doesNotMatch(html1, /http:\/\/insecure\.example/);
    assert.doesNotMatch(html1, /http:\/\/localhost/);
    assert.doesNotMatch(html1, /__pwned/);
    assert.doesNotMatch(html1, /<script(?![^>]*\bsrc=)/i, "page must have zero inline scripts");
    assert.match(html1, /<img src="local\.png" alt="local pic"/);

    // The legacy trust request used by older callers selects HTTPS only.
    const trustResp = await fetch(`${origin}/api/trust`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Preview-Csrf": instance.csrfToken,
      },
      body: JSON.stringify({ session: sessionId, trusted: true }),
    });
    assert.equal(trustResp.status, 200);
    assert.deepEqual(await trustResp.json(), { ok: true, trusted: true });

    // Trust persists to disk (0600 on POSIX) and survives reload
    const [recordName, ...others] = fs.readdirSync(recordsDir);
    assert.match(recordName, /^id-[0-9a-f]{64}\.json$/);
    assert.deepEqual(others, []);
    const recordPath = path.join(recordsDir, recordName);
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(recordPath).mode & 0o777, 0o600);
    }
    const reloadedStore = createTrustStore({ filePath: trustFile, persist: true });
    const legacyRecord = JSON.parse(fs.readFileSync(recordPath, "utf8"));
    delete legacyRecord.level;
    const legacyName = `${crypto.createHash("sha256").update(legacyRecord.path).digest("hex")}.json`;
    fs.renameSync(recordPath, path.join(recordsDir, legacyName));
    fs.writeFileSync(path.join(recordsDir, legacyName), JSON.stringify(legacyRecord));
    assert.equal(reloadedStore.getSecurityLevel(repoDir), PREVIEW_SECURITY.HTTPS);

    // Reloading preview allows HTTPS images with no-referrer, while still blocking HTTP & scripts
    const resp2 = await fetch(url);
    assert.equal(resp2.status, 200);
    const csp2 = resp2.headers.get("content-security-policy") || "";
    assert.match(csp2, /img-src 'self' https: data:/);
    assert.match(csp2, /script-src 'self'/);
    const html2 = await resp2.text();
    assert.match(html2, /data-trusted="true"/);
    assert.match(html2, /data-security-level="https"/);
    assert.match(
      html2,
      /<img src="https:\/\/img\.shields\.io\/npm\/v\/kate-md-preview"[^>]*referrerpolicy="no-referrer"/
    );
    assert.doesNotMatch(html2, /http:\/\/insecure\.example/);
    assert.doesNotMatch(html2, /http:\/\/localhost/);
    assert.doesNotMatch(html2, /__pwned/);

    const changeLevel = (level, session = sessionId) => fetch(`${origin}/api/trust`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Preview-Csrf": instance.csrfToken,
      },
      body: JSON.stringify({ session, level }),
    });
    const invalidLevel = await changeLevel("all-http");
    assert.equal(invalidLevel.status, 400);
    await invalidLevel.text();
    assert.equal(reloadedStore.getSecurityLevel(repoDir), PREVIEW_SECURITY.HTTPS);

    const localHttp = await changeLevel(PREVIEW_SECURITY.LOCAL_HTTP);
    assert.equal(localHttp.status, 200);
    assert.deepEqual(await localHttp.json(), { ok: true, level: "local-http" });
    assert.equal(reloadedStore.getSecurityLevel(repoDir), PREVIEW_SECURITY.LOCAL_HTTP);
    const localPage = await fetch(url);
    const localPolicy = localPage.headers.get("content-security-policy");
    assert.match(localPolicy, /img-src 'self' https: data: http:\/\/localhost:\* http:\/\/127\.0\.0\.1:\*;/);
    assert.match(localPolicy, /script-src 'self';/);
    const localHtml = await localPage.text();
    assert.match(localHtml, /data-security-level="local-http" aria-pressed="true"/);
    assert.ok(localHtml.includes(`<code>${fs.realpathSync(repoDir)}</code>`));
    assert.match(localHtml, /<img src="http:\/\/localhost:43210\/logo\.png"[^>]*referrerpolicy="no-referrer"/);
    assert.doesNotMatch(localHtml, /http:\/\/insecure\.example|__pwned/);

    // 3. Offline mode via /api/open allocates an isolated offline session without clobbering the normal session
    const offlineOpen = await fetch(`${origin}/api/open`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Preview-Token": instance.token,
      },
      body: JSON.stringify({ file: mdFile, offline: true }),
    });
    assert.equal(offlineOpen.status, 200);
    const offlineJson = await offlineOpen.json();
    assert.equal(offlineJson.trusted, false);
    assert.notEqual(offlineJson.url, url, "offline session must be isolated from normal session");
    const offlineSessionId = new URL(offlineJson.url).pathname.split("/")[2];

    // Reopening normally does NOT mutate the isolated offline session
    await fetch(`${origin}/api/open`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Preview-Token": instance.token,
      },
      body: JSON.stringify({ file: mdFile }),
    });

    const offlinePage = await fetch(offlineJson.url);
    assert.match(offlinePage.headers.get("content-security-policy") || "", /img-src 'self' data:/);
    assert.doesNotMatch(await offlinePage.text(), /http:\/\/localhost|https:\/\/img\.shields\.io/);
    const offlineTrustTry = await changeLevel(PREVIEW_SECURITY.LOCAL_HTTP, offlineSessionId);
    assert.equal(offlineTrustTry.status, 409);

    // Meanwhile the normal session stays trusted until explicitly revoked
    const stillTrustedPage = await fetch(url);
    assert.match(stillTrustedPage.headers.get("content-security-policy") || "", /img-src 'self' https: data: http:\/\/localhost/);
    await stillTrustedPage.text();

    const revokeResp = await fetch(`${origin}/api/trust`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Preview-Csrf": instance.csrfToken,
      },
      body: JSON.stringify({ session: sessionId, trusted: false }),
    });
    assert.equal(revokeResp.status, 200);
    assert.deepEqual(await revokeResp.json(), { ok: true, trusted: false });

    const resp3 = await fetch(url);
    assert.match(resp3.headers.get("content-security-policy") || "", /img-src 'self' data:/);
    assert.doesNotMatch(await resp3.text(), /https:\/\/img\.shields\.io/);

    // 4. instance.trustFile() on a nested file trusts the enclosing Git repo root and tightens existing permissions atomically
    assert.equal(instance.trustFile(mdFile, true), true);
    if (process.platform !== "win32") {
      fs.chmodSync(recordPath, 0o644);
    }
    assert.equal(instance.trustFile(mdFile, true), true);
    assert.equal(trustStore.isTrusted(repoDir), true);
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(recordPath).mode & 0o777, 0o600);
    }
    assert.deepEqual(new Set(fs.readdirSync(recordsDir)), new Set([recordName, legacyName]));

    // A change from another store reaches the open preview even when both levels allow HTTPS.
    const fragmentQuery = `session=${sessionId}&file=docs/guide.md`;
    const events = await fetch(`${origin}/api/events?${fragmentQuery}&level=https`, {
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(events.status, 200);
    const reader = events.body.getReader();
    try {
      reloadedStore.setSecurityLevel(repoDir, PREVIEW_SECURITY.LOCAL_HTTP);
      const fragment = await fetch(`${origin}/api/fragment?${fragmentQuery}`);
      const data = await fragment.json();
      assert.equal(data.securityLevel, PREVIEW_SECURITY.LOCAL_HTTP);
      assert.match(data.html, /http:\/\/localhost:43210\/logo\.png/);
      let received = "";
      const decoder = new TextDecoder();
      while (!received.includes("event: update\n")) {
        const { value, done } = await reader.read();
        assert.equal(done, false);
        received += decoder.decode(value, { stream: true });
      }
      const reset = await changeLevel(PREVIEW_SECURITY.DEFAULT);
      assert.deepEqual(await reset.json(), { ok: true, level: "default" });
      const blocked = await (await fetch(`${origin}/api/fragment?${fragmentQuery}`)).json();
      assert.equal(blocked.securityLevel, PREVIEW_SECURITY.DEFAULT);
      assert.doesNotMatch(blocked.html, /http:\/\/localhost|https:\/\/img\.shields\.io/);
    } finally {
      await reader.cancel();
    }
  } finally {
    await new Promise((resolve) => instance.server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("trust store observes revocations and preserves independent writes across processes", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kate-md-trust-writers-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const filePath = path.join(tmpDir, "trusted.json");
  const revoked = fs.mkdtempSync(path.join(tmpDir, "revoked-"));
  const kept = fs.mkdtempSync(path.join(tmpDir, "kept-"));
  const added = fs.mkdtempSync(path.join(tmpDir, "added-"));
  fs.writeFileSync(filePath, JSON.stringify({ version: 1, trustedPaths: [revoked] }));

  const first = createTrustStore({ filePath });
  assert.equal(first.isTrusted(revoked), false, "path-only legacy grants require approval");
  first.setTrusted(revoked, true);
  const second = createTrustStore({ filePath });
  assert.equal(second.isTrusted(revoked), true);
  first.setTrusted(revoked, false);
  assert.equal(second.isTrusted(revoked), false);
  second.setTrusted(kept, true);
  assert.equal(first.isTrusted(revoked), false);
  assert.equal(first.isTrusted(kept), true);

  const storeModule = new URL("../src/trust.mjs", import.meta.url);
  const worker = `
    import { createTrustStore } from ${JSON.stringify(storeModule.href)};
    const [filePath, target, trusted] = process.argv.slice(1);
    const store = createTrustStore({ filePath });
    for (let i = 0; i < 30; i++) store.setTrusted(target, trusted === "true");
  `;
  await Promise.all([
    execFileAsync(process.execPath, ["--input-type=module", "-e", worker, filePath, kept, "false"]),
    execFileAsync(process.execPath, ["--input-type=module", "-e", worker, filePath, added, "true"]),
  ]);
  assert.deepEqual(first.list(), [fs.realpathSync(added)]);
});

test("authorization follows aliases of the same object and revocation suppresses old path records", (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kate-md-trust-alias-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const filePath = path.join(tmpDir, "trusted.json");
  const original = path.join(tmpDir, "README.md");
  const alias = path.join(tmpDir, "alias.md");
  fs.writeFileSync(original, "# Docs");
  fs.linkSync(original, alias);
  const writer = createTrustStore({ filePath });
  const reader = createTrustStore({ filePath });
  writer.setSecurityLevel(original, PREVIEW_SECURITY.HTTPS);
  assert.equal(reader.getSecurityLevel(alias), PREVIEW_SECURITY.HTTPS);
  writer.setSecurityLevel(alias, PREVIEW_SECURITY.LOCAL_HTTP);
  assert.equal(reader.getSecurityLevel(original), PREVIEW_SECURITY.LOCAL_HTTP);
  const recordsDir = `${filePath}.d`;
  const [name] = fs.readdirSync(recordsDir);
  assert.equal(fs.readdirSync(recordsDir).length, 1);
  const record = JSON.parse(fs.readFileSync(path.join(recordsDir, name), "utf8"));
  const legacyName = `${crypto.createHash("sha256").update(record.path).digest("hex")}.json`;
  fs.renameSync(path.join(recordsDir, name), path.join(recordsDir, legacyName));
  assert.equal(reader.getSecurityLevel(original), PREVIEW_SECURITY.LOCAL_HTTP);
  writer.setSecurityLevel(original, PREVIEW_SECURITY.DEFAULT);
  assert.equal(reader.getSecurityLevel(alias), PREVIEW_SECURITY.DEFAULT);
  assert.deepEqual(reader.list(), []);
});

test("restricted folders match alternate path casing on a case-insensitive volume", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kate-md-case-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const downloads = path.join(tmpDir, "Downloads");
  const alias = path.join(tmpDir, "DOWNLOADS");
  fs.mkdirSync(downloads);
  if (!fs.existsSync(alias)) {
    t.skip("temporary volume is case-sensitive");
    return;
  }

  fs.writeFileSync(path.join(downloads, "README.md"), "# Docs");
  fs.writeFileSync(path.join(downloads, "other.md"), "# Other");
  const instance = await startServer({ writeState: false, idleTimeoutMs: 0, restrictedDirs: [downloads] });
  t.after(() => new Promise((resolve) => instance.server.close(resolve)));
  const url = instance.openFile(path.join(alias, "README.md"));
  const page = await fetch(url);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /class="trust-scope">File /);
  const other = await fetch(new URL("other.md", url));
  assert.equal(other.status, 403);
  await other.text();
});

test("Linux desktop and download locations follow XDG user directories", (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kate-md-xdg-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const config = path.join(tmpDir, "config");
  const home = path.join(tmpDir, "home");
  const desktop = path.join(tmpDir, "桌面");
  const downloads = path.join(home, "下载");
  fs.mkdirSync(config);
  fs.mkdirSync(desktop);
  fs.mkdirSync(downloads, { recursive: true });
  fs.writeFileSync(path.join(config, "user-dirs.dirs"), [
    'XDG_DOWNLOAD_DIR="$HOME/下载"',
    `XDG_DESKTOP_DIR="${desktop.replaceAll("\\", "\\\\")}"`,
    'XDG_DOCUMENTS_DIR="$HOME/Documents"',
  ].join("\n"));
  const restricted = getDefaultRestrictedDirs({ platform: "linux", env: { XDG_CONFIG_HOME: config }, homeDir: home });
  assert.ok(restricted.has(fs.realpathSync(downloads)));
  assert.ok(restricted.has(fs.realpathSync(desktop)));
  assert.equal(restricted.has(path.join(home, "Documents")), false);
});

test("preview sessions and trust records stay bound to the original filesystem objects", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kate-md-identity-"));
  const root = path.join(tmpDir, "repo");
  const movedRoot = path.join(tmpDir, "moved");
  const replacement = path.join(tmpDir, "replacement");
  const filePath = path.join(tmpDir, "config", "trusted.json");
  const md = "# Workspace\n\n![image](https://example.test/image.png)\n";
  for (const dir of [root, replacement]) {
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "README.md"), md);
    fs.writeFileSync(path.join(dir, "image.png"), "image");
  }
  const mdFile = path.join(root, "README.md");
  const store = createTrustStore({ filePath });
  const instance = await startServer({ writeState: false, idleTimeoutMs: 0, trustStore: store });
  t.after(async () => {
    await new Promise((resolve) => instance.server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  instance.trustFile(mdFile);
  const oldUrl = new URL(instance.openFile(mdFile));
  const oldId = oldUrl.pathname.split("/")[2];
  const initial = await fetch(oldUrl);
  assert.match(initial.headers.get("content-security-policy"), /img-src 'self' https: data:/);
  await initial.text();

  // Replacing an ordinary document inside the same workspace preserves the scope.
  const edit = path.join(root, "edit.md");
  fs.writeFileSync(edit, md);
  fs.renameSync(edit, mdFile);
  assert.equal(instance.openFile(mdFile), oldUrl.href);

  fs.renameSync(root, movedRoot);
  fs.symlinkSync(replacement, root, "junction");
  const reloaded = createTrustStore({ filePath });
  assert.equal(reloaded.isTrusted(root), false);
  assert.equal(reloaded.isTrusted(replacement), false);
  assert.equal((await fetch(oldUrl)).status, 403);

  fs.rmSync(root);
  fs.renameSync(replacement, root);
  assert.equal(store.isTrusted(root), false);
  for (const url of [
    oldUrl,
    new URL("image.png", oldUrl),
    new URL(`/api/fragment?session=${oldId}&file=README.md`, oldUrl),
  ]) {
    const response = await fetch(url);
    assert.equal(response.status, 403);
    await response.text();
  }
  const expiredEvents = await fetch(new URL(`/api/events?session=${oldId}&file=README.md`, oldUrl));
  assert.equal(expiredEvents.status, 200);
  assert.equal(await expiredEvents.text(), "event: session-expired\ndata: {}\n\n");
  const staleGrant = await fetch(new URL("/api/trust", oldUrl), {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Preview-Csrf": instance.csrfToken },
    body: JSON.stringify({ session: oldId, trusted: true }),
  });
  assert.equal(staleGrant.ok, false);
  await staleGrant.text();

  const newUrl = instance.openFile(mdFile);
  assert.notEqual(newUrl, oldUrl.href);
  const page = await fetch(newUrl);
  assert.match(page.headers.get("content-security-policy"), /img-src 'self' data:/);
  await page.text();
  assert.equal(instance.trustFile(mdFile), true);
  assert.equal(store.isTrusted(root), true);
});

test("security: shared drop folders lock to single-file scope/trust and rogue ~/.git is never climbed", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "kate-md-sec-scope-"));
  const fakeHome = path.join(tmpRoot, "home");
  const fakeDownloads = path.join(fakeHome, "Downloads");
  const projectDir = path.join(fakeHome, "project");
  fs.mkdirSync(path.join(fakeHome, ".git"), { recursive: true });
  fs.mkdirSync(fakeDownloads, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });

  const homeSecret = path.join(fakeHome, "home-secret.md");
  const projectNote = path.join(projectDir, "note.md");
  const dlUntrusted = path.join(fakeDownloads, "untrusted.md");
  const dlOther = path.join(fakeDownloads, "other.md");
  const dlBankPdf = path.join(fakeDownloads, "bank.pdf");

  fs.writeFileSync(homeSecret, "# Home Secret\n");
  fs.writeFileSync(projectNote, "# Project Note\n\n![badge](https://img.shields.io/badge/a-b-green)\n");
  fs.writeFileSync(dlUntrusted, "# Downloaded A\n\n![badge](https://img.shields.io/badge/a-b-green)\n");
  fs.writeFileSync(dlOther, "# Downloaded B\n\n![badge](https://img.shields.io/badge/c-d-blue)\n");
  fs.writeFileSync(dlBankPdf, "%PDF-1.4\n");

  const trustStore = createTrustStore({ persist: false });
  const instance = await startServer({
    port: 0,
    writeState: false,
    idleTimeoutMs: 0,
    trustStore,
    restrictedDirs: [fakeHome, fakeDownloads],
  });

  try {
    // 1. Rogue ~/.git must NOT make fakeHome the session root
    const projUrl = instance.openFile(projectNote);
    const projParsed = new URL(projUrl);
    const projBase = `${projParsed.origin}${path.posix.dirname(projParsed.pathname)}`;
    const escapeHome = await fetch(`${projBase}/..%2Fhome-secret.md`);
    assert.equal(escapeHome.status, 403);
    assert.equal(instance.trustFile(projectNote, true), true);
    assert.equal(trustStore.isTrusted(projectDir), true);
    assert.equal(trustStore.isTrusted(fakeHome), false);

    // 2. Loose file in ~/Downloads is locked to single-file session & per-file trust
    const dlUrl = instance.openFile(dlUntrusted);
    const dlParsed = new URL(dlUrl);
    const dlOrigin = dlParsed.origin;
    const dlBase = `${dlOrigin}${path.posix.dirname(dlParsed.pathname)}`;
    const dlSessionId = dlParsed.pathname.split("/")[2];

    assert.equal((await fetch(dlUrl)).status, 200);
    assert.equal((await fetch(`${dlBase}/bank.pdf`)).status, 403);
    assert.equal((await fetch(`${dlBase}/other.md`)).status, 403);

    // Trusting untrusted.md must NOT trust Downloads/ or other.md
    const trustOne = await fetch(`${dlOrigin}/api/trust`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Preview-Csrf": instance.csrfToken,
      },
      body: JSON.stringify({ session: dlSessionId, trusted: true }),
    });
    assert.equal(trustOne.status, 200);
    assert.equal(trustStore.isTrusted(dlUntrusted), true);
    assert.equal(trustStore.isTrusted(fakeDownloads), false);
    assert.equal(trustStore.isTrusted(dlOther), false);

    const otherUrl = instance.openFile(dlOther);
    const otherResp = await fetch(otherUrl);
    assert.match(otherResp.headers.get("content-security-policy") || "", /img-src 'self' data:/);
    assert.match(await otherResp.text(), /data-trusted="false"/);

    const events = await fetch(`${dlOrigin}/api/events?session=${dlSessionId}&file=untrusted.md`, {
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(events.status, 200);
    const temporaryFile = path.join(fakeDownloads, "save.md");
    fs.writeFileSync(temporaryFile, "# Replacement\n\n![image](https://example.test/image.png)\n");
    fs.renameSync(temporaryFile, dlUntrusted);
    assert.match(await events.text(), /event: session-expired/);
    assert.equal(trustStore.isTrusted(dlUntrusted), false);
    const expired = await fetch(dlUrl);
    assert.equal(expired.status, 403);
    assert.match(await expired.text(), /Reopen the Markdown file/);
    const replacementUrl = instance.openFile(dlUntrusted);
    assert.notEqual(replacementUrl, dlUrl);
    const replacementPage = await fetch(replacementUrl);
    assert.match(replacementPage.headers.get("content-security-policy"), /img-src 'self' data:/);
    await replacementPage.text();
  } finally {
    await new Promise((resolve) => instance.server.close(resolve));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("security: preview menu saves presets and the page reports expired sessions", async () => {
  const previewSrc = fs.readFileSync(path.resolve(__dirname, "../src/assets/preview.js"), "utf8");

  function runPreview({
    securityLevel = "default", remoteImages = 0, blockedImages = 0, offlineForced = false, live = false,
  } = {}) {
    function makeEl() {
      const attrs = new Map();
      const listeners = new Map();
      return {
        hidden: true,
        disabled: false,
        dataset: {},
        textContent: "",
        title: "",
        style: { setProperty() {} },
        classList: { toggle() {}, add() {}, remove() {} },
        setAttribute(k, v) { attrs.set(k, String(v)); },
        removeAttribute(k) { attrs.delete(k); },
        getAttribute(k) { return attrs.get(k) ?? null; },
        addEventListener(type, listener) { listeners.set(type, listener); },
        click() { return listeners.get("click")?.(); },
        focus() { this.focused = true; },
        querySelector() { return null; },
        querySelectorAll() { return []; },
        contains() { return false; },
      };
    }

    const trustBtn = makeEl();
    const trustMenu = makeEl();
    const statusDot = makeEl();
    const expiredNotice = makeEl();
    const options = Object.values(PREVIEW_SECURITY).map((level) => {
      const option = makeEl();
      option.dataset.securityLevel = level;
      return option;
    });
    trustMenu.querySelectorAll = () => options;

    const topbar = makeEl();
    topbar.querySelector = (sel) => ({
      "#trust-btn": trustBtn, "#trust-menu": trustMenu, "#status-dot": statusDot,
    }[sel] ?? null);

    const article = makeEl();
    const pageLayout = makeEl();
    pageLayout.querySelector = (sel) => (sel === "main.container > #markdown-body" ? article : null);

    const cssEl = { media: "" };
    const docEl = makeEl();
    const body = {
      dataset: {
        fragmentUrl: live ? "/api/fragment" : "",
        eventsUrl: live ? "/api/events" : "",
        sessionId: "abc123",
        securityLevel,
        remoteImages: String(remoteImages),
        blockedRemoteImages: String(blockedImages),
        offlineForced: offlineForced ? "true" : "false",
      },
    };

    const document = {
      documentElement: docEl,
      body,
      querySelector(sel) {
        if (sel === "header.topbar") return topbar;
        if (sel === 'meta[name="kmp-csrf"]') return { getAttribute: () => "csrf" };
        return null;
      },
      getElementById(id) {
        if (id === "page-layout") return pageLayout;
        if (id === "kmp-session-expired") return expiredNotice;
        if (id.startsWith("gh-css") || id.startsWith("hljs-css")) return cssEl;
        return null;
      },
      addEventListener() {},
    };

    const requests = [];
    const events = new Map();
    let streamClosed = false;
    const window = {
      innerWidth: 1400,
      innerHeight: 900,
      scrollY: 0,
      addEventListener() {},
      scrollTo() {},
      location: { reloaded: false, reload() { this.reloaded = true; } },
    };

    runInNewContext(previewSrc, {
      document,
      window,
      clearTimeout,
      setTimeout,
      EventSource: class {
        addEventListener(type, listener) { events.set(type, listener); }
        close() { streamClosed = true; }
      },
      async fetch(url, init) {
        requests.push({ url, init });
        return { ok: true };
      },
      localStorage: { getItem: () => null, setItem() {} },
      requestAnimationFrame: (fn) => fn(),
      history: { replaceState() {} },
    });

    return { trustBtn, trustMenu, options, requests, window, events, statusDot, expiredNotice, isStreamClosed: () => streamClosed };
  }

  assert.equal(runPreview().trustBtn.hidden, true);
  assert.equal(runPreview({ securityLevel: "https" }).trustBtn.hidden, true);
  assert.equal(runPreview({ offlineForced: true }).trustBtn.hidden, true);

  const blocked = runPreview({ blockedImages: 1 });
  assert.equal(blocked.trustBtn.hidden, false);
  assert.equal(blocked.trustBtn.dataset.state, "blocked");
  blocked.trustBtn.click();
  assert.equal(blocked.trustMenu.hidden, false);
  assert.equal(blocked.trustBtn.getAttribute("aria-expanded"), "true");
  assert.equal(blocked.options[0].focused, true);
  await blocked.options[2].click();
  assert.equal(blocked.requests.length, 1);
  assert.equal(blocked.requests[0].url, "/api/trust");
  assert.equal(blocked.requests[0].init.headers["X-Preview-Csrf"], "csrf");
  assert.deepEqual(JSON.parse(blocked.requests[0].init.body), { session: "abc123", level: "local-http" });
  assert.equal(blocked.window.location.reloaded, true);

  const trusted = runPreview({ securityLevel: "https", remoteImages: 2 });
  assert.equal(trusted.trustBtn.hidden, false);
  assert.equal(trusted.trustBtn.dataset.state, "trusted");

  const offline = runPreview({ blockedImages: 1, offlineForced: true });
  assert.equal(offline.trustBtn.hidden, false);
  assert.equal(offline.trustBtn.disabled, true);
  assert.equal(offline.trustBtn.dataset.state, "offline");
  offline.trustBtn.click();
  assert.equal(offline.trustMenu.hidden, true);

  const expired = runPreview({ blockedImages: 1, live: true });
  expired.trustBtn.click();
  expired.events.get("session-expired")();
  expired.events.get("error")();
  assert.equal(expired.statusDot.title, "Preview expired");
  assert.equal(expired.expiredNotice.hidden, false);
  assert.equal(expired.isStreamClosed(), true);
  assert.equal(expired.trustMenu.hidden, true);
  assert.equal(expired.trustBtn.disabled, true);
});

test("standalone installers (install.sh & install.ps1) run install-menu by default and only hint Kate on Linux", () => {
  const packageRoot = path.resolve(__dirname, "..");
  const shPath = path.join(packageRoot, "install.sh");
  const ps1Path = path.join(packageRoot, "install.ps1");
  const pkg = JSON.parse(fs.readFileSync(path.join(packageRoot, "package.json"), "utf8"));

  // Validate install.ps1 is pure ASCII (PowerShell 5.1 UTF-8 safety) and follows core behaviors
  const ps1Text = fs.readFileSync(ps1Path, "utf8");
  assert.doesNotMatch(ps1Text, /[^\x00-\x7f]/, "install.ps1 must remain pure ASCII for Windows PowerShell 5.1");
  assert.match(ps1Text, /Get-FileHash\s+-LiteralPath\s+\$archivePath\s+-Algorithm\s+SHA256/);
  assert.match(ps1Text, /"install-menu"/);
  assert.match(ps1Text, /KATE_MD_PREVIEW_NO_MENU/);
  assert.doesNotMatch(ps1Text, /install-kate/, "Windows installer must not run or prompt Kate integration");

  if (process.platform === "win32") return;

  // POSIX sh syntax check
  execFileSync("sh", ["-n", shPath]);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "kate-md-test-installer-"));
  const fakeHome = path.join(tmpRoot, "home");
  const xdgConfig = path.join(tmpRoot, "config");
  const xdgData = path.join(tmpRoot, "data");
  const installDir = path.join(tmpRoot, "opt");
  const binDir = path.join(tmpRoot, "bin");
  const toolBinDir = path.join(tmpRoot, "tools");

  try {
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(xdgConfig, { recursive: true });
    fs.mkdirSync(xdgData, { recursive: true });
    fs.mkdirSync(toolBinDir, { recursive: true });

    // Expose only required POSIX utilities so host /usr/bin/kate does not leak into detection tests
    for (const cmd of [
      "sh", "uname", "sed", "awk", "dirname", "basename", "chmod", "mv", "rm", "mkdir",
      "cat", "cp", "ln", "env", "grep", "mktemp", "rmdir", "ps", "osacompile", "plutil", "codesign",
    ]) {
      for (const dir of ["/usr/bin", "/bin"]) {
        const candidate = path.join(dir, cmd);
        if (fs.existsSync(candidate)) {
          fs.symlinkSync(candidate, path.join(toolBinDir, cmd));
          break;
        }
      }
    }
    fs.symlinkSync(process.execPath, path.join(toolBinDir, "node"));

    // Offline mock npm that installs the local repo cleanly into --prefix <app_dir>
    const mockNpm = path.join(toolBinDir, "npm");
    fs.writeFileSync(
      mockNpm,
      [
        "#!/bin/sh",
        "set -eu",
        'prefix=""',
        'while [ $# -gt 0 ]; do',
        '  if [ "$1" = "--prefix" ]; then prefix="$2"; shift 2; else shift; fi',
        "done",
        'target="$prefix/node_modules/kate-md-preview"',
        'rm -rf "$target"',
        'mkdir -p "$target"',
        `cp -R ${JSON.stringify(path.join(packageRoot, "bin"))} ${JSON.stringify(path.join(packageRoot, "src"))} ${JSON.stringify(path.join(packageRoot, "package.json"))} "$target/"`,
        `ln -s ${JSON.stringify(path.join(packageRoot, "node_modules"))} "$target/node_modules"`,
        'if [ "${KMP_TEST_BROKEN_CLI:-}" = "1" ]; then printf "process.exit(1);\\n" >"$target/bin/cli.mjs"; fi',
        "",
      ].join("\n"),
      { mode: 0o755 }
    );

    const baseEnv = {
      HOME: fakeHome,
      XDG_CONFIG_HOME: xdgConfig,
      XDG_DATA_HOME: xdgData,
      KATE_MD_PREVIEW_INSTALL_DIR: installDir,
      KATE_MD_PREVIEW_BIN_DIR: binDir,
      NPM: mockNpm,
      NO_COLOR: "1",
      PATH: toolBinDir,
    };

    fs.mkdirSync(binDir);
    const launcher = path.join(binDir, "md-preview");
    fs.writeFileSync(launcher, "#!/bin/sh\ntrue\n", { mode: 0o755 });
    const conflict = spawnSync("sh", [shPath, "--no-menu"], { env: baseEnv, encoding: "utf8" });
    assert.equal(conflict.status, 1);
    assert.match(conflict.stderr, /Refusing to replace an existing command/);
    assert.equal(fs.readFileSync(launcher, "utf8"), "#!/bin/sh\ntrue\n");
    fs.unlinkSync(launcher);

    const lockPrefix = path.join(binDir, ".kate-md-preview-install.lock");
    const liveLock = `${lockPrefix}.${process.pid}`;
    fs.mkdirSync(liveLock);
    const locked = spawnSync("sh", [shPath, "--no-menu"], { env: baseEnv, encoding: "utf8" });
    assert.equal(locked.status, 1);
    assert.match(locked.stderr, /Installer lock already exists/);
    fs.rmdirSync(liveLock);
    const exited = spawnSync(process.execPath, ["-e", ""]);
    assert.equal(exited.status, 0);
    const staleLock = `${lockPrefix}.${exited.pid}`;
    fs.mkdirSync(staleLock);

    // 1. Default run without Kate installed: installs CLI + runs install-menu, no Kate hint, no Kate tools
    const out1 = execFileSync("sh", [shPath], { env: baseEnv, encoding: "utf8" });
    assert.equal(fs.existsSync(staleLock), false);
    assert.ok(fs.existsSync(path.join(binDir, "md-preview")));
    assert.ok(fs.existsSync(path.join(binDir, "kate-md-preview")));
    assert.equal(
      execFileSync(path.join(binDir, "md-preview"), ["--version"], { env: baseEnv, encoding: "utf8" }).trim(),
      pkg.version
    );
    assert.doesNotMatch(out1, /install-kate/);
    assert.equal(fs.existsSync(path.join(xdgConfig, "kate", "externaltools")), false);

    const originalLauncher = fs.readFileSync(launcher, "utf8");
    const failedUpdate = spawnSync("sh", [shPath, "--no-menu"], {
      env: { ...baseEnv, KMP_TEST_BROKEN_CLI: "1" }, encoding: "utf8",
    });
    assert.equal(failedUpdate.status, 1);
    assert.equal(fs.readFileSync(launcher, "utf8"), originalLauncher);
    assert.equal(execFileSync(launcher, ["--version"], { env: baseEnv, encoding: "utf8" }).trim(), pkg.version);
    if (process.platform === "linux") {
      assert.ok(fs.existsSync(path.join(xdgData, "applications", "kate-md-preview-open.desktop")));
      assert.ok(fs.existsSync(path.join(xdgData, "kio", "servicemenus", "kate-md-preview.desktop")));
    }

    // 2. Re-run with Kate present on Linux: prints optional hint, still never auto-installs Kate tools
    const fakeKate = path.join(toolBinDir, "kate");
    fs.writeFileSync(fakeKate, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const out2 = execFileSync("sh", [shPath], { env: baseEnv, encoding: "utf8" });
    if (process.platform === "linux") {
      assert.match(out2, /KDE Kate detected/);
      assert.match(out2, /kate-md-preview install-kate/);
    } else {
      assert.doesNotMatch(out2, /install-kate/);
    }
    assert.equal(fs.existsSync(path.join(xdgConfig, "kate", "externaltools")), false);

    // 3. --no-menu skips OS right-click menu registration
    const xdgDataNoMenu = path.join(tmpRoot, "data-nomenu");
    fs.mkdirSync(xdgDataNoMenu, { recursive: true });
    execFileSync("sh", [shPath, "--no-menu"], {
      env: { ...baseEnv, XDG_DATA_HOME: xdgDataNoMenu },
      encoding: "utf8",
    });
    assert.equal(fs.existsSync(path.join(xdgDataNoMenu, "applications", "kate-md-preview-open.desktop")), false);

    const releaseRoot = path.join(installDir, "releases");
    const legacyRelease = path.join(releaseRoot, "release.legacy");
    fs.mkdirSync(legacyRelease);
    const menu = path.join(xdgData, "applications", "kate-md-preview-open.desktop");
    const menuRelease = fs.existsSync(menu) ? fs.readFileSync(menu, "utf8").match(/\/releases\/(release\.\w+)\//)?.[1] : null;
    execFileSync("sh", [shPath, "--no-menu"], { env: baseEnv, encoding: "utf8" });
    assert.ok(fs.existsSync(legacyRelease));
    if (menuRelease) assert.ok(fs.existsSync(path.join(releaseRoot, menuRelease)));
    assert.ok(fs.readdirSync(releaseRoot).length <= 4, "keep current, previous, old menu target, and unowned release");

    execFileSync("sh", [shPath, "--no-menu"], {
      cwd: tmpRoot,
      env: { ...baseEnv, KATE_MD_PREVIEW_INSTALL_DIR: "relative opt", KATE_MD_PREVIEW_BIN_DIR: "relative bin" },
      encoding: "utf8",
    });
    assert.equal(
      execFileSync(path.join(tmpRoot, "relative bin", "md-preview"), ["--version"], {
        cwd: fakeHome, env: baseEnv, encoding: "utf8",
      }).trim(),
      pkg.version
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("Windows installer migrates owned shims, preserves upgrades, and uninstalls without removing trust", {
  skip: process.platform !== "win32",
}, (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "kate-md-test-powershell-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const toolsDir = path.join(tmpDir, "tools");
  const binDir = path.join(tmpDir, "relative bin");
  const workingDir = path.join(tmpDir, "other directory");
  for (const dir of [toolsDir, binDir, workingDir]) fs.mkdirSync(dir);
  fs.copyFileSync(process.execPath, path.join(toolsDir, "node.exe"));
  fs.writeFileSync(path.join(toolsDir, "npm.cmd"), '@echo off\r\n"%~dp0node.exe" "%~dp0mock-npm.mjs" %*\r\n');
  fs.writeFileSync(path.join(toolsDir, "mock-npm.mjs"), `
    import fs from "node:fs";
    import path from "node:path";
    const args = process.argv.slice(2);
    const prefix = args[args.indexOf("--prefix") + 1];
    const bin = path.join(prefix, "node_modules", "kate-md-preview", "bin");
    fs.mkdirSync(bin, { recursive: true });
    const cli = process.env.KMP_TEST_BROKEN_CLI === "1"
      ? 'console.log("broken-version"); process.exitCode = 1;'
      : 'if (process.argv.includes("--version")) console.log("fixture-version");';
    fs.writeFileSync(path.join(bin, "cli.mjs"), cli);
  `);
  const localAppData = path.join(tmpDir, "LocalAppData");
  const trustDir = path.join(localAppData, "kate-md-preview", "trusted.json.d");
  fs.mkdirSync(trustDir, { recursive: true });
  fs.writeFileSync(path.join(trustDir, "fixture.json"), "{}");

  const systemRoot = process.env.SystemRoot || "C:\\Windows";
  const powershell = path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const installer = path.join(__dirname, "..", "install.ps1");
  const env = {
    ...process.env,
    LOCALAPPDATA: localAppData,
    PATH: `${toolsDir};${process.env.PATH}`,
    KATE_MD_PREVIEW_INSTALL_DIR: "relative install",
    KATE_MD_PREVIEW_BIN_DIR: "relative bin",
    KATE_MD_PREVIEW_NO_MENU: "1",
    KATE_MD_PREVIEW_NO_MODIFY_PATH: "1",
    KATE_MD_PREVIEW_FORCE_PORTABLE_NODE: "0",
    KATE_MD_PREVIEW_UNINSTALL: "0",
  };

  const ps1 = path.join(binDir, "md-preview.ps1");
  const installerArgs = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", installer];
  fs.writeFileSync(ps1, "existing command");
  const conflict = spawnSync(powershell, installerArgs, { cwd: tmpDir, env, encoding: "utf8" });
  assert.notEqual(conflict.status, 0);
  assert.match(conflict.stderr, /Refusing to replace an existing command/);
  assert.equal(fs.readFileSync(ps1, "utf8"), "existing command");

  const legacyCli = path.join(tmpDir, "relative install", "app", "node_modules", "kate-md-preview", "bin", "cli.mjs");
  const psQuote = (value) => `'${value.replaceAll("'", "''")}'`;
  const legacyPsShim = (target) => `& ${psQuote(process.execPath)} ${psQuote(target)} @args\r\nexit $LASTEXITCODE\r\n`;
  const foreignShim = legacyPsShim(path.join(tmpDir, "other install", "app", "node_modules", "kate-md-preview", "bin", "cli.mjs"));
  fs.writeFileSync(ps1, foreignShim);
  const foreign = spawnSync(powershell, installerArgs, { cwd: tmpDir, env, encoding: "utf8" });
  assert.notEqual(foreign.status, 0);
  assert.match(foreign.stderr, /Refusing to replace an existing command/);
  assert.equal(fs.readFileSync(ps1, "utf8"), foreignShim);

  fs.mkdirSync(path.dirname(legacyCli), { recursive: true });
  fs.writeFileSync(legacyCli, "");
  const legacyAlias = legacyCli.replaceAll("\\", "/");
  fs.writeFileSync(ps1, "\uFEFF" + legacyPsShim(legacyAlias));
  const launcher = path.join(binDir, "md-preview.cmd");
  const cmdQuote = (value) => `"${value.replaceAll("%", "%%")}"`;
  fs.writeFileSync(launcher, `@echo off\r\n${cmdQuote(process.execPath)} ${cmdQuote(legacyAlias)} %*\r\n`);
  execFileSync(powershell, installerArgs, { cwd: tmpDir, env, encoding: "utf8" });
  assert.equal(fs.existsSync(ps1), false);
  const original = fs.readFileSync(launcher, "utf8");

  const failed = spawnSync(powershell, installerArgs, {
    cwd: tmpDir, env: { ...env, KMP_TEST_BROKEN_CLI: "1" }, encoding: "utf8",
  });
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /Could not verify the installed CLI/);
  assert.equal(fs.readFileSync(launcher, "utf8"), original);
  const version = execFileSync(powershell, ["-NoProfile", "-ExecutionPolicy", "Restricted", "-Command", "md-preview --version"], {
    cwd: workingDir, env: { ...env, PATH: `${binDir};${env.PATH}` }, encoding: "utf8",
  });
  assert.equal(version.trim(), "fixture-version");

  for (let upgrade = 0; upgrade < 2; upgrade += 1) {
    execFileSync(powershell, installerArgs, { cwd: tmpDir, env, encoding: "utf8" });
  }
  const releases = path.join(tmpDir, "relative install", "kate-md-preview-releases");
  const owned = fs.readdirSync(releases);
  assert.equal(owned.length, 2);
  const siblingEnv = { ...env, KATE_MD_PREVIEW_BIN_DIR: "other bin" };
  execFileSync(powershell, installerArgs, { cwd: tmpDir, env: siblingEnv, encoding: "utf8" });
  const siblingLauncher = path.join(tmpDir, "other bin", "md-preview.cmd");
  for (const release of owned) {
    fs.writeFileSync(path.join(releases, release, "node_modules", "kate-md-preview", "bin", "cli.mjs"), "process.exitCode = 9;");
  }
  const uninstall = execFileSync(powershell, installerArgs, {
    cwd: tmpDir, env: { ...env, KATE_MD_PREVIEW_UNINSTALL: "1" }, encoding: "utf8",
  });
  assert.match(uninstall, /Could not stop the preview daemon/);
  assert.equal(fs.existsSync(launcher), false);
  assert.equal(fs.readdirSync(releases).length, 1);
  assert.ok(fs.existsSync(siblingLauncher));
  const siblingVersion = execFileSync(powershell, ["-NoProfile", "-Command", "md-preview --version"], {
    cwd: workingDir, env: { ...env, PATH: `${path.dirname(siblingLauncher)};${env.PATH}` }, encoding: "utf8",
  });
  assert.equal(siblingVersion.trim(), "fixture-version");
  assert.ok(fs.existsSync(path.join(trustDir, "fixture.json")));
});
