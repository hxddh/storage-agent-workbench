$ErrorActionPreference = "Stop"
param(
  [string]$Version = "latest",
  [string]$Repo = "hxddh/storage-agent-workbench"
)

$Prefix = Join-Path $HOME ".sagent"
$CliDir = Join-Path $Prefix "cli"
$BinDir = Join-Path $Prefix "bin"
New-Item -ItemType Directory -Force -Path $CliDir, $BinDir | Out-Null

$ApiUrl = if ($Version -eq "latest") { "https://api.github.com/repos/$Repo/releases/latest" } else { "https://api.github.com/repos/$Repo/releases/tags/$Version" }
$Rel = Invoke-RestMethod -Uri $ApiUrl
$CoreAsset = $Rel.assets | Where-Object { $_.name -like "storage-agent-core-*.tgz" } | Select-Object -First 1
$CliAsset = $Rel.assets | Where-Object { $_.name -like "storage-agent-cli-*.tgz" } | Select-Object -First 1

$Tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("sagent-install-" + [System.Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Force -Path $Tmp | Out-Null
try {
  $CoreTgz = Join-Path $Tmp "core.tgz"
  $CliTgz = Join-Path $Tmp "cli.tgz"
  Invoke-WebRequest -Uri $CoreAsset.browser_download_url -OutFile $CoreTgz
  Invoke-WebRequest -Uri $CliAsset.browser_download_url -OutFile $CliTgz
  npm install --prefix $CliDir --no-audit --no-fund $CoreTgz $CliTgz
  Write-Host "Installed Storage Agent CLI into $CliDir"
  Write-Host "Run: $CliDir\node_modules\.bin\sagent.cmd init --auto"
} finally {
  Remove-Item -Recurse -Force $Tmp -ErrorAction SilentlyContinue
}
