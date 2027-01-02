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

$Staged = $null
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
    throw "Download failed: $($_.Exception.Message) If GitHub is slow or blocked, set `$env:SAGENT_MIRROR='https://gh-proxy.com' or HTTPS_PROXY and retry."
  }

  $ExpectedLine = Get-Content $SumsPath | Where-Object { $_ -match "(\s|\*)$([regex]::Escape($Asset))$" } | Select-Object -First 1
  if (-not $ExpectedLine) {
    throw "Checksum for $Asset not found in SHA256SUMS.txt."
  }
  $ExpectedSha = ($ExpectedLine.Trim() -split "\s+")[0].ToLowerInvariant()
  # .NET instead of Get-FileHash and Expand-Archive: Windows PowerShell cannot load those when it was
  # started from PowerShell 7, because it inherits the module path.
  $Hash = [System.Security.Cryptography.SHA256]::Create().ComputeHash([System.IO.File]::ReadAllBytes($ZipPath))
  $ActualSha = [System.BitConverter]::ToString($Hash).Replace("-", "").ToLowerInvariant()
  if ($ActualSha -ne $ExpectedSha) {
    throw "SHA256 mismatch for $Asset (expected $ExpectedSha, got $ActualSha)."
  }

  Add-Type -AssemblyName System.IO.Compression.FileSystem
  [System.IO.Compression.ZipFile]::ExtractToDirectory($ZipPath, $TmpDir)
  New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
  $TargetExe = Join-Path $InstallDir "sagent.exe"
  $Staged = Join-Path $InstallDir ".sagent.new.$PID.exe"
  Copy-Item -Path (Join-Path $TmpDir "sagent.exe") -Destination $Staged -Force

  # Run the new binary before it replaces a working one.
  $Ver = $null
  $RunError = ""
  try {
    $Ver = & $Staged --version
    if ($LASTEXITCODE -ne 0) { $RunError = "exit code $LASTEXITCODE" } elseif (-not $Ver) { $RunError = "no version printed" }
  } catch {
    $RunError = $_.Exception.Message
  }
  if ($RunError) {
    throw "The downloaded sagent.exe does not run on this system ($RunError). Nothing was replaced."
  }

  # Windows cannot overwrite a running .exe but can rename it, so move the old one aside first.
  Get-ChildItem -Path $InstallDir -Filter "sagent.exe.old*" | Remove-Item -Force -ErrorAction SilentlyContinue
  $OldExe = "$TargetExe.old-$([System.Guid]::NewGuid().ToString('N'))"
  $HadOld = Test-Path $TargetExe
  if ($HadOld) { Move-Item -Path $TargetExe -Destination $OldExe }
  try {
    Move-Item -Path $Staged -Destination $TargetExe
  } catch {
    if ($HadOld) { Move-Item -Path $OldExe -Destination $TargetExe }
    throw
  }
  if ($HadOld) { Remove-Item -Path $OldExe -Force -ErrorAction SilentlyContinue }

  if ($env:SAGENT_NO_MODIFY_PATH -ne "1") {
    $EnvKey = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("Environment", $true)
    try {
      $RawUserPath = $EnvKey.GetValue("Path", "", [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
      $ValueKind = try { $EnvKey.GetValueKind("Path") } catch { [Microsoft.Win32.RegistryValueKind]::ExpandString }
      $PathParts = if ($RawUserPath) { $RawUserPath -split ";" | Where-Object { $_ } } else { @() }
      if ($PathParts -notcontains $InstallDir) {
        $NewPath = if ($RawUserPath) { "$RawUserPath;$InstallDir" } else { $InstallDir }
        $EnvKey.SetValue("Path", $NewPath, $ValueKind)
        $env:Path = "$InstallDir;$env:Path"
        Write-Host "Added $InstallDir to your User PATH."
      }
    } finally {
      if ($EnvKey) { $EnvKey.Close() }
    }
  }

  Write-Host ""
  Write-Host "Installed $Ver -> $TargetExe (SHA256 verified)" -ForegroundColor Green
  Write-Host ""
  Write-Host "Get started in 3 seconds (zero AI API key or cloud account required):"
  Write-Host "  sagent                  # Launch Modern Storage Workbench (auto-opens browser)"
  Write-Host "  sagent audit --demo     # Terminal security & cost audit scorecard"
  Write-Host "  sagent explain-url URL  # Offline Presigned URL 403 X-Ray"
  Write-Host "  sagent mcp config       # 1-line MCP setup for Claude Code / Cursor / Codex"
} finally {
  if ($Staged) { Remove-Item -Path $Staged -Force -ErrorAction SilentlyContinue }
  Remove-Item -Path $TmpDir -Recurse -Force -ErrorAction SilentlyContinue
}
