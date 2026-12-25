#!/usr/bin/env sh
set -eu

# POSIX one-line installer for Storage Agent CLI & Headless Daemon (`sagent`)
REPO="${SAGENT_REPO:-hxddh/storage-agent-workbench}"
VERSION="${1:-latest}"
PREFIX="${SAGENT_INSTALL_DIR:-$HOME/.sagent}"
BIN_DIR="$PREFIX/bin"

echo "Installing Storage Agent CLI ($VERSION) into $PREFIX ..."
if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js >= 22.14.0 is required for CLI install (or download the self-contained Desktop bundle from GitHub Releases)." >&2
  exit 1
fi

NODE_MAJOR=$(node -p "process.versions.node.split('.')[0]")
if [ "$NODE_MAJOR" -lt 22 ]; then
  echo "Error: Node.js >= 22 is required (found $(node -v))." >&2
  exit 1
fi

mkdir -p "$PREFIX/cli" "$BIN_DIR"
if [ "$VERSION" = "latest" ]; then
  RELEASE_JSON=$(curl -fsSL "https://api.github.com/repos/$REPO/releases/latest")
else
  RELEASE_JSON=$(curl -fsSL "https://api.github.com/repos/$REPO/releases/tags/$VERSION")
fi

CORE_URL=$(printf '%s' "$RELEASE_JSON" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); const a=(d.assets||[]).find(x=>x.name.startsWith('storage-agent-core-')&&x.name.endsWith('.tgz')); if(!a){console.error('Missing core tarball asset');process.exit(1);} console.log(a.browser_download_url)")
CLI_URL=$(printf '%s' "$RELEASE_JSON" | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); const a=(d.assets||[]).find(x=>x.name.startsWith('storage-agent-cli-')&&x.name.endsWith('.tgz')); if(!a){console.error('Missing cli tarball asset');process.exit(1);} console.log(a.browser_download_url)")

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
curl -fsSL "$CORE_URL" -o "$TMP/core.tgz"
curl -fsSL "$CLI_URL" -o "$TMP/cli.tgz"

npm install --prefix "$PREFIX/cli" --no-audit --no-fund "$TMP/core.tgz" "$TMP/cli.tgz"
ln -sf "$PREFIX/cli/node_modules/.bin/sagent" "$BIN_DIR/sagent"

echo ""
echo "Installed sagent -> $BIN_DIR/sagent"
echo "Add to PATH if needed: export PATH=\"$BIN_DIR:\$PATH\""
echo "Next step: sagent init --auto && sagent doctor"
