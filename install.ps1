# kate-md-preview installer for Windows (PowerShell 5.1+ and PowerShell 7+)
# Usage:
#   powershell -ExecutionPolicy ByPass -c "irm https://raw.githubusercontent.com/ChenZhongPu/kate-md-preview/main/install.ps1 | iex"
#
# Environment variables:
#   KATE_MD_PREVIEW_VERSION          Package version/tag to install (default: latest)
#   KATE_MD_PREVIEW_INSTALL_DIR      Install root (default: $env:LOCALAPPDATA\kate-md-preview\install)
#   KATE_MD_PREVIEW_BIN_DIR          Bin shim dir (default: $env:LOCALAPPDATA\kate-md-preview\bin)
#   KATE_MD_PREVIEW_NO_MENU=1        Skip Windows right-click / Open With menu registration
#   KATE_MD_PREVIEW_BROWSER=1        Configure right-click menu to use default browser tab
#   KATE_MD_PREVIEW_NO_MODIFY_PATH=1 Skip adding bin dir to user PATH
#   NODEJS_ORG_MIRROR                Node.js download mirror (default: https://nodejs.org/dist)

$ErrorActionPreference = "Stop"
# Suppress progress bar overhead in Windows PowerShell 5.1 (dramatically speeds up downloads/extracts)
$ProgressPreference = "SilentlyContinue"

try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch {
  # PowerShell 7+ manages TLS automatically
}

$PkgName = "kate-md-preview"
$PkgVersion = if ($env:KATE_MD_PREVIEW_VERSION) { $env:KATE_MD_PREVIEW_VERSION } else { "latest" }
$PkgSpec = $env:KATE_MD_PREVIEW_PACKAGE_SPEC
$LocalAppData = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { Join-Path $HOME "AppData\Local" }
$InstallDir = if ($env:KATE_MD_PREVIEW_INSTALL_DIR) { $env:KATE_MD_PREVIEW_INSTALL_DIR } else { Join-Path $LocalAppData "kate-md-preview\install" }
$BinDir = if ($env:KATE_MD_PREVIEW_BIN_DIR) { $env:KATE_MD_PREVIEW_BIN_DIR } else { Join-Path $LocalAppData "kate-md-preview\bin" }
$NodeMirror = if ($env:NODEJS_ORG_MIRROR) { $env:NODEJS_ORG_MIRROR.TrimEnd("/") } else { "https://nodejs.org/dist" }
$NodeRelease = if ($env:KATE_MD_PREVIEW_NODE_VERSION) { $env:KATE_MD_PREVIEW_NODE_VERSION } else { "latest-v22.x" }
$NoMenu = ($env:KATE_MD_PREVIEW_NO_MENU -eq "1")
$UseBrowser = ($env:KATE_MD_PREVIEW_BROWSER -eq "1")
$NoModifyPath = ($env:KATE_MD_PREVIEW_NO_MODIFY_PATH -eq "1")

function Write-Step($Message) {
  Write-Host "> $Message" -ForegroundColor Cyan
}

function Write-Ok($Message) {
  Write-Host "+ $Message" -ForegroundColor Green
}

function Write-Warn($Message) {
  Write-Host "! $Message" -ForegroundColor Yellow
}

function Get-WindowsArch {
  try {
    $osArch = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString().ToLowerInvariant()
    if ($osArch -eq "arm64") { return "arm64" }
    if ($osArch -eq "x64") { return "x64" }
  } catch {
    # Fallback for older .NET runtimes
  }
  $raw = "$($env:PROCESSOR_ARCHITECTURE)$($env:PROCESSOR_ARCHITEW6432)".ToUpperInvariant()
  if ($raw -match "ARM64") { return "arm64" }
  return "x64"
}

function Test-NodeUsable([string]$NodeExe) {
  if (-not $NodeExe -or -not (Test-Path -LiteralPath $NodeExe -PathType Leaf)) {
    return $false
  }
  try {
    $majorText = & $NodeExe -p "Number(process.versions.node.split('.')[0])" 2>$null
    $major = 0
    if ([int]::TryParse(($majorText | Select-Object -First 1), [ref]$major) -and $major -ge 20) {
      return $true
    }
  } catch {
    return $false
  }
  return $false
}

