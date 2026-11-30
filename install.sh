#!/bin/sh
# kate-md-preview installer for macOS and Linux (POSIX sh)
# Usage:
#   curl -LsSf https://raw.githubusercontent.com/ChenZhongPu/kate-md-preview/main/install.sh | sh
# Options (via `sh -s -- <flag>` or environment variables):
#   --no-menu   / KATE_MD_PREVIEW_NO_MENU=1    Skip OS right-click menu registration
#   --browser   / KATE_MD_PREVIEW_BROWSER=1    Configure right-click menu to use default browser tab
#   KATE_MD_PREVIEW_VERSION                    Package version/tag to install (default: latest)
#   KATE_MD_PREVIEW_INSTALL_DIR                Install root (default: $HOME/.local/opt/kate-md-preview)
#   KATE_MD_PREVIEW_BIN_DIR                    Bin shim dir (default: $HOME/.local/bin)
#   NODEJS_ORG_MIRROR                          Node.js download mirror (default: https://nodejs.org/dist)

set -eu

PKG_NAME="kate-md-preview"
PKG_VERSION="${KATE_MD_PREVIEW_VERSION:-latest}"
PKG_SPEC="${KATE_MD_PREVIEW_PACKAGE_SPEC:-}"
INSTALL_DIR="${KATE_MD_PREVIEW_INSTALL_DIR:-$HOME/.local/opt/kate-md-preview}"
BIN_DIR="${KATE_MD_PREVIEW_BIN_DIR:-$HOME/.local/bin}"
NODE_MIRROR="${NODEJS_ORG_MIRROR:-https://nodejs.org/dist}"
NODE_RELEASE="${KATE_MD_PREVIEW_NODE_VERSION:-latest-v22.x}"
NO_MENU="${KATE_MD_PREVIEW_NO_MENU:-0}"
USE_BROWSER="${KATE_MD_PREVIEW_BROWSER:-0}"

for arg in "$@"; do
  case "$arg" in
    --no-menu) NO_MENU="1" ;;
    --browser) USE_BROWSER="1" ;;
    -h|--help)
      cat <<'EOF'
kate-md-preview installer (macOS / Linux)

Usage:
  curl -LsSf https://raw.githubusercontent.com/ChenZhongPu/kate-md-preview/main/install.sh | sh
  curl -LsSf https://raw.githubusercontent.com/ChenZhongPu/kate-md-preview/main/install.sh | sh -s -- [--browser] [--no-menu]

Options:
  --browser   Configure OS right-click menu to open in a browser tab instead of an app window
  --no-menu   Skip automatic OS right-click menu registration (install-menu)
EOF
      exit 0
      ;;
    *)
      printf 'error: unknown option: %s\n' "$arg" >&2
      exit 1
      ;;
  esac
done

# Restrained terminal styling (TTY + NO_COLOR aware, ASCII fallback when non-UTF-8)
USE_COLOR=0
if [ -t 1 ] && [ -z "${NO_COLOR:-}" ] && [ "${TERM:-}" != "dumb" ]; then
  USE_COLOR=1
fi
if [ -n "${FORCE_COLOR:-}" ] && [ "${FORCE_COLOR:-}" != "0" ]; then
  USE_COLOR=1
fi

RAW_OS=$(uname -s)
USE_UNICODE=0
case "${LC_ALL:-${LC_CTYPE:-${LANG:-}}}" in
  *UTF-8*|*utf-8*|*UTF8*|*utf8*) USE_UNICODE=1 ;;
esac
if [ "$RAW_OS" = "Darwin" ] && [ -z "${LC_ALL:-}" ]; then
  USE_UNICODE=1
fi

if [ "$USE_COLOR" = "1" ]; then
  C_RESET=$(printf '\033[0m')
  C_BOLD=$(printf '\033[1m')
  C_DIM=$(printf '\033[2m')
  C_GREEN=$(printf '\033[32m')
  C_CYAN=$(printf '\033[36m')
  C_YELLOW=$(printf '\033[33m')
  C_RED=$(printf '\033[31m')
else
  C_RESET=""
  C_BOLD=""
  C_DIM=""
  C_GREEN=""
  C_CYAN=""
  C_YELLOW=""
  C_RED=""
fi

if [ "$USE_UNICODE" = "1" ]; then
  G_BRAND="◆"
  G_OK="✓"
  G_STEP="›"
  G_WARN="!"
  G_ERR="✗"
else
  G_BRAND="*"
  G_OK="+"
  G_STEP=">"
  G_WARN="!"
  G_ERR="x"
