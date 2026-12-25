#!/usr/bin/env sh
# Storage Agent (sagent) installer — downloads the latest release tarball and installs globally via npm.
set -eu

REPO="hxddh/storage-agent-workbench"
VERSION="${SAGENT_VERSION:-latest}"

if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js >= 22 is required. Install from https://nodejs.org" >&2
  exit 1
fi

if [ "$VERSION" = "latest" ]; then
  API_URL="https://api.github.com/repos/$REPO/releases/latest"
else
  API_URL="https://api.github.com/repos/$REPO/releases/tags/$VERSION"
fi

TGZ_URL=$(curl -fsSL "$API_URL" | node -e "
  const d = JSON.parse(require('fs').readFileSync(0,'utf8'));
  const a = (d.assets || []).find(x => /^storage-agent-.*\.tgz$/.test(x.name));
  if (!a) process.exit(1);
  console.log(a.browser_download_url);
")

echo "Installing Storage Agent from $TGZ_URL ..."
npm install -g "$TGZ_URL"
echo "Done! Run 'sagent env' or 'sagent' to start."