function Resolve-StableNodeExe([string]$NodeExe) {
  $realNode = $NodeExe
  try {
    $resolved = & $NodeExe -e "console.log(require('fs').realpathSync(process.execPath))" 2>$null
    if ($resolved) { $realNode = ($resolved | Select-Object -First 1).Trim() }
  } catch {
    # Keep original path
  }

  # Normalize Volta shim if present
  if ($realNode -match "\\\.volta\\") {
    $voltaNode = Join-Path $HOME ".volta\bin\node.exe"
    if (Test-Path -LiteralPath $voltaNode -PathType Leaf) {
      return $voltaNode
    }
  }
  return $realNode
}

function Find-NpmForNode([string]$NodeExe) {
  $nodeDir = Split-Path -Parent $NodeExe
  $sibling = Join-Path $nodeDir "npm.cmd"
  if (Test-Path -LiteralPath $sibling -PathType Leaf) {
    return $sibling
  }
  $cmd = Get-Command npm.cmd -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  return $null
}

function Invoke-WebDownload([string]$Url, [string]$OutFile) {
  if (-not $Url.StartsWith("https://", [System.StringComparison]::OrdinalIgnoreCase)) {
    throw "Refusing non-HTTPS download URL: $Url"
  }
  # PowerShell 5.1 requires -UseBasicParsing; PowerShell 7+ ignores it cleanly
  Invoke-WebRequest -Uri $Url -OutFile $OutFile -UseBasicParsing
}

function Install-PortableNode([string]$Arch) {
  $tmpRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("kate-md-preview-install-" + [System.Guid]::NewGuid().ToString("N"))
  New-Item -ItemType Directory -Path $tmpRoot -Force | Out-Null
  try {
    $shasumsUrl = "$NodeMirror/$NodeRelease/SHASUMS256.txt"
    $shasumsPath = Join-Path $tmpRoot "SHASUMS256.txt"
    Write-Step "Node.js >= 20 not found; downloading portable Node.js LTS (win-$Arch)..."
    Invoke-WebDownload -Url $shasumsUrl -OutFile $shasumsPath

    $suffix = "-win-$Arch.zip"
    $matchLine = Get-Content -LiteralPath $shasumsPath | Where-Object { $_.Trim() -match ("^([0-9a-fA-F]{64})\s+(\S+" + [Regex]::Escape($suffix) + ")$") } | Select-Object -First 1
    if (-not $matchLine) {
      throw "Could not find Node.js archive matching *$suffix in $shasumsUrl"
    }
    $parts = $matchLine.Trim() -split "\s+"
    $expectedHash = $parts[0].ToLowerInvariant()
    $archiveName = $parts[1]
    $archiveUrl = "$NodeMirror/$NodeRelease/$archiveName"
    $archivePath = Join-Path $tmpRoot $archiveName

    Invoke-WebDownload -Url $archiveUrl -OutFile $archivePath
    $actualHash = (Get-FileHash -LiteralPath $archivePath -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actualHash -ne $expectedHash) {
      throw "SHA-256 checksum mismatch for $archiveName (expected $expectedHash, got $actualHash)"
    }

    $extractDir = Join-Path $tmpRoot "extract"
    Expand-Archive -LiteralPath $archivePath -DestinationPath $extractDir -Force
    $extractedRoot = Get-ChildItem -LiteralPath $extractDir -Directory | Select-Object -First 1
    if (-not $extractedRoot -or -not (Test-Path -LiteralPath (Join-Path $extractedRoot.FullName "node.exe") -PathType Leaf)) {
      throw "Unexpected Node.js archive layout in $archiveName"
    }

    $runtimeParent = Join-Path $InstallDir "runtime"
    $runtimeDir = Join-Path $runtimeParent "node"
    $stagedDir = Join-Path $runtimeParent (".node.new." + $PID)
    New-Item -ItemType Directory -Path $runtimeParent -Force | Out-Null
    if (Test-Path -LiteralPath $stagedDir) { Remove-Item -LiteralPath $stagedDir -Recurse -Force }
    Move-Item -LiteralPath $extractedRoot.FullName -Destination $stagedDir
    if (Test-Path -LiteralPath $runtimeDir) { Remove-Item -LiteralPath $runtimeDir -Recurse -Force }
    Move-Item -LiteralPath $stagedDir -Destination $runtimeDir

    $nodeExe = Join-Path $runtimeDir "node.exe"
    $npmCmd = Join-Path $runtimeDir "npm.cmd"
    $ver = (& $nodeExe -v) | Select-Object -First 1
    Write-Ok "Installed isolated Node.js $ver to $runtimeDir"
    return @{ NodeExe = $nodeExe; NpmCmd = $npmCmd }
  } finally {
    if (Test-Path -LiteralPath $tmpRoot) {
      Remove-Item -LiteralPath $tmpRoot -Recurse -Force -ErrorAction SilentlyContinue
    }
  }
}