fi

say() { printf '%s\n' "$1"; }
info() { printf '%s%s%s %s\n' "$C_CYAN" "$G_STEP" "$C_RESET" "$1"; }
ok() { printf '%s%s%s %s\n' "$C_GREEN" "$G_OK" "$C_RESET" "$1"; }
warn() { printf '%s%s%s %s\n' "$C_YELLOW" "$G_WARN" "$C_RESET" "$1" >&2; }
die() { printf '%s%s%s %s\n' "$C_RED" "$G_ERR" "$C_RESET" "$1" >&2; exit 1; }

sh_quote() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

TMP_DIR=""
RELEASE_DIR=""
SHIM_STAGE=""
INSTALL_LOCK=""
PUBLISHING=0
cleanup() {
  rollback_failed=0
  if [ "$PUBLISHING" = "1" ]; then
    for shim in md-preview kate-md-preview; do
      if [ -f "$SHIM_STAGE/$shim.old" ]; then
        mv -f "$SHIM_STAGE/$shim.old" "$BIN_DIR/$shim" || rollback_failed=1
      elif [ ! -f "$SHIM_STAGE/$shim" ]; then
        rm -f "$BIN_DIR/$shim" || rollback_failed=1
      fi
    done
  fi
  if [ "$rollback_failed" = "0" ]; then
    if [ -n "$SHIM_STAGE" ]; then rm -rf "$SHIM_STAGE"; fi
    if [ -n "$RELEASE_DIR" ]; then rm -rf "$RELEASE_DIR"; fi
  else
    warn "Launcher recovery was incomplete. Kept backups in $SHIM_STAGE and release files in $RELEASE_DIR."
  fi
  if [ -n "$TMP_DIR" ] && [ -d "$TMP_DIR" ]; then
    rm -rf "$TMP_DIR"
  fi
  if [ -n "$INSTALL_LOCK" ]; then rmdir "$INSTALL_LOCK"; fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

need_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "Required command not found: $1"
}

download_file() {
  dl_url="$1"
  dl_out="$2"
  case "$dl_url" in
    https://*) ;;
    *) die "Refusing non-HTTPS download URL: $dl_url" ;;
  esac
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --proto '=https' --tlsv1.2 --connect-timeout 15 --max-time 180 "$dl_url" -o "$dl_out"
  elif command -v wget >/dev/null 2>&1; then
    # Plain POSIX/BusyBox-compatible wget flags (HTTPS already enforced above)
    wget -q -T 20 -t 2 -O "$dl_out" "$dl_url"
  else
    die "Neither curl nor wget is available to download files."
  fi
}

verify_sha256() {
  v_file="$1"
  v_expected="$2"
  if command -v sha256sum >/dev/null 2>&1; then
    v_actual=$(sha256sum "$v_file" | awk '{print $1}')
  elif command -v shasum >/dev/null 2>&1; then
    v_actual=$(shasum -a 256 "$v_file" | awk '{print $1}')
  else
    die "Neither sha256sum nor shasum is available to verify download integrity."
  fi
  if [ "$v_actual" != "$v_expected" ]; then
    die "SHA-256 checksum mismatch for $(basename "$v_file") (expected $v_expected, got $v_actual)"
  fi
}

detect_platform() {
  case "$RAW_OS" in
    Linux) OS="linux" ;;
    Darwin) OS="darwin" ;;
    *) die "Unsupported operating system: $RAW_OS (use install.ps1 on Windows)" ;;
  esac

  raw_arch=$(uname -m)
  # On Apple Silicon inside a Rosetta x86_64 shell, prefer native arm64 Node.js
  if [ "$OS" = "darwin" ] && [ "$raw_arch" = "x86_64" ]; then
    if [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || printf '0')" = "1" ]; then
      raw_arch="arm64"
    fi
  fi

  case "$raw_arch" in
    x86_64|amd64) ARCH="x64" ;;
    arm64|aarch64) ARCH="arm64" ;;
    *) die "Unsupported CPU architecture: $raw_arch" ;;
  esac
}

