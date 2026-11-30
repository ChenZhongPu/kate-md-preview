import crypto from "node:crypto";
import MarkdownIt from "markdown-it";
import GithubSlugger, { slug as githubSlug } from "github-slugger";
import GitHubAlerts from "markdown-it-github-alerts";
import footnotes from "markdown-it-footnote";
import taskLists from "markdown-it-task-lists";
import hljs from "highlight.js";
import katex from "katex";
import sanitizeHtml from "sanitize-html";
import parseSrcset from "parse-srcset";
import { render as peleRender } from "pele";
import { LOOPBACK_IMAGE_HOSTS, PREVIEW_SECURITY } from "./preview-security.mjs";

const PELE_LIMITS = {
  limit: 20_000,
  maxEdges: 500,
  outputLimit: 1_000_000,
};

const KATEX_OPTIONS = {
  throwOnError: false,
  strict: "ignore",
  trust: false,
  maxSize: 20,
  maxExpand: 1000,
};

const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|gif|webp);base64,[a-zA-Z0-9+/=\s]+$/i;
const REMOTE_URL_RE = /^(?:https?:)?\/\//i;
const SAFE_LINK_SCHEME_RE = /^(?:https?:|mailto:)/i;
const ANY_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

const ALLOWED_TAGS = [
  "h1", "h2", "h3", "h4", "h5", "h6",
  "p", "div", "span", "section", "br", "hr",
  "blockquote", "pre", "code",
  "ul", "ol", "li", "dl", "dt", "dd",
  "table", "thead", "tbody", "tfoot", "tr", "th", "td",
  "details", "summary",
  "strong", "b", "em", "i", "u", "del", "s", "ins", "mark",
  "sub", "sup", "kbd", "abbr", "cite", "q", "samp", "var",
  "a", "img", "picture", "source", "figure", "figcaption",
  "input",
  // Safe subset needed for markdown-it-github-alerts octicons only
  "svg", "path",
];

const RESERVED_SHELL_IDS = new Set([
  "gh-css-light",
  "gh-css-dark",
  "hljs-css-light",
  "hljs-css-dark",
  "status-dot",
  "meta-toggle",
  "server-meta-pill",
  "trust-btn",
  "trust-label",
  "trust-menu",
  "zoom-control",
  "zoom-out",
  "zoom-reset",
  "zoom-in",
  "width-toggle",
  "theme-switch",
  "page-layout",
  "markdown-body",
  "outline-toggle",
  "outline-panel",
  "outline-count",
  "outline-close",
  "outline-nav",
]);

function sanitizeDomId(rawId) {
  const id = String(rawId || "").trim();
  if (!id) return "";
  const lower = id.toLowerCase();
  if (RESERVED_SHELL_IDS.has(lower) || lower.startsWith("kmp-")) {
    return `user-content-${id}`;
  }
  return id;
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function isRemoteUrl(raw) {
  return REMOTE_URL_RE.test(String(raw || "").trim());
}

function isSafeLinkHref(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("#") || trimmed.startsWith("/") || trimmed.startsWith("./") || trimmed.startsWith("../")) {
    return !trimmed.startsWith("//");
  }
  if (SAFE_LINK_SCHEME_RE.test(trimmed)) return true;
  // Relative path without scheme (e.g., "OPERATIONS.md#section")
  return !ANY_SCHEME_RE.test(trimmed);
}

