#!/usr/bin/env sh
# Storage Agent (sagent) one-line installer — zero runtime dependencies (no Node.js / npm required).
#
# Standard install:
#   curl -fsSL https://raw.githubusercontent.com/hxddh/storage-agent-workbench/main/scripts/install.sh | sh
#
# Behind a firewall / China mirror:
#   curl -fsSL https://gh-proxy.com/https://raw.githubusercontent.com/hxddh/storage-agent-workbench/main/scripts/install.sh | SAGENT_MIRROR="https://gh-proxy.com" sh
set -eu

REPO="hxddh/storage-agent-workbench"
VERSION="${SAGENT_VERSION:-latest}"
INSTALL_DIR="${SAGENT_INSTALL_DIR:-$HOME/.local/bin}"
MIRROR="${SAGENT_MIRROR:-${GITHUB_PROXY:-}}"
MIRROR=$(printf '%s' "$MIRROR" | sed 's:/*$::')

OS_RAW=$(uname -s)
ARCH_RAW=$(uname -m)

case "$OS_RAW" in
  Darwin) OS="darwin" ;;
  Linux)  OS="linux" ;;
  *)
    echo "Error: Unsupported OS '$OS_RAW'. On Windows, run scripts/install.ps1 in PowerShell." >&2
    exit 1
    ;;
esac

case "$ARCH_RAW" in
  arm64|aarch64) ARCH="arm64" ;;
  x86_64|amd64)  ARCH="x64" ;;
  *)
    echo "Error: Unsupported architecture '$ARCH_RAW'." >&2
    exit 1
    ;;
esac

if [ "$OS" = "darwin" ] && [ "$ARCH" = "x64" ]; then
  echo "Error: On macOS, Storage Agent needs an Apple Silicon Mac (M1 or newer). Intel Macs are not supported." >&2
  exit 1
fi

ASSET="sagent-${OS}-${ARCH}.tar.gz"
if [ "$VERSION" = "latest" ]; then
  RAW_BASE="https://github.com/${REPO}/releases/latest/download"
else
  RAW_BASE="https://github.com/${REPO}/releases/download/${VERSION}"
fi

wrap_url() {
  if [ -n "$MIRROR" ]; then
    printf '%s/%s' "$MIRROR" "$1"
  else
    printf '%s' "$1"
  fi
}

BIN_URL=$(wrap_url "${RAW_BASE}/${ASSET}")
SUM_URL=$(wrap_url "${RAW_BASE}/SHA256SUMS.txt")

if command -v sha256sum >/dev/null 2>&1; then
  SHA_TOOL="sha256sum"
elif command -v shasum >/dev/null 2>&1; then
  SHA_TOOL="shasum -a 256"
elif [ "${SAGENT_ALLOW_UNVERIFIED:-}" = "1" ]; then
  SHA_TOOL=""
else
  echo "Error: cannot verify the download: neither sha256sum nor shasum is installed." >&2
  echo "Install one of them, or set SAGENT_ALLOW_UNVERIFIED=1 to install without a checksum." >&2
  exit 1
fi

TMP_DIR=$(mktemp -d 2>/dev/null || mktemp -d -t sagent-install)
STAGED="${INSTALL_DIR}/.sagent.new.$$"
trap 'rm -rf "$TMP_DIR"; rm -f "$STAGED"' EXIT

download_file() {
  URL="$1"
  OUT="$2"
  SHOW_PROGRESS="${3:-0}"
  if [ "$SHOW_PROGRESS" = "1" ] && [ -t 2 ]; then
    curl -fL# --retry 2 --connect-timeout 15 "$URL" -o "$OUT"
  else
    curl -fsSL --retry 2 --connect-timeout 15 "$URL" -o "$OUT"
  fi
}

echo "Installing Storage Agent (${OS}/${ARCH})..."
if [ -n "$MIRROR" ]; then
  echo "  Mirror: ${MIRROR}"
fi

if ! download_file "$BIN_URL" "${TMP_DIR}/${ASSET}" 1; then
  echo "" >&2
  echo "Error: Failed to download ${ASSET}." >&2
  echo "Tip: If GitHub is slow or blocked in your network, set HTTPS_PROXY or SAGENT_MIRROR:" >&2
  echo "  curl -fsSL https://gh-proxy.com/https://raw.githubusercontent.com/${REPO}/main/scripts/install.sh | SAGENT_MIRROR=\"https://gh-proxy.com\" sh" >&2
  exit 1
fi