stabilize_node_path() {
  cand="$1"
  real_node=$("$cand" -e 'console.log(require("fs").realpathSync(process.execPath))' 2>/dev/null || printf '%s' "$cand")

  # Avoid ephemeral fnm_multishells paths or versioned Cellar paths
  case "$real_node" in
    */fnm/*)
      for fnm_alias in \
        "${XDG_DATA_HOME:-$HOME/.local/share}/fnm/aliases/default/bin/node" \
        "$HOME/Library/Application Support/fnm/aliases/default/bin/node"; do
        if [ -x "$fnm_alias" ]; then
          printf '%s' "$fnm_alias"
          return 0
        fi
      done
      ;;
    */.volta/*)
      if [ -x "$HOME/.volta/bin/node" ]; then
        printf '%s' "$HOME/.volta/bin/node"
        return 0
      fi
      ;;
    */Cellar/node/*/bin/node)
      brew_prefix="${real_node%%/Cellar/node/*}"
      if [ -x "$brew_prefix/opt/node/bin/node" ]; then
        printf '%s' "$brew_prefix/opt/node/bin/node"
        return 0
      fi
      ;;
  esac

  printf '%s' "$real_node"
}

check_node_usable() {
  cand="$1"
  [ -x "$cand" ] || return 1
  major=$("$cand" -p 'Number(process.versions.node.split(".")[0])' 2>/dev/null || printf '0')
  case "$major" in
    ''|*[!0-9]*) return 1 ;;
  esac
  [ "$major" -ge 20 ] || return 1
  return 0
}

find_npm_for_node() {
  node_path="$1"
  if [ -n "${NPM:-}" ] && [ -x "$NPM" ]; then
    printf '%s' "$NPM"
    return 0
  fi
  node_dir=$(dirname "$node_path")
  if [ -x "$node_dir/npm" ]; then
    printf '%s' "$node_dir/npm"
    return 0
  fi
  if command -v npm >/dev/null 2>&1; then
    command -v npm
    return 0
  fi
  return 1
}

install_portable_node() {
  need_cmd tar
  need_cmd awk

  if [ "$OS" = "linux" ] && command -v ldd >/dev/null 2>&1; then
    if ldd --version 2>&1 | grep -qi musl; then
      die "musl libc detected (e.g. Alpine). Official Node.js tarballs require glibc; please install Node.js >= 20 via your package manager (e.g. apk add nodejs npm) and re-run."
    fi
  fi

  tmp_base="${TMPDIR:-/tmp}"
  tmp_base="${tmp_base%/}"
  TMP_DIR=$(mktemp -d "${tmp_base}/kate-md-preview-install.XXXXXX")
  shasums_url="${NODE_MIRROR%/}/${NODE_RELEASE}/SHASUMS256.txt"
  shasums_file="$TMP_DIR/SHASUMS256.txt"

  info "Node.js >= 20 not found; downloading portable Node.js LTS (${OS}-${ARCH})..."
  download_file "$shasums_url" "$shasums_file"

  target_suffix="-${OS}-${ARCH}.tar.gz"
  entry=$(awk -v suffix="$target_suffix" '{ gsub(/\r$/, ""); if (index($2, suffix) && substr($2, length($2) - length(suffix) + 1) == suffix) { print $1 " " $2; exit } }' "$shasums_file")
  if [ -z "$entry" ]; then
    die "Could not find Node.js archive matching *${target_suffix} in ${shasums_url}"
  fi

  expected_sha=$(printf '%s' "$entry" | awk '{print $1}')
  archive_name=$(printf '%s' "$entry" | awk '{print $2}')
  archive_url="${NODE_MIRROR%/}/${NODE_RELEASE}/${archive_name}"
  archive_file="$TMP_DIR/$archive_name"

  download_file "$archive_url" "$archive_file"
  verify_sha256 "$archive_file" "$expected_sha"

  extract_dir="$TMP_DIR/extract"
  mkdir -p "$extract_dir"
  tar -xzf "$archive_file" -C "$extract_dir"

  extracted_root=""
  for d in "$extract_dir"/*; do
    if [ -d "$d" ] && [ -x "$d/bin/node" ]; then
      extracted_root="$d"
      break
    fi
  done
  if [ -z "$extracted_root" ]; then
    die "Unexpected Node.js archive layout in $archive_name"
  fi

  runtime_parent="$INSTALL_DIR/runtime"
  runtime_dir="$runtime_parent/node"
  mkdir -p "$runtime_parent"
  if ! check_node_usable "$extracted_root/bin/node" || [ ! -x "$extracted_root/bin/npm" ]; then
    die "Downloaded Node.js binary could not run on this system. Please install Node.js >= 20 manually and re-run."
  fi
  if [ -e "$runtime_dir" ] || [ -L "$runtime_dir" ]; then
    runtime_dir=$(mktemp -d "$runtime_parent/node.XXXXXX")
  else
    mkdir "$runtime_dir"
  fi
  mv "$extracted_root" "$runtime_dir/release"

  NODE_BIN="$runtime_dir/release/bin/node"
  NPM_BIN="$runtime_dir/release/bin/npm"
  ok "Installed isolated Node.js $("$NODE_BIN" -v) to $runtime_dir"
}

resolve_runtime() {
  for managed_bin in "$INSTALL_DIR/runtime/node/release/bin" "$INSTALL_DIR/runtime/node/bin" "$INSTALL_DIR"/runtime/node.*/release/bin; do
    if check_node_usable "$managed_bin/node" && [ -x "$managed_bin/npm" ]; then
      NODE_BIN="$managed_bin/node"
      NPM_BIN="$managed_bin/npm"
      return 0
    fi
  done

  if [ -z "${KATE_MD_PREVIEW_FORCE_PORTABLE_NODE:-}" ] && command -v node >/dev/null 2>&1; then
    sys_node=$(command -v node)
    if check_node_usable "$sys_node"; then
      stable_node=$(stabilize_node_path "$sys_node")
      if check_node_usable "$stable_node"; then
        if sys_npm=$(find_npm_for_node "$stable_node" || find_npm_for_node "$sys_node"); then
          NODE_BIN="$stable_node"
          NPM_BIN="$sys_npm"
          return 0
        fi
      fi
    fi
  fi

  install_portable_node
}