function Resolve-Runtime([string]$Arch) {
  $managedNode = Join-Path $InstallDir "runtime\node\node.exe"
  $managedNpm = Join-Path $InstallDir "runtime\node\npm.cmd"
  if ((Test-NodeUsable $managedNode) -and (Test-Path -LiteralPath $managedNpm -PathType Leaf)) {
    return @{ NodeExe = $managedNode; NpmCmd = $managedNpm }
  }

  if ($env:KATE_MD_PREVIEW_FORCE_PORTABLE_NODE -ne "1") {
    $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
    if (-not $cmd) { $cmd = Get-Command node -ErrorAction SilentlyContinue }
    if ($cmd -and (Test-NodeUsable $cmd.Source)) {
      $stable = Resolve-StableNodeExe $cmd.Source
      if (Test-NodeUsable $stable) {
        $npm = Find-NpmForNode $stable
        if (-not $npm) { $npm = Find-NpmForNode $cmd.Source }
        if ($npm) {
          return @{ NodeExe = $stable; NpmCmd = $npm }
        }
      }
    }
  }

  return Install-PortableNode $Arch
}

function Write-WindowsShims([string]$TargetBinDir, [string]$NodeExe, [string]$CliPath) {
  New-Item -ItemType Directory -Path $TargetBinDir -Force | Out-Null
  $escapedNodePs = $NodeExe.Replace("'", "''")
  $escapedCliPs = $CliPath.Replace("'", "''")
  $escapedNodeCmd = $NodeExe.Replace("%", "%%")
  $escapedCliCmd = $CliPath.Replace("%", "%%")
  $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  $utf8Bom = New-Object System.Text.UTF8Encoding($true)
  $hasNonAscii = ($NodeExe -match "[^\x00-\x7f]") -or ($CliPath -match "[^\x00-\x7f]")

  foreach ($name in @("md-preview", "kate-md-preview")) {
    if ($hasNonAscii) {
      $cmdContent = "@echo off`r`nsetlocal`r`nfor /f `"tokens=2 delims=:`" %%a in ('chcp') do set `"_kmp_cp=%%a`"`r`nchcp 65001 >nul 2>&1`r`n`"$escapedNodeCmd`" `"$escapedCliCmd`" %*`r`nset `"_kmp_rc=%ERRORLEVEL%`"`r`nif defined _kmp_cp chcp %_kmp_cp% >nul 2>&1`r`nexit /b %_kmp_rc%`r`n"
    } else {
      $cmdContent = "@echo off`r`n`"$escapedNodeCmd`" `"$escapedCliCmd`" %*`r`n"
    }
    $ps1Content = "& '$escapedNodePs' '$escapedCliPs' @args`r`nexit `$LASTEXITCODE`r`n"
    [System.IO.File]::WriteAllText((Join-Path $TargetBinDir "$name.cmd"), $cmdContent, $utf8NoBom)
    [System.IO.File]::WriteAllText((Join-Path $TargetBinDir "$name.ps1"), $ps1Content, $utf8Bom)
  }
}

