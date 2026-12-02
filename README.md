# kate-md-preview

[![npm version](https://img.shields.io/npm/v/kate-md-preview?logo=npm&label=npm)](https://www.npmjs.com/package/kate-md-preview)
[![CI](https://github.com/ChenZhongPu/kate-md-preview/actions/workflows/ci.yml/badge.svg)](https://github.com/ChenZhongPu/kate-md-preview/actions/workflows/ci.yml)

A lightweight, **editor-agnostic** local GitHub-style Markdown live previewer (`md-preview` / `kate-md-preview`)—works as a **standalone CLI / app window**, integrates directly into your **OS right-click ("Open With") menu**, and includes optional **KDE Kate** bindings.

Originally built as a non-invasive upgrade for KDE Kate's Markdown preview, the core server and CLI are completely independent of any editor.

## Read coding agent documents as they change

When Claude Code, Codex, or OpenCode creates a `PLAN.md`, open it in a separate preview window.

```bash
npx kate-md-preview --app PLAN.md
```

Keep reading while the agent edits the file. The preview refreshes as the agent saves and preserves your scroll position. Use the same command for `DESIGN.md`, `ARCHITECTURE.md`, `REPORT.md`, `README.md`, or any Markdown experiment report or code review.

<div align="center">
  <img src="app.png" width="640" alt="Live Markdown preview for a coding agent workflow" />
</div>

## Features

- **Secure by default** — Sanitizes raw HTML, enforces a strict Content Security Policy, and restricts local file access to the preview scope. Remote images are blocked by default. The shield in the preview opens three security presets for documents with network images, including an option for local HTTP development servers.
- **GitHub-accurate rendering**: Uses `markdown-it` + `github-markdown-css` + `highlight.js` with sanitized support for common HTML layouts (`<div align="center">`, `<details>/<summary>`), remote HTTPS badges when enabled, task lists, tables, footnotes, and GitHub-compatible heading anchors.
- **GitHub Alerts**: Supports `> [!NOTE]`, `> [!TIP]`, `> [!IMPORTANT]`, `> [!WARNING]`, and `> [!CAUTION]`.
- **Mermaid diagrams via [`pele`](https://github.com/obsidianmd/pele)**: Renders ` ```mermaid ` blocks server-side to crisp, themeable SVG with graceful error fallback while editing.
- **Math formulas via KaTeX**: Supports inline `$...$`, display `$$...$$`, and ` ```math ` fenced blocks, with KaTeX stylesheets and fonts served locally (no CDN required).
- **Live reload without flicker**: Watches the parent directory, checks for missed changes periodically, and reconciles the displayed version when SSE connects or reconnects. Updates preserve scroll position and open `<details>` elements.
- **Relative links and assets**: Automatically scopes each session to the enclosing Git repository root (or parent directory). Links and images beginning with `/` resolve within that scope, and ordinary relative paths resolve from the current document.
- **Auto / Light / Dark themes**: Follows system `prefers-color-scheme` by default and includes a compact segmented icon switcher that also updates `pele` diagram colors.
- **Notion-style document outline**: Minimal right-edge TOC bars (collapsed by default, with live scroll-spy highlight) that expand into a right-side outline rail on wide screens or a floating drawer when tiled side-by-side.
- **Standard / Full width toggle**: Defaults to GitHub's comfortable `1012px` centered reading column, with a one-click full-width toggle (Notion-style) for wide tables, code blocks, and large Mermaid diagrams.
- **Content zoom controls**: Compact zoom pill (`70%`–`200%`) in the topbar with `Ctrl+=`, `Ctrl+-`, `Ctrl+0`, and `Ctrl+Wheel` support—scales the document cleanly while keeping the topbar and outline crisp.
- **OS right-click menu & standalone CLI**: Register **Markdown Preview** in Linux, macOS, and Windows file managers via `install-menu`, launch from any terminal or editor, or optionally enable KDE Kate External Tools.

![Side-by-side Markdown editing with kate-md-preview](example.png)

## Requirements

- **Standalone installer (`install.sh` / `install.ps1`)**: No pre-installed Node.js required (automatically reuses Node.js `>= 20` if present, or downloads an isolated user-level Node.js LTS runtime).
- **npm / source install**: Node.js `>= 20`.

> [!NOTE]
> `kate-md-preview` has been tested on Linux (KDE Plasma) and macOS. Windows testing is limited. If you encounter platform-specific issues, please report them via [GitHub Issues](https://github.com/ChenZhongPu/kate-md-preview/issues).

## Installation

### Standalone installer (recommended)

**macOS and Linux:**

```bash
curl -LsSf https://raw.githubusercontent.com/ChenZhongPu/kate-md-preview/main/install.sh | sh
```

**Windows (PowerShell):**

```powershell
powershell -ExecutionPolicy ByPass -c "irm https://raw.githubusercontent.com/ChenZhongPu/kate-md-preview/main/install.ps1 | iex"
```

What the installer sets up (user-level only, no `sudo` or Administrator privileges required):

- Reuses your existing Node.js (`>= 20`) if available, or downloads a SHA-256-verified portable Node.js LTS runtime into an isolated app directory (`~/.local/opt/kate-md-preview` on macOS/Linux, `%LOCALAPPDATA%\kate-md-preview\install` on Windows).
- Installs `md-preview` and `kate-md-preview` (`~/.local/bin` on macOS/Linux, `%LOCALAPPDATA%\kate-md-preview\bin` on Windows).
- Automatically runs `install-menu` to register **Right-click → Open With → Markdown Preview** in your OS file manager.
- On Linux, if KDE Kate is detected, prints an optional hint to run `kate-md-preview install-kate` without modifying Kate automatically.

Windows installs native `.cmd` launchers and adds their directory to the user PATH. On macOS and Linux, the installer prints PATH setup instructions if needed. Upgrades validate the new CLI in a separate directory before switching the launchers. If menu registration fails, the installer reports how to retry it.

<details>
<summary>Installer options &amp; uninstall</summary>

- Skip OS right-click menu registration: `sh -s -- --no-menu` (or `KATE_MD_PREVIEW_NO_MENU=1`).
- Configure the right-click menu to open in a normal browser tab: `sh -s -- --browser` (or `KATE_MD_PREVIEW_BROWSER=1`).
- Pin a specific version or Node.js mirror: `KATE_MD_PREVIEW_VERSION=1.5.1`, `NODEJS_ORG_MIRROR=https://...`.
- On macOS and Linux, use curl for HTTPS mirrors that redirect. The wget fallback requires a direct HTTPS download URL.
- **Uninstall (macOS / Linux)**:
  ```bash
  md-preview --stop
  md-preview uninstall-menu
  rm -rf ~/.local/opt/kate-md-preview ~/.local/bin/md-preview ~/.local/bin/kate-md-preview
  ```
- **Uninstall (Windows PowerShell)**:
  ```powershell
  $env:KATE_MD_PREVIEW_UNINSTALL = '1'
  try {
    powershell -ExecutionPolicy Bypass -Command "irm https://raw.githubusercontent.com/ChenZhongPu/kate-md-preview/main/install.ps1 | iex"
  } finally {
    Remove-Item Env:KATE_MD_PREVIEW_UNINSTALL
  }
  ```
  Use the same directory overrides as during installation. Uninstall removes launchers, releases, runtimes, and PATH entries owned by that installation. It preserves preview security settings and leaves older installation files without ownership records for manual cleanup.

</details>

### From npm

```bash
npm install -g kate-md-preview
```

Or run directly without global installation:

```bash
npx kate-md-preview README.md
```

### Upgrading

Re-run the standalone installer command above, or if installed via npm:

```bash
npm update -g kate-md-preview
```

The CLI serializes concurrent daemon startup, reuses a daemon when both version checks match, and authenticates stop requests. Only re-run `install-menu` (or `install-kate`) if a release updates launcher wrappers/icons or if you move your Node.js installation path.

### From source

```bash
git clone https://github.com/ChenZhongPu/kate-md-preview.git
cd kate-md-preview
npm install --omit=dev
npm link   # optional: exposes md-preview and kate-md-preview on PATH
```

## OS right-click menu integration ("Open With")

The standalone installer runs `install-menu` automatically. If you installed via npm or source, you can register **Markdown Preview** in your system file manager's right-click menu for `.md` / `.markdown` files at any time (user-level only, no `sudo` or administrator privileges required):

```bash
md-preview install-menu
# Or open in your default browser tab instead of an app window:
md-preview install-menu --browser
```

What `install-menu` sets up per platform:

- **Linux**: Installs `~/.local/share/applications/kate-md-preview-open.desktop` (`NoDisplay=true`, `MimeType=text/markdown;` — adds **Markdown Preview** under **Right-click → Open With** in Dolphin, GNOME Files, Thunar, etc.) and `~/.local/share/kio/servicemenus/kate-md-preview.desktop` (`0755` — adds a KDE Dolphin right-click service menu action), without changing your default editor.
- **macOS**: Uses macOS built-in `osacompile` to generate a lightweight `~/Applications/Markdown Preview.app` wrapper (with multi-resolution Retina `.icns` icon) declaring Markdown document types (`net.daringfireball.markdown`, `.md`, `.markdown`), making **Markdown Preview** available in Finder's **Right-click → Open With** menu.
- **Windows**: Compiles a tiny native windowless launcher (`%LOCALAPPDATA%\kate-md-preview\kate-md-preview.exe`, with embedded multi-resolution `.ico` icon) using the built-in .NET Framework `csc.exe`, registering both **Right-click → Open with → Markdown Preview** (visible directly in the top-level menu on Windows 11 via `HKCU\Software\Classes\...\OpenWithProgids`) and Explorer's `.md` / `.markdown` shell menu. If `csc.exe` is unavailable or compilation fails, it automatically falls back to a silent JScript launcher (`launch.js` via `wscript.exe`, found under **Show more options** on Windows 11).

Remove all menu entries cleanly at any time:

```bash
md-preview uninstall-menu
```

Both `install-menu` and `uninstall-menu` support `--dry-run` and are idempotent (safe to run repeatedly).

## Standalone CLI usage

Both `md-preview` and `kate-md-preview` invoke the same CLI:

```bash
# Open in your default web browser (starts/reuses a single local background daemon)
md-preview README.md

# Open in an app window (auto: Chromium/Edge/Brave -> Firefox chromeless -> Safari on macOS)
md-preview --app README.md

# Or explicitly pick the app-window browser
md-preview --app=firefox README.md
md-preview --app=chrome README.md DESIGN.md
md-preview --app=safari README.md

# Run in the foreground (stops on Ctrl+C)
md-preview --foreground README.md

# Set this preview's workspace to Allow HTTPS (for badges, etc.)
md-preview --trust README.md

# Force Default Protection for this preview session
md-preview --offline README.md

# Print the preview URL without opening a browser
md-preview --no-open README.md

# Check or stop the background preview daemon
md-preview --status
md-preview --stop
```

Passing a directory opens its `README.md` if present. Set `KATE_MD_PREVIEW_APP=1` (or `firefox`, `chrome`, `edge`, `brave`, `safari`) to default to `--app` window mode.

<details>
<summary>How <code>--app</code> works across browsers</summary>

- **Chrome / Chromium / Edge / Brave** (Linux, macOS, Windows) use a chromeless workspace window with the background daemon. Opening more files adds tabs to the existing window for that browser. Reopening a file selects its tab. Use `Ctrl+PageUp` and `Ctrl+PageDown` to switch tabs. Click **↗** on a tab to move it to a separate window. Each tab remembers its scroll position, and the active preview updates as the file changes.
- **Firefox** (Linux, macOS, Windows): uses a dedicated preview profile in your cache directory (`user.js` + `chrome/userChrome.css`) to hide tabs and toolbars without touching your everyday Firefox profile. On macOS and Windows, all preview windows reuse this profile; on Linux, concurrent launches use an extra preview profile if the primary one is in use.
- **Safari** (macOS): opens a dedicated standalone Safari window via AppleScript (`osascript`), since Safari does not provide a native chromeless CLI flag.

</details>

## Editor integrations

Because the core server is completely editor-agnostic, you can bind `md-preview` to any editor:

- **Neovim**: `:!md-preview --app %:p`
- **Helix**: `:sh md-preview --app %{buffer_name}`
- **KDE Kate** (optional built-in installer): `kate-md-preview install-kate` / `kate-md-preview uninstall-kate`

<details>
<summary>KDE Kate setup & details</summary>

Register two user-level External Tools under `~/.config/kate/externaltools/` (without modifying Kate or system files):

```bash
kate-md-preview install-kate
```

- **Markdown Preview (GitHub)** — opens the current file in your default browser.
- **Markdown Preview (GitHub App Window)** — opens a chromeless app window suited for side-by-side tiling with Kate.

On Linux, `install-kate` also writes hidden desktop entries (`chrome-127.0.0.1__kate-md-preview-Default.desktop` and `kate-md-preview.desktop`, both `NoDisplay=true`) so Chromium and Firefox `--app` windows match Wayland `app_id` and show a crisp vector SVG taskbar icon.

**Using in Kate:**

1. Ensure the **External Tools** plugin is enabled (**Settings → Configure Kate → Plugins → External Tools**).
2. Restart Kate once so it loads the new entries.
3. Open any `.md` file and run **Tools → External Tools → Tools → Markdown Preview (GitHub)** (or **App Window**).
4. Optional: bind a shortcut in **Settings → Configure Keyboard Shortcuts** (search for `Markdown Preview`, e.g. `Ctrl+Shift+M`).
5. Saving (`Ctrl+S`) in Kate automatically refreshes the preview in place.

**Uninstall Kate bindings:**

```bash
kate-md-preview uninstall-kate
```

Both `install-kate` and `uninstall-kate` support `--dry-run` and are idempotent (existing shortcuts and other Kate tools are preserved).

</details>

## Security & runtime design

**Secure by default.** Preview untrusted Markdown without executing embedded scripts or exposing unauthorized local files:

- **XSS & HTML sanitization + strict CSP**: Rendered Markdown passes through a strict GitHub-compatible `sanitize-html` allowlist (stripping `<script>`, `<iframe>`, `<object>`, `<style>`, event handlers, arbitrary inline `style`, and unsafe URL schemes like `javascript:`, `vbscript:`, `data:text/html`, and `file:`). Preview pages contain zero inline `<script>` tags and ship with a strict `Content-Security-Policy` (`script-src 'self'`, `object-src 'none'`, `frame-src 'none'`, `frame-ancestors 'none'`, `base-uri 'none'`, `form-action 'none'`), `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, and `Cross-Origin-Resource-Policy: same-origin`.
- **Safe Mermaid & KaTeX rendering**: Server-side `pele` Mermaid diagrams run with `links: false` and `images: false` plus SVG defense-in-depth stripping; KaTeX runs with `trust: false` and expansion/size limits; internal renderer slots use per-render random nonces to prevent slot forgery.
- **Preview security** — The topbar shield opens a menu for documents with network images and shows the active preset and its path. **Default Protection** loads images served by the preview and safe embedded images. **Allow HTTPS** also loads remote HTTPS images. **Allow Local HTTP** additionally permits HTTP images from `localhost` and `127.0.0.1`. Other HTTP image URLs are blocked in every preset. Network images use `Referrer-Policy: no-referrer`. Use `--trust` to select **Allow HTTPS**, or `--offline` to force **Default Protection** for the current session.
- **Scope and trust identity** — Settings apply to the enclosing repository or folder, or to the single file in a shared directory like `~/Downloads` or `/tmp`. Paths that identify the same filesystem object share one setting. Each grant is stored atomically in its own private record (`0600`) under `trusted.json.d/`. Connected tabs refresh when the preset changes and prompt you to reopen the preview if the original root directory or scoped single file is replaced. Older identity-bound grants carry over at their saved level, or as **Allow HTTPS** if the record has no level. Grants in the previous path-only `trusted.json` require fresh approval.
- **Local file access boundary**: Session file resolution verifies canonical paths via `fs.realpathSync` (blocking symlink escapes and path traversal), never climbs into `$HOME`, `/`, or `/tmp` for `.git`, and locks loose files in shared directories to single-file scope. This includes configured Linux XDG directories and redirected Windows desktop and download directories. The server denies hidden dotfiles/dot-directories (except `.github`) and credential/key files, restricts non-Markdown static serving to a safe media allowlist, sandboxes static SVG files, and limits `/api/fragment` and `/api/events` to Markdown files.
- **Localhost & cross-origin isolation**: Binds strictly to `127.0.0.1` on an ephemeral port, validates the `Host` header against the bound loopback address (DNS Rebinding protection), enforces same-origin (`Sec-Fetch-Site` / `Origin`) checks on internal endpoints, protects `POST /api/open` with a per-process random token stored in a user-private state file (`$XDG_RUNTIME_DIR/kate-md-preview.json` on Linux or the user cache directory with `0600` permissions), protects `POST /api/trust` with a per-process CSRF token, enforces request body limits, and exits automatically after 30 minutes of inactivity with zero connected preview tabs.
- **Local-only runtime assets**: All stylesheets, highlight themes, scripts, and KaTeX fonts are served locally from `node_modules`—no external CDN requests are ever made.

## Development & testing

```bash
npm test
```

## License

[MIT](LICENSE)