function classifyImageSrc(raw) {
  const trimmed = String(raw || "").trim();
  if (/^data:/i.test(trimmed)) {
    return SAFE_DATA_IMAGE_RE.test(trimmed) ? { kind: "data-safe", value: trimmed } : { kind: "invalid" };
  }
  if (!trimmed || /[\\\u0000-\u001f\u007f]/.test(trimmed)) return { kind: "invalid" };
  if (/^https:\/\//i.test(trimmed)) return { kind: "remote-https", value: trimmed };
  if (/^http:\/\//i.test(trimmed)) {
    const host = /^http:\/\/([^:/?#]+)/i.exec(trimmed)?.[1].toLowerCase();
    if (LOOPBACK_IMAGE_HOSTS.includes(host)) {
      try {
        const url = new URL(trimmed);
        if (url.hostname === host && !url.username && !url.password) {
          return { kind: "local-http", value: url.href };
        }
      } catch {
        // Invalid URLs are blocked below.
      }
    }
    return { kind: "remote-insecure" };
  }
  if (trimmed.startsWith("//")) return { kind: "remote-insecure" };
  if (ANY_SCHEME_RE.test(trimmed)) return { kind: "invalid" };
  return { kind: "local", value: trimmed };
}

function sanitizePeleSvg(svg) {
  // Defense-in-depth over pele's already constrained SVG output (links: false, images: false)
  return String(svg)
    .replace(/<script\b[\s\S]*?<\/script>/gi, "")
    .replace(/<foreignObject\b[\s\S]*?<\/foreignObject>/gi, "")
    .replace(/<(?:iframe|object|embed)\b[\s\S]*?(?:<\/(?:iframe|object|embed)>|\/>)/gi, "")
    .replace(/<\/?(?:script|foreignObject|iframe|object|embed)\b[^>]*>/gi, "")
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/\b(?:xlink:)?href\s*=\s*(?:"\s*(?:javascript|vbscript|data):[^"]*"|'\s*(?:javascript|vbscript|data):[^']*')/gi, "");
}

function registerTrustedSlot(env, html, tag = "div") {
  const idx = env.__trustedSlots.length;
  env.__trustedSlots.push(html);
  const slotId = `${env.__slotNonce}-${idx}`;
  return `<${tag} data-kmp-slot="${slotId}"></${tag}>`;
}

function isValidMathDelim(state, pos) {
  const max = state.posMax;
  const prevChar = pos > 0 ? state.src.charCodeAt(pos - 1) : -1;
  const nextChar = pos + 1 <= max ? state.src.charCodeAt(pos + 1) : -1;

  let canOpen = true;
  let canClose = true;

  if (
    prevChar === 0x20 ||
    prevChar === 0x09 ||
    (nextChar >= 0x30 && nextChar <= 0x39)
  ) {
    canClose = false;
  }
  if (nextChar === 0x20 || nextChar === 0x09) {
    canOpen = false;
  }

  return { canOpen, canClose };
}

function mathInline(state, silent) {
  if (state.src[state.pos] !== "$") return false;

  if (state.src[state.pos + 1] === "$") {
    const start = state.pos + 2;
    let match = start;
    while ((match = state.src.indexOf("$$", match)) !== -1) {
      let backslashes = 0;
      for (let i = match - 1; i >= start && state.src[i] === "\\"; i--) {
        backslashes++;
      }
      if (backslashes % 2 === 0) break;
      match += 2;
    }
    if (match === -1 || match === start) return false;
    if (!silent) {
      const token = state.push("math_block", "math", 0);
      token.markup = "$$";
      token.content = state.src.slice(start, match).trim();
    }
    state.pos = match + 2;
    return true;
  }

  const res = isValidMathDelim(state, state.pos);
  if (!res.canOpen) {
    if (!silent) state.pending += "$";
    state.pos += 1;
    return true;
  }

  const start = state.pos + 1;
  let match = start;
  while ((match = state.src.indexOf("$", match)) !== -1) {
    let pos = match - 1;
    while (pos >= start && state.src[pos] === "\\") pos--;
    if ((match - 1 - pos) % 2 === 0) break;
    match += 1;
  }

  if (match === -1) {
    if (!silent) state.pending += "$";
    state.pos = start;
    return true;
  }

  if (match - start === 0) {
    if (!silent) state.pending += "$$";
    state.pos = start + 1;
    return true;
  }

  const closeRes = isValidMathDelim(state, match);
  if (!closeRes.canClose) {
    if (!silent) state.pending += "$";
    state.pos = start;
    return true;
  }

  if (!silent) {
    const token = state.push("math_inline", "math", 0);
    token.markup = "$";
    token.content = state.src.slice(start, match);
  }
  state.pos = match + 1;
  return true;
}

function mathBlock(state, startLine, endLine, silent) {
  let pos = state.bMarks[startLine] + state.tShift[startLine];
  let max = state.eMarks[startLine];

  if (pos + 2 > max || state.src.slice(pos, pos + 2) !== "$$") {
    return false;
  }

  pos += 2;
  let firstLine = state.src.slice(pos, max);

  if (silent) return true;

  let found = false;
  let nextLine = startLine;
  let lastLine = "";

  if (firstLine.trim().endsWith("$$")) {
    firstLine = firstLine.trim().slice(0, -2);
    found = true;
  }

  while (!found) {
    nextLine++;
    if (nextLine >= endLine) break;
    pos = state.bMarks[nextLine] + state.tShift[nextLine];
    max = state.eMarks[nextLine];
    if (pos < max && state.tShift[nextLine] < state.blkIndent) break;

    const lineText = state.src.slice(pos, max);
    if (lineText.trim().endsWith("$$")) {
      const lastPos = state.src.slice(0, max).lastIndexOf("$$");
      lastLine = state.src.slice(pos, lastPos);
      found = true;
    }
  }

  if (!found) return false;

  state.line = nextLine + 1;
  const token = state.push("math_block", "math", 0);
  token.block = true;
  token.content =
    (firstLine && firstLine.trim() ? firstLine + "\n" : "") +
    state.getLines(startLine + 1, nextLine, state.tShift[startLine], true) +
    (lastLine && lastLine.trim() ? lastLine : "");
  token.map = [startLine, state.line];
  token.markup = "$$";
  return true;
}

function katexPlugin(md) {
  md.inline.ruler.after("escape", "math_inline", mathInline);
  md.block.ruler.after("blockquote", "math_block", mathBlock, {
    alt: ["paragraph", "reference", "blockquote", "list"],
  });

  md.renderer.rules.math_inline = (tokens, idx, _options, env) => {
    try {
      const rendered = katex.renderToString(tokens[idx].content, {
        ...KATEX_OPTIONS,
        displayMode: false,
      });
      return registerTrustedSlot(env, rendered, "span");
    } catch (err) {
      return `<code class="katex-fallback-error" title="${escapeHtml(err.message)}">${escapeHtml(tokens[idx].content)}</code>`;
    }
  };

  md.renderer.rules.math_block = (tokens, idx, _options, env) => {
    try {
      const rendered = `<div class="math-block">${katex.renderToString(tokens[idx].content, {
        ...KATEX_OPTIONS,
        displayMode: true,
      })}</div>`;
      return `${registerTrustedSlot(env, rendered, "div")}\n`;
    } catch (err) {
      return `<pre class="katex-fallback-error"><code>${escapeHtml(tokens[idx].content)}</code></pre>\n`;
    }
  };
}

function headingAnchorsPlugin(md) {
  const defaultOpen =
    md.renderer.rules.heading_open ||
    ((tokens, idx, options, env, self) => self.renderToken(tokens, idx, options));

  md.renderer.rules.heading_open = (tokens, idx, options, env, self) => {
    const inlineToken = tokens[idx + 1];
    if (inlineToken && inlineToken.type === "inline") {
      const plainText = inlineToken.children
        ? inlineToken.children
            .filter((t) => t.type === "text" || t.type === "code_inline")
            .map((t) => t.content)
            .join("")
        : inlineToken.content;

      const heading = githubSlug(plainText.trim()) ? plainText.trim() : "section";
      let slug;
      do {
        slug = sanitizeDomId(env.slugger.slug(heading));
      } while (env.headingIds.has(slug));
      env.headingIds.add(slug);

      tokens[idx].attrSet("id", slug);
      if (!env.__firstTitle && tokens[idx].tag === "h1" && plainText.trim()) {
        env.__firstTitle = plainText.trim();
      }
    }
    return defaultOpen(tokens, idx, options, env, self);
  };
}

function createMarkdownRenderer() {
  const md = new MarkdownIt({
    html: true,
    linkify: true,
    typographer: false,
    highlight(str, lang) {
      if (lang && hljs.getLanguage(lang)) {
        try {
          return `<pre class="hljs"><code class="language-${escapeHtml(lang)}">${hljs.highlight(str, { language: lang, ignoreIllegals: true }).value}</code></pre>`;
        } catch {
          // fall through
        }
      }
      return `<pre class="hljs"><code>${escapeHtml(str)}</code></pre>`;
    },
  });

  md.use(katexPlugin);
  md.use(GitHubAlerts);
  md.use(footnotes);
  md.use(taskLists, { enabled: false, label: true });
  md.use(headingAnchorsPlugin);

  const defaultFence = md.renderer.rules.fence;
  md.renderer.rules.fence = (tokens, idx, options, env, self) => {
    const token = tokens[idx];
    const info = (token.info || "").trim().split(/\s+/)[0].toLowerCase();

    if (info === "mermaid") {
      const code = token.content;
      const diagramIdx = (env.__mermaidCount = (env.__mermaidCount || 0) + 1);
      try {
        // Explicitly disable diagram links and external images for untrusted Markdown safety
        const result = peleRender(code, {
          ...PELE_LIMITS,
          idPrefix: `pele-${diagramIdx}`,
          links: false,
          images: false,
        });
        const minWidthStyle = result.width
          ? ` style="min-width: ${Math.min(Math.ceil(result.width * 0.75), 900)}px"`
          : "";
        const safeSvg = sanitizePeleSvg(result.svg);
        const wrapped = `<div class="pele-mermaid"><div class="pele-mermaid-diagram"${minWidthStyle}>${safeSvg}</div></div>`;
        return `${registerTrustedSlot(env, wrapped, "div")}\n`;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return (
          `<div class="pele-mermaid pele-mermaid-failed">` +
          `<div class="pele-mermaid-error">Mermaid render error (pele): ${escapeHtml(msg)}</div>` +
          `<pre class="hljs"><code class="language-mermaid">${escapeHtml(code)}</code></pre>` +
          `</div>\n`
        );
      }
    }

    if (info === "math") {
      try {
        const rendered = `<div class="math-block">${katex.renderToString(token.content.trim(), {
          ...KATEX_OPTIONS,
          displayMode: true,
        })}</div>`;
        return `${registerTrustedSlot(env, rendered, "div")}\n`;
      } catch (err) {
        return `<pre class="katex-fallback-error"><code>${escapeHtml(token.content)}</code></pre>\n`;
      }
    }

    return defaultFence(tokens, idx, options, env, self);
  };

  return md;
}

const md = createMarkdownRenderer();

function sanitizeRenderedHtml(rawHtml, { slotNonce, securityLevel, rootUrl }) {
  const slotPrefix = `${slotNonce}-`;
  const countPrefix = `${slotNonce}:`;
  const allowLocalHttp = securityLevel === PREVIEW_SECURITY.LOCAL_HTTP;
  const allowHttps = allowLocalHttp || securityLevel === PREVIEW_SECURITY.HTTPS;

  function scopedUrl(value) {
    if (!rootUrl || !value.startsWith("/") || value.startsWith("//") || /[\\\u0000-\u001f]/.test(value)) {
      return value;
    }
    const base = "http://preview.invalid";
    const url = new URL(value, base);
    return url.origin === base ? `${rootUrl}${url.pathname}${url.search}${url.hash}` : value;
  }

  function isAllowedNetworkImage(kind) {
    return (kind === "remote-https" && allowHttps) || (kind === "local-http" && allowLocalHttp);
  }

  function applySafeId(attribs) {
    if (attribs.id) {
      attribs.id = sanitizeDomId(attribs.id);
    }
    if (attribs.name) {
      attribs.name = sanitizeDomId(attribs.name);
    }
    return attribs;
  }

  function idSanitizerTransform(tagName, attribs) {
    const next = applySafeId({ ...attribs });
    return { tagName, attribs: next };
  }

  const sanitized = sanitizeHtml(rawHtml, {
    allowedTags: ALLOWED_TAGS,
    allowedAttributes: {
      a: ["href", "id", "name", "title", "target", "rel", "class"],
      hr: ["class"],
      section: ["class"],
      sup: ["class"],
      img: [
        "src", "alt", "title", "width", "height", "align",
        "loading", "decoding", "class", "referrerpolicy",
        "data-kmp-rm", "data-kmp-blk",
      ],
      source: ["srcset", "media", "type", "data-kmp-rm", "data-kmp-blk"],
      div: ["align", "id", "class", "data-kmp-slot"],
      span: ["class", "title", "data-kmp-slot", "data-remote-blocked", "data-kmp-rm", "data-kmp-blk"],
      p: ["align", "id", "class"],
      h1: ["id", "align"],
      h2: ["id", "align"],
      h3: ["id", "align"],
      h4: ["id", "align"],
      h5: ["id", "align"],
      h6: ["id", "align"],
      th: ["align", "colspan", "rowspan"],
      td: ["align", "colspan", "rowspan"],
      details: ["open"],
      ol: ["start", "reversed", "type"],
      ul: ["class"],
      li: ["class", "id"],
      pre: ["class"],
      code: ["class"],
      abbr: ["title"],
      input: ["type", "disabled", "checked", "class"],
      svg: ["viewBox", "width", "height", "class", "aria-hidden", "version"],
      path: ["d", "fill", "fill-rule", "clip-rule"],
    },
    allowedSchemes: ["http", "https", "mailto"],
    allowedSchemesByTag: {
      img: allowLocalHttp ? ["http", "https", "data"] : ["https", "data"],
      source: allowLocalHttp ? ["http", "https", "data"] : ["https", "data"],
    },
    allowProtocolRelative: false,
    disallowedTagsMode: "discard",
    nonTextTags: ["style", "script", "textarea", "option", "noscript", "iframe", "object", "embed", "foreignobject"],
    exclusiveFilter(frame) {
      // Only permit disabled checkboxes (for GFM task lists)
      if (frame.tag === "input" && frame.attribs.type !== "checkbox") {
        return true;
      }
      // Only permit alert octicon SVGs (strip arbitrary user-supplied inline <svg>)
      if (frame.tag === "svg" && !/\bocticon\b/.test(frame.attribs.class || "")) {
        return true;
      }
      return false;
    },
    transformTags: {
      a(tagName, attribs) {
        const next = applySafeId({ ...attribs });
        if (next.href && !isSafeLinkHref(next.href)) {
          delete next.href;
        }
        if (next.href) next.href = scopedUrl(next.href.trim());
        if (next.href && isRemoteUrl(next.href)) {
          next.rel = "noopener noreferrer";
          if (!next.target) next.target = "_blank";
        } else if (next.target === "_blank") {
          next.rel = "noopener noreferrer";
        }
        return { tagName, attribs: next };
      },
      img(tagName, attribs) {
        const next = { ...attribs };
        delete next["data-kmp-rm"];
        delete next["data-kmp-blk"];
        // A <picture> uses the fallback <img>'s policy for its <source> images.
        next.referrerpolicy = "no-referrer";
        const info = classifyImageSrc(next.src);
        const selectable = info.kind === "remote-https" || info.kind === "local-http";
        if (selectable || info.kind === "remote-insecure") {
          if (!isAllowedNetworkImage(info.kind)) {
            const message = info.kind === "remote-insecure" ? "Insecure HTTP image blocked" : "Remote image blocked";
            const hint = {
              "remote-https": "Choose Allow HTTPS in Preview Security to load this image",
              "local-http": "Choose Allow Local HTTP in Preview Security to load this image",
              "remote-insecure": "HTTP images are only supported from localhost or 127.0.0.1",
            }[info.kind];
            return {
              tagName: "span",
              attribs: {
                class: "kmp-blocked-img",
                "data-remote-blocked": "true",
                ...(selectable ? { "data-kmp-rm": `${countPrefix}1` } : {}),
                "data-kmp-blk": `${countPrefix}1`,
                title: hint,
              },
              text: next.alt ? `${message}: ${next.alt}` : message,
            };
          }
          next.src = info.value;
          next["data-kmp-rm"] = `${countPrefix}1`;
        } else if (info.kind === "invalid") {
          delete next.src;
        } else if (info.kind === "local") {
          next.src = scopedUrl(info.value);
        }
        return { tagName, attribs: next };
      },
      source(tagName, attribs) {
        const next = { ...attribs };
        delete next["data-kmp-rm"];
        delete next["data-kmp-blk"];
        if (next.srcset) {
          const safe = [];
          let srcRemote = 0;
          let srcBlocked = 0;
          for (const { url, w, h, d } of parseSrcset(next.srcset)) {
            const info = classifyImageSrc(url);
            const selectable = info.kind === "remote-https" || info.kind === "local-http";
            if (selectable) srcRemote++;
            if (info.kind === "remote-insecure" || (selectable && !isAllowedNetworkImage(info.kind))) {
              srcBlocked++;
            } else if (info.value) {
              safe.push(scopedUrl(info.value) + (w ? ` ${w}w` : "") + (h ? ` ${h}h` : "") + (d ? ` ${d}x` : ""));
            }
          }
          if (safe.length > 0) next.srcset = safe.join(", ");
          else delete next.srcset;
          if (srcRemote > 0) next["data-kmp-rm"] = `${countPrefix}${srcRemote}`;
          if (srcBlocked > 0) next["data-kmp-blk"] = `${countPrefix}${srcBlocked}`;
        }
        return { tagName, attribs: next };
      },
      input(tagName, attribs) {
        if (attribs.type !== "checkbox") return { tagName, attribs: {} };
        const next = {
          type: "checkbox",
          disabled: "",
          class: "task-list-item-checkbox",
        };
        if ("checked" in attribs) next.checked = "";
        return { tagName, attribs: next };
      },
      div(tagName, attribs) {
        const next = applySafeId({ ...attribs });
        if (next["data-kmp-slot"] && !next["data-kmp-slot"].startsWith(slotPrefix)) {
          delete next["data-kmp-slot"];
        }
        return { tagName, attribs: next };
      },
      span(tagName, attribs) {
        const next = { ...attribs };
        if (next["data-kmp-slot"] && !next["data-kmp-slot"].startsWith(slotPrefix)) {
          delete next["data-kmp-slot"];
        }
        if (next["data-kmp-rm"] && !next["data-kmp-rm"].startsWith(countPrefix)) {
          delete next["data-kmp-rm"];
        }
        if (next["data-kmp-blk"] && !next["data-kmp-blk"].startsWith(countPrefix)) {
          delete next["data-kmp-blk"];
        }
        return { tagName, attribs: next };
      },
      p: idSanitizerTransform,
      li: idSanitizerTransform,
      h1: idSanitizerTransform,
      h2: idSanitizerTransform,
      h3: idSanitizerTransform,
      h4: idSanitizerTransform,
      h5: idSanitizerTransform,
      h6: idSanitizerTransform,
    },
    allowedStyles: {},
  });

  // Count only remote/blocked markers that survived parent tag filtering, then strip internal markers
  let remoteImages = 0;
  let blockedRemoteImages = 0;
  const rmAttrRe = new RegExp(`\\s+data-kmp-rm="${slotNonce}:(\\d+)"`, "g");
  const blkAttrRe = new RegExp(`\\s+data-kmp-blk="${slotNonce}:(\\d+)"`, "g");
  const clean = sanitized
    .replace(rmAttrRe, (_m, n) => {
      remoteImages += Number(n);
      return "";
    })
    .replace(blkAttrRe, (_m, n) => {
      blockedRemoteImages += Number(n);
      return "";
    });

  return { clean, remoteImages, blockedRemoteImages };
}

export function renderMarkdown(source, {
  allowRemoteImages = false,
  securityLevel = allowRemoteImages ? PREVIEW_SECURITY.HTTPS : PREVIEW_SECURITY.DEFAULT,
  rootUrl = "",
} = {}) {
  const slotNonce = crypto.randomBytes(12).toString("hex");
  const env = {
    __slotNonce: slotNonce,
    __trustedSlots: [],
    slugger: new GithubSlugger(),
    headingIds: new Set(),
    docId: "preview:footnote",
  };

  const rawHtml = md.render(source, env);
  const { clean, remoteImages, blockedRemoteImages } = sanitizeRenderedHtml(rawHtml, {
    slotNonce,
    securityLevel,
    rootUrl: /^\/s\/[0-9a-f]+$/.test(rootUrl) ? rootUrl : "",
  });

  const slotRe = new RegExp(
    `<(?:div|span) data-kmp-slot="${slotNonce}-(\\d+)"><\\/(?:div|span)>`,
    "g"
  );
  const html = clean.replace(slotRe, (_match, idxStr) => env.__trustedSlots[Number(idxStr)] || "");

  return {
    html,
    title: env.__firstTitle || null,
    remoteImages,
    blockedRemoteImages,
  };
}