write_wrapper() {
  w_path="$1"
  w_node="$2"
  w_cli="$3"
  cat >"$w_path" <<EOF
#!/bin/sh
# kate-md-preview installer: $INSTALL_DIR
exec $(sh_quote "$w_node") $(sh_quote "$w_cli") "\$@"
EOF
  chmod 0755 "$w_path"
}

check_shim() {
  shim_path="$1"
  if [ ! -e "$shim_path" ] && [ ! -L "$shim_path" ]; then return 0; fi
  if [ -f "$shim_path" ] && [ ! -L "$shim_path" ]; then
    if grep -Fxq "# kate-md-preview installer: $INSTALL_DIR" "$shim_path"; then return 0; fi
    for legacy_dir in "$INSTALL_DIR" "$LEGACY_INSTALL_DIR"; do
      legacy_suffix=" $(sh_quote "$legacy_dir/app/node_modules/$PKG_NAME/bin/cli.mjs") \"\$@\""
      if KMP_LEGACY_SUFFIX="$legacy_suffix" awk '
        BEGIN { suffix = ENVIRON["KMP_LEGACY_SUFFIX"] }
        NR == 1 { valid = ($0 == "#!/bin/sh") }
        NR == 2 { valid = valid && /^exec '\''/ && substr($0, length($0) - length(suffix) + 1) == suffix }
        END { exit !(NR == 2 && valid) }
      ' "$shim_path"; then return 0; fi
    done
  fi
  die "Refusing to replace an existing command: $shim_path"
}

print_path_hint() {
  case "${SHELL:-}" in
    */zsh)
      say "  Add it to ~/.zshrc:"
      say "    ${C_CYAN}export PATH=\"${BIN_DIR}:\$PATH\"${C_RESET}"
      ;;
    */fish)
      say "  Add it to fish:"
      say "    ${C_CYAN}fish_add_path \"${BIN_DIR}\"${C_RESET}"
      ;;
    */bash)
      if [ "$OS" = "darwin" ]; then
        say "  Add it to ~/.bash_profile:"
      else
        say "  Add it to ~/.bashrc:"
      fi
      say "    ${C_CYAN}export PATH=\"${BIN_DIR}:\$PATH\"${C_RESET}"
      ;;
    *)
      if [ "$OS" = "darwin" ]; then
        say "  Add it to ~/.zshrc (or ~/.profile):"
      else
        say "  Add it to ~/.profile (or ~/.bashrc):"
      fi
      say "    ${C_CYAN}export PATH=\"${BIN_DIR}:\$PATH\"${C_RESET}"
      ;;
  esac
}

