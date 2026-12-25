# Storage Agent (sagent) Windows installer
$ErrorActionPreference = "Stop"
$Repo = "hxddh/storage-agent-workbench"
$Version = if ($env:SAGENT_VERSION) { $env:SAGENT_VERSION } else { "latest" }
$ApiUrl = if ($Version -eq "latest") { "https://api.github.com/repos/$Repo/releases/latest" } else { "https://api.github.com/repos/$Repo/releases/tags/$Version" }

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Error "Node.js >= 22 is required. Install from https://nodejs.org"
  exit 1
}

$Release = Invoke-RestMethod -Uri $ApiUrl
$Asset = $Release.assets | Where-Object { $_.name -match "^storage-agent-.*\.tgz$" } | Select-Object -First 1
if (-not $Asset) {
  Write-Error "No storage-agent tarball found in release $Version"
  exit 1
}

Write-Host "Installing Storage Agent from $($Asset.browser_download_url) ..."
npm install -g $Asset.browser_download_url
Write-Host "Done! Run 'sagent env' or 'sagent' to start."