if [ -n "$SHA_TOOL" ]; then
  if ! download_file "$SUM_URL" "${TMP_DIR}/SHA256SUMS.txt" 0; then
    echo "Error: Failed to download SHA256SUMS.txt for integrity verification." >&2
    exit 1
  fi
  EXPECTED_SHA=$(awk -v f="$ASSET" '$2 == f || $2 == "*"f { print $1; exit }' "${TMP_DIR}/SHA256SUMS.txt")
  if [ -z "$EXPECTED_SHA" ]; then
    echo "Error: Checksum for ${ASSET} not found in SHA256SUMS.txt." >&2
    exit 1
  fi
  ACTUAL_SHA=$($SHA_TOOL "${TMP_DIR}/${ASSET}" | awk '{print $1}')
  if [ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]; then
    echo "Error: SHA256 checksum mismatch for ${ASSET}!" >&2
    echo "  expected: $EXPECTED_SHA" >&2
    echo "  actual  : $ACTUAL_SHA" >&2
    exit 1
  fi
  CHECKED="SHA256 verified"
else
  echo "Warning: SAGENT_ALLOW_UNVERIFIED=1 and no checksum tool: the download was not verified." >&2
  CHECKED="checksum NOT verified"
fi

PREV_VER=""
if [ -x "${INSTALL_DIR}/sagent" ]; then
  PREV_VER=$("${INSTALL_DIR}/sagent" --version 2>/dev/null || true)
fi

tar -xzf "${TMP_DIR}/${ASSET}" -C "${TMP_DIR}"
mkdir -p "$INSTALL_DIR"
cp "${TMP_DIR}/sagent" "$STAGED"
chmod 755 "$STAGED"
# Run the new binary before it replaces a working one.
if ! INSTALLED_VER=$("$STAGED" --version) || [ -z "$INSTALLED_VER" ]; then
  echo "Error: the downloaded sagent does not run on this system. Nothing was replaced." >&2
  exit 1
fi
mv -f "$STAGED" "${INSTALL_DIR}/sagent"

ADDED_RC=""
case ":${PATH}:" in
  *":${INSTALL_DIR}:"*) ;;
  *)
    SHELL_NAME=$(basename "${SHELL:-sh}")
    SAFE_INSTALL_DIR=$(printf '%s' "$INSTALL_DIR" | sed "s/'/'\\\\''/g")
    if [ "$SHELL_NAME" = "fish" ]; then
      FISH_CFG="$HOME/.config/fish/config.fish"
      mkdir -p "$(dirname "$FISH_CFG")"
      if [ ! -f "$FISH_CFG" ] || ! grep -Fq "$INSTALL_DIR" "$FISH_CFG"; then
        printf "\n# Storage Agent (sagent)\nfish_add_path '%s'\n" "$SAFE_INSTALL_DIR" >> "$FISH_CFG"
        ADDED_RC="$FISH_CFG"
      fi
    else
      if [ "$SHELL_NAME" = "zsh" ]; then
        RC_FILE="$HOME/.zshrc"
      elif [ "$SHELL_NAME" = "bash" ] && [ -f "$HOME/.bashrc" ]; then
        RC_FILE="$HOME/.bashrc"
      else
        RC_FILE="$HOME/.profile"
      fi
      if [ ! -f "$RC_FILE" ] || ! grep -Fq "$INSTALL_DIR" "$RC_FILE"; then
        printf "\n# Storage Agent (sagent)\nexport PATH='%s':\"\$PATH\"\n" "$SAFE_INSTALL_DIR" >> "$RC_FILE"
        ADDED_RC="$RC_FILE"
      fi
    fi
    ;;
esac

echo ""
if [ -n "$PREV_VER" ] && [ "$PREV_VER" != "$INSTALLED_VER" ]; then
  echo "✓ Upgraded ${PREV_VER} -> ${INSTALLED_VER} (${INSTALL_DIR}/sagent, ${CHECKED})"
else
  echo "✓ Installed ${INSTALLED_VER} -> ${INSTALL_DIR}/sagent (${CHECKED})"
fi
if [ -n "$ADDED_RC" ]; then
  echo "  Added ${INSTALL_DIR} to ${ADDED_RC}"
  echo "  Restart your terminal (or run: export PATH=\"${INSTALL_DIR}:\$PATH\")"
fi
echo ""
echo "Get started in 3 seconds (zero AI API key or cloud account required):"
echo "  sagent                  # Launch Modern Storage Workbench (auto-opens browser)"
echo "  sagent audit --demo     # Terminal security & cost audit scorecard"
echo "  sagent explain-url URL  # Offline Presigned URL 403 X-Ray"
echo "  sagent mcp config       # 1-line MCP setup for Claude Code / Cursor / Codex"