main() {
  detect_platform
  say "${C_CYAN}${G_BRAND}${C_RESET} ${C_BOLD}Installing ${PKG_NAME}${C_RESET} ${C_DIM}(${OS}/${ARCH})${C_RESET}"

  LEGACY_INSTALL_DIR="$INSTALL_DIR"
  case "$INSTALL_DIR" in /*) ;; *) INSTALL_DIR="$PWD/$INSTALL_DIR" ;; esac
  case "$BIN_DIR" in /*) ;; *) BIN_DIR="$PWD/$BIN_DIR" ;; esac
  mkdir -p "$INSTALL_DIR" "$BIN_DIR"
  INSTALL_DIR=$(cd "$INSTALL_DIR" && pwd -P)
  BIN_DIR=$(cd "$BIN_DIR" && pwd -P)
  case "$INSTALL_DIR" in *'
'*) die "Install directory cannot contain a newline." ;; esac
  lock_path="$BIN_DIR/.kate-md-preview-install.lock"
  mkdir "$lock_path" 2>/dev/null || die "Installer lock already exists: $lock_path"
  INSTALL_LOCK="$lock_path"
  check_shim "$BIN_DIR/md-preview"
  check_shim "$BIN_DIR/kate-md-preview"

  resolve_runtime
  node_ver=$("$NODE_BIN" -v)
  info "Using Node.js ${node_ver} (${NODE_BIN})"

  mkdir -p "$INSTALL_DIR/releases"
  RELEASE_DIR=$(mktemp -d "$INSTALL_DIR/releases/release.XXXXXX")
  app_dir="$RELEASE_DIR"
  printf '{"private":true}\n' >"$app_dir/package.json"

  if [ -n "$PKG_SPEC" ]; then
    install_target="$PKG_SPEC"
  else
    install_target="${PKG_NAME}@${PKG_VERSION}"
  fi

  info "Installing ${install_target} into ${app_dir}..."
  PATH="$(dirname "$NODE_BIN"):$PATH" "$NPM_BIN" install \
    --prefix "$app_dir" \
    --omit=dev \
    --no-audit \
    --no-fund \
    --no-save \
    --package-lock=false \
    "$install_target" >/dev/null

  cli_path="$app_dir/node_modules/${PKG_NAME}/bin/cli.mjs"
  if [ ! -f "$cli_path" ]; then
    die "Installation failed: CLI entry not found at $cli_path"
  fi

  installed_ver=$("$NODE_BIN" "$cli_path" --version)
  [ -n "$installed_ver" ] || die "Could not verify the installed CLI."

  if [ -x "$BIN_DIR/md-preview" ]; then
    "$BIN_DIR/md-preview" --stop >/dev/null 2>&1 || warn "The running preview daemon could not be stopped."
  fi
  SHIM_STAGE=$(mktemp -d "$BIN_DIR/.kate-md-preview-shims.XXXXXX")
  for shim in md-preview kate-md-preview; do
    check_shim "$BIN_DIR/$shim"
    write_wrapper "$SHIM_STAGE/$shim" "$NODE_BIN" "$cli_path"
    if [ -f "$BIN_DIR/$shim" ]; then cp -p "$BIN_DIR/$shim" "$SHIM_STAGE/$shim.old"; fi
  done
  PUBLISHING=1
  mv -f "$SHIM_STAGE/md-preview" "$BIN_DIR/md-preview"
  mv -f "$SHIM_STAGE/kate-md-preview" "$BIN_DIR/kate-md-preview"
  PUBLISHING=0 RELEASE_DIR=""

  ok "Installed ${PKG_NAME} v${installed_ver}"
  say "  ${C_DIM}${BIN_DIR}/md-preview${C_RESET}"
  say "  ${C_DIM}${BIN_DIR}/kate-md-preview${C_RESET}"

  if [ "$NO_MENU" != "1" ]; then
    info "Registering OS right-click menu (Open With)..."
    if [ "$USE_BROWSER" = "1" ]; then
      "$NODE_BIN" "$cli_path" install-menu --browser || warn "Menu registration failed. Retry with md-preview install-menu --browser."
    else
      "$NODE_BIN" "$cli_path" install-menu || warn "Menu registration failed. Retry with md-preview install-menu."
    fi
  fi

  # Optional KDE Kate hint: Linux only, when Kate is detected
  if [ "$OS" = "linux" ]; then
    kate_cfg_dir="${XDG_CONFIG_HOME:-$HOME/.config}/kate"
    if command -v kate >/dev/null 2>&1 || [ -d "$kate_cfg_dir" ]; then
      say ""
      info "KDE Kate detected. To also install optional Kate External Tools, run:"
      say "  ${C_CYAN}kate-md-preview install-kate${C_RESET}"
    fi
  fi

  case ":${PATH}:" in
    *":${BIN_DIR}:"*) ;;
    *)
      say ""
      warn "${BIN_DIR} is not on your PATH."
      print_path_hint
      ;;
  esac

  say ""
  ok "Ready! Try: ${C_CYAN}md-preview --app README.md${C_RESET}"
}

main