function Add-UserPathEntry([string]$Entry) {
  $normalized = $Entry.TrimEnd("\")
  $currentUserPath = [Environment]::GetEnvironmentVariable("Path", "User")
  $parts = @()
  if ($currentUserPath) {
    $parts = $currentUserPath -split ";" | Where-Object { $_ -and $_.Trim() -ne "" }
  }
  $exists = $false
  foreach ($p in $parts) {
    if ($p.TrimEnd("\").Equals($normalized, [System.StringComparison]::OrdinalIgnoreCase)) {
      $exists = $true
      break
    }
  }
  if (-not $exists) {
    $nextPath = if ($parts.Count -gt 0) { ($parts + $Entry) -join ";" } else { $Entry }
    [Environment]::SetEnvironmentVariable("Path", $nextPath, "User")
    Write-Ok "Added $Entry to your user PATH"
  }
  if (-not (($env:Path -split ";") | Where-Object { $_.TrimEnd("\").Equals($normalized, [System.StringComparison]::OrdinalIgnoreCase) })) {
    $env:Path = "$Entry;$env:Path"
  }
}

$arch = Get-WindowsArch
Write-Host "* Installing $PkgName (win/$arch)" -ForegroundColor Cyan

# Best-effort stop any running daemon before upgrading files on Windows
$existingCli = Join-Path $InstallDir "app\node_modules\$PkgName\bin\cli.mjs"
$existingNode = Join-Path $InstallDir "runtime\node\node.exe"
if ((Test-Path -LiteralPath $existingCli -PathType Leaf) -and (Test-Path -LiteralPath $existingNode -PathType Leaf)) {
  try {
    $prevEapStop = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    $null = & $existingNode $existingCli --stop 2>$null
  } catch {
    # ignore
  } finally {
    $ErrorActionPreference = $prevEapStop
  }
}

$runtime = Resolve-Runtime $arch
$NodeExe = $runtime.NodeExe
$NpmCmd = $runtime.NpmCmd
$nodeVer = (& $NodeExe -v) | Select-Object -First 1
Write-Step "Using Node.js $nodeVer ($NodeExe)"

$AppDir = Join-Path $InstallDir "app"
New-Item -ItemType Directory -Path $AppDir -Force | Out-Null
$appPkgJson = Join-Path $AppDir "package.json"
if (-not (Test-Path -LiteralPath $appPkgJson -PathType Leaf)) {
  [System.IO.File]::WriteAllText($appPkgJson, "{`"private`":true}`n", [System.Text.Encoding]::ASCII)
}
$staleLock = Join-Path $AppDir "package-lock.json"
if (Test-Path -LiteralPath $staleLock -PathType Leaf) {
  Remove-Item -LiteralPath $staleLock -Force
}

$installTarget = if ($PkgSpec) { $PkgSpec } else { "$PkgName@$PkgVersion" }
Write-Step "Installing $installTarget into $AppDir..."

$nodeDir = Split-Path -Parent $NodeExe
$prevPath = $env:Path
$prevEap = $ErrorActionPreference
$env:Path = "$nodeDir;$env:Path"
$ErrorActionPreference = "Continue"
try {
  $null = & $NpmCmd install --prefix $AppDir --omit=dev --no-audit --no-fund --no-save --package-lock=false $installTarget
  $npmExit = $LASTEXITCODE
} finally {
  $ErrorActionPreference = $prevEap
  $env:Path = $prevPath
}
if ($npmExit -ne 0) {
  throw "npm install exited with code $npmExit"
}

$CliPath = Join-Path $AppDir "node_modules\$PkgName\bin\cli.mjs"
if (-not (Test-Path -LiteralPath $CliPath -PathType Leaf)) {
  throw "Installation failed: CLI entry not found at $CliPath"
}

Write-WindowsShims -TargetBinDir $BinDir -NodeExe $NodeExe -CliPath $CliPath
if (-not $NoModifyPath) {
  Add-UserPathEntry $BinDir
}

$installedVer = (& $NodeExe $CliPath --version) | Select-Object -First 1
Write-Ok "Installed $PkgName v$installedVer"
Write-Host "  $BinDir\md-preview.cmd"
Write-Host "  $BinDir\kate-md-preview.cmd"

if (-not $NoMenu) {
  Write-Step "Registering Windows right-click menu (Open With)..."
  $menuArgs = @($CliPath, "install-menu")
  if ($UseBrowser) { $menuArgs += "--browser" }
  $prevMenuEap = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    & $NodeExe @menuArgs
    $menuExit = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $prevMenuEap
  }
  if ($menuExit -ne 0) {
    throw "install-menu exited with code $menuExit"
  }
}

Write-Host ""
Write-Ok "Ready! Try: md-preview --app README.md"
Write-Host "  (Open a new terminal if 'md-preview' is not yet recognized in existing shells.)"
