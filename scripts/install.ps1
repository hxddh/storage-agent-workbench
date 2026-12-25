param(
  [string]$Version = "latest",
  [string]$Repo = "hxddh/storage-agent-workbench"
)
$ErrorActionPreference = "Stop"

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  throw "Node.js >= 22.14.0 is required for CLI install (or download the self-contained Desktop zip from GitHub Releases)."
}
$NodeMajor = [int](node -p "process.versions.node.split('.')[0]")
if ($NodeMajor -lt 22) {
  throw "Node.js >= 22 is required (found $(node -v))."
}

$Prefix = Join-Path $HOME ".sagent"
$CliDir = Join-Path $Prefix "cli"
$BinDir = Join-Path $Prefix "bin"
New-Item -ItemType Directory -Force -Path $CliDir, $BinDir | Out-Null

$ApiUrl = if ($Version -eq "latest") { "https://api.github.com/repos/$Repo/releases/latest" } else { "https://api.github.com/repos/$Repo/releases/tags/$Version" }
$Rel = Invoke-RestMethod -Uri $ApiUrl
$CoreAsset = $Rel.assets | Where-Object { $_.name -like "storage-agent-core-*.tgz" } | Select-Object -First 1
$CliAsset = $Rel.assets | Where-Object { $_.name -like "storage-agent-cli-*.tgz" } | Select-Object -First 1
if (-not $CoreAsset -or -not $CliAsset) {
  throw "Release '$Version' on '$Repo' is missing storage-agent-core/cli tarballs."
}

$Tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("sagent-install-" + [System.Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Force -Path $Tmp | Out-Null
try {
  $CoreTgz = Join-Path $Tmp "core.tgz"
  $CliTgz = Join-Path $Tmp "cli.tgz"
  Invoke-WebRequest -Uri $CoreAsset.browser_download_url -OutFile $CoreTgz
  Invoke-WebRequest -Uri $CliAsset.browser_download_url -OutFile $CliTgz
  npm install --prefix $CliDir --no-audit --no-fund $CoreTgz $CliTgz
  $Shim = Join-Path $BinDir "sagent.cmd"
  "@echo off`r`n`"$CliDir\node_modules\.bin\sagent.cmd`" %*`r`n" | Set-Content -Path $Shim -Encoding ASCII
  Write-Host "Installed Storage Agent CLI -> $Shim"
  Write-Host "Add to PATH if needed: `$env:Path = `"$BinDir;`$env:Path`""
  Write-Host "Next step: $Shim init --auto"
} finally {
  Remove-Item -Recurse -Force $Tmp -ErrorAction SilentlyContinue
}
