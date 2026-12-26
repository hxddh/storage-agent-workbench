# Storage Agent (sagent) Windows one-line installer — zero runtime dependencies (no Node.js required).
# Standard:
#   irm https://raw.githubusercontent.com/hxddh/storage-agent-workbench/main/scripts/install.ps1 | iex
# With mirror/proxy:
#   $env:SAGENT_MIRROR="https://gh-proxy.com"; irm https://gh-proxy.com/https://raw.githubusercontent.com/hxddh/storage-agent-workbench/main/scripts/install.ps1 | iex
$ErrorActionPreference = "Stop"

$Repo = "hxddh/storage-agent-workbench"
$Version = if ($env:SAGENT_VERSION) { $env:SAGENT_VERSION } else { "latest" }
$InstallDir = if ($env:SAGENT_INSTALL_DIR) { $env:SAGENT_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA "sagent\bin" }
$Mirror = if ($env:SAGENT_MIRROR) { $env:SAGENT_MIRROR.TrimEnd("/") } elseif ($env:GITHUB_PROXY) { $env:GITHUB_PROXY.TrimEnd("/") } else { "" }

$Asset = "sagent-windows-x64.zip"
$RawBase = if ($Version -eq "latest") {
  "https://github.com/$Repo/releases/latest/download"
} else {
  "https://github.com/$Repo/releases/download/$Version"
}
$BinUrl = if ($Mirror) { "$Mirror/$RawBase/$Asset" } else { "$RawBase/$Asset" }
$SumUrl = if ($Mirror) { "$Mirror/$RawBase/SHA256SUMS.txt" } else { "$RawBase/SHA256SUMS.txt" }

$TmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ("sagent-install-" + [System.Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $TmpDir -Force | Out-Null

try {
  $ZipPath = Join-Path $TmpDir $Asset
  $SumsPath = Join-Path $TmpDir "SHA256SUMS.txt"

  Write-Host "Installing Storage Agent (windows/x64)..."
  if ($Mirror) { Write-Host "  Mirror: $Mirror" }

  try {
    Invoke-WebRequest -Uri $BinUrl -OutFile $ZipPath -UseBasicParsing
    Invoke-WebRequest -Uri $SumUrl -OutFile $SumsPath -UseBasicParsing
  } catch {
    Write-Error "Download failed. If GitHub is slow/blocked, set `$env:SAGENT_MIRROR='https://gh-proxy.com' or HTTPS_PROXY and retry."
    exit 1
  }

  $ExpectedLine = Get-Content $SumsPath | Where-Object { $_ -match "(\s|\*)$([regex]::Escape($Asset))$" } | Select-Object -First 1
  if (-not $ExpectedLine) {
    throw "Checksum for $Asset not found in SHA256SUMS.txt."
  }
  $ExpectedSha = ($ExpectedLine.Trim() -split "\s+")[0].ToLowerInvariant()
  $ActualSha = (Get-FileHash -Path $ZipPath -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($ActualSha -ne $ExpectedSha) {
    throw "SHA256 mismatch for $Asset (expected $ExpectedSha, got $ActualSha)."
  }

  Expand-Archive -Path $ZipPath -DestinationPath $TmpDir -Force
  New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
  $TargetExe = Join-Path $InstallDir "sagent.exe"
  $OldExe = "$TargetExe.old"
  if (Test-Path $OldExe) {
    Remove-Item -Path $OldExe -Force -ErrorAction SilentlyContinue
  }
  if (Test-Path $TargetExe) {
    try {
      Move-Item -Path $TargetExe -Destination $OldExe -Force
    } catch {
      Write-Warning "Existing sagent.exe is busy; close running sagent windows if upgrade fails."
    }
  }
  Copy-Item -Path (Join-Path $TmpDir "sagent.exe") -Destination $TargetExe -Force
  if (Test-Path $OldExe) {
    Remove-Item -Path $OldExe -Force -ErrorAction SilentlyContinue
  }

  $UserPath = [Environment]::GetEnvironmentVariable("Path", "User")
  $PathParts = if ($UserPath) { $UserPath -split ";" } else { @() }
  if ($PathParts -notcontains $InstallDir) {
    $NewPath = if ($UserPath) { "$UserPath;$InstallDir" } else { $InstallDir }
    [Environment]::SetEnvironmentVariable("Path", $NewPath, "User")
    $env:Path = "$InstallDir;$env:Path"
    Write-Host "Added $InstallDir to your User PATH."
  }

  $Ver = & $TargetExe --version 2>$null
  Write-Host ""
  Write-Host "Installed $Ver -> $TargetExe (SHA256 verified)" -ForegroundColor Green
  Write-Host ""
  Write-Host "Get started in 5 seconds (no AI API key needed for audit or URL X-Ray):"
  Write-Host "  sagent audit --demo     # Preview full security & cost scorecard offline (zero creds)"
  Write-Host "  sagent audit            # 5-second zero-key audit on your real buckets"
  Write-Host "  sagent                  # Launch interactive TUI (built-in AI & S3/R2/OSS/COS/MinIO setup)"
  Write-Host "  sagent web              # Launch local Web Chat UI in your browser"
  Write-Host "  sagent mcp config       # Print Claude Code / Cursor / Codex MCP integration"
} finally {
  Remove-Item -Path $TmpDir -Recurse -Force -ErrorAction SilentlyContinue
}
