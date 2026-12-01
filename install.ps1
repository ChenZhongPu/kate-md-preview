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
#   KATE_MD_PREVIEW_UNINSTALL=1     Uninstall using the same install and bin directories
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
$DefaultBinDir = Join-Path $LocalAppData "kate-md-preview\bin"
$BinDir = if ($env:KATE_MD_PREVIEW_BIN_DIR) { $env:KATE_MD_PREVIEW_BIN_DIR } else { $DefaultBinDir }
$InstallDir = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($InstallDir)
$BinDir = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($BinDir)
$ShimMarker = "@rem kate-md-preview installer: " + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($InstallDir.ToUpperInvariant()))
$LegacyCli = Join-Path $InstallDir "app\node_modules\$PkgName\bin\cli.mjs"
$PathRecord = Join-Path $InstallDir ".kate-md-preview-path"
$ReleaseRoot = Join-Path $InstallDir "kate-md-preview-releases"
$RuntimeRoot = Join-Path $InstallDir "kate-md-preview-runtimes"
$OwnerFile = ".kate-md-preview-bin"
$ReleasePattern = '^release\.[0-9a-f]{32}$'
$RuntimePattern = '^node\.[0-9a-f]{32}$'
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
  $uri = [Uri]::new($Url, [UriKind]::Absolute)
  for ($redirects = 0; $redirects -le 5; $redirects++) {
    if ($uri.Scheme -ne "https") { throw "Refusing non-HTTPS download URL: $uri" }
    $request = [Net.WebRequest]::CreateHttp($uri)
    $request.AllowAutoRedirect = $false
    $request.Timeout = 180000
    $request.ReadWriteTimeout = 180000
    $response = $request.GetResponse()
    try {
      $status = [int]$response.StatusCode
      if ($status -in @(301, 302, 303, 307, 308)) {
        $location = $response.Headers["Location"]
        if (-not $location) { throw "Download redirect did not specify a destination: $uri" }
        $uri = [Uri]::new($uri, $location)
        continue
      }
      if ($status -ne 200) { throw "Unexpected download status $status for $uri" }
      $output = [IO.File]::Create($OutFile)
      try { $response.GetResponseStream().CopyTo($output) } finally { $output.Dispose() }
      return
    } finally {
      $response.Dispose()
    }
  }
  throw "Too many download redirects for $Url"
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
    $matchLine = Get-Content -LiteralPath $shasumsPath | Where-Object { $_.Trim() -match ("^[0-9a-fA-F]{64}\s+node-v[0-9.]+[a-zA-Z0-9.-]*" + [Regex]::Escape($suffix) + "$") } | Select-Object -First 1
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

    $runtimeParent = $RuntimeRoot
    $runtimeDir = Join-Path $runtimeParent ("node." + [Guid]::NewGuid().ToString("N"))
    $candidateNode = Join-Path $extractedRoot.FullName "node.exe"
    $candidateNpm = Join-Path $extractedRoot.FullName "npm.cmd"
    if (-not (Test-NodeUsable $candidateNode) -or -not (Test-Path -LiteralPath $candidateNpm -PathType Leaf)) {
      throw "Downloaded Node.js cannot run on this system or the archive is missing npm."
    }
    [IO.File]::WriteAllText((Join-Path $extractedRoot.FullName $OwnerFile), $BinDir)
    New-Item -ItemType Directory -Path $runtimeParent -Force | Out-Null
    Move-Item -LiteralPath $extractedRoot.FullName -Destination $runtimeDir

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
  $candidates = @(Join-Path $InstallDir "runtime\node")
  if (Test-Path -LiteralPath $RuntimeRoot -PathType Container) {
    $candidates += (Get-ChildItem -LiteralPath $RuntimeRoot -Directory -Filter "node.*").FullName
  }
  foreach ($candidate in $candidates) {
    if (-not $candidate) { continue }
    $owner = Join-Path $candidate $OwnerFile
    if ((Test-Path -LiteralPath $owner) -and [IO.File]::ReadAllText($owner) -ne $BinDir) { continue }
    $managedNode = Join-Path $candidate "node.exe"
    $managedNpm = Join-Path $candidate "npm.cmd"
    if ((Test-NodeUsable $managedNode) -and (Test-Path -LiteralPath $managedNpm -PathType Leaf)) {
      return @{ NodeExe = $managedNode; NpmCmd = $managedNpm }
    }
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

function Test-LegacyCliPath([string]$Candidate) {
  if ($Candidate -notmatch '^(?:[a-z]:[\\/]|[\\/]{2})') { return $false }
  try {
    # Windows can expose the same folder as both an 8.3 name and a long path.
    return [string]::Equals(
      [IO.Path]::GetFullPath($Candidate),
      [IO.Path]::GetFullPath($LegacyCli),
      [StringComparison]::OrdinalIgnoreCase
    )
  } catch {
    return $false
  }
}

function Test-OwnedShim([string]$ShimPath) {
  $item = Get-Item -LiteralPath $ShimPath -ErrorAction SilentlyContinue
  if (-not $item -or $item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    return $false
  }
  $content = [IO.File]::ReadAllText($item.FullName)
  if (($content -split '\r?\n') -contains $ShimMarker) { return $true }

  # Older installers did not include a marker. Recognize their launchers by
  # the command shape and the exact CLI destination for this installation.
  if ($ShimPath.EndsWith(".ps1", [StringComparison]::OrdinalIgnoreCase)) {
    if ($content -notmatch '\A& ''(?:[^''\r\n]|'''')+'' ''(?<cli>(?:[^''\r\n]|'''')+)'' @args\r?\nexit \$LASTEXITCODE(?:\r?\n)?\z') {
      return $false
    }
    return (Test-LegacyCliPath ($Matches.cli.Replace("''", "'")))
  }
  if (-not $content.StartsWith("@echo off") -or $content -notmatch '(?m)^"[^"\r\n]+" "(?<cli>(?:[^"%\r\n]|%%)+)" %\*\r?$') {
    return $false
  }
  return (Test-LegacyCliPath ($Matches.cli.Replace("%%", "%")))
}

function Assert-ShimTargets {
  foreach ($name in @("md-preview", "kate-md-preview")) {
    foreach ($extension in @("cmd", "ps1")) {
      $target = Join-Path $BinDir "$name.$extension"
      if ((Get-Item -LiteralPath $target -ErrorAction SilentlyContinue) -and -not (Test-OwnedShim $target)) {
        throw "Refusing to replace an existing command: $target"
      }
    }
  }
}

function Write-WindowsShims([string]$TargetBinDir, [string]$NodeExe, [string]$CliPath) {
  $escapedNodeCmd = $NodeExe.Replace("%", "%%")
  $escapedCliCmd = $CliPath.Replace("%", "%%")
  $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  $hasNonAscii = ($NodeExe -match "[^\x00-\x7f]") -or ($CliPath -match "[^\x00-\x7f]")

  $lines = @("@echo off", $ShimMarker, "setlocal DisableDelayedExpansion")
  if ($hasNonAscii) {
    $lines += @(
      'for /f "tokens=2 delims=:" %%a in (''chcp'') do set "_kmp_cp=%%a"',
      "chcp 65001 >nul 2>&1"
    )
  }
  $lines += ('"' + $escapedNodeCmd + '" "' + $escapedCliCmd + '" %*')
  $lines += 'set "_kmp_rc=%ERRORLEVEL%"'
  if ($hasNonAscii) { $lines += 'if defined _kmp_cp chcp %_kmp_cp% >nul 2>&1' }
  $lines += "exit /b %_kmp_rc%"
  $cmdContent = ($lines -join "`r`n") + "`r`n"

  foreach ($name in @("md-preview", "kate-md-preview")) {
    [IO.File]::WriteAllText((Join-Path $TargetBinDir "$name.cmd"), $cmdContent, $utf8NoBom)
  }
}

function Publish-WindowsShims([string]$StageDir) {
  Assert-ShimTargets
  $changes = @()
  try {
    foreach ($name in @("md-preview", "kate-md-preview")) {
      $filename = "$name.cmd"
      $target = Join-Path $BinDir $filename
      $staged = Join-Path $StageDir $filename
      $backup = Join-Path $StageDir "$filename.old"
      $hadTarget = Test-Path -LiteralPath $target
      $changes += @{ Target = $target; Backup = $backup; HadTarget = $hadTarget; Staged = $staged }
      if ($hadTarget) {
        [IO.File]::Replace($staged, $target, $backup)
      } else {
        [IO.File]::Move($staged, $target)
      }
    }
    foreach ($name in @("md-preview", "kate-md-preview")) {
      $filename = "$name.ps1"
      $target = Join-Path $BinDir $filename
      if (Test-Path -LiteralPath $target) {
        $backup = Join-Path $StageDir "$filename.old"
        $changes += @{ Target = $target; Backup = $backup; HadTarget = $true }
        [IO.File]::Move($target, $backup)
      }
    }
  } catch {
    $publishError = $_
    $rollbackFailed = $false
    foreach ($change in $changes) {
      try {
        if (Test-Path -LiteralPath $change.Backup) {
          [IO.File]::Copy($change.Backup, $change.Target, $true)
        } elseif ($change.HadTarget) {
          if (-not (Test-Path -LiteralPath $change.Target -PathType Leaf)) { $rollbackFailed = $true }
        } elseif (-not (Test-Path -LiteralPath $change.Staged) -and (Test-OwnedShim $change.Target)) {
          [IO.File]::Delete($change.Target)
        }
      } catch {
        $rollbackFailed = $true
      }
    }
    if ($rollbackFailed) { $publishError.Exception.Data["PreserveInstallerFiles"] = $true }
    throw $publishError
  }
}

function Add-UserPathEntry([string]$Entry) {
  $normalized = $Entry.TrimEnd("\")
  $currentUserPath = [Environment]::GetEnvironmentVariable("Path", "User")
  $parts = @($currentUserPath -split ";" | Where-Object { $_ -and $_.Trim() -ne "" })
  $exists = $false
  foreach ($p in $parts) {
    if ($p.TrimEnd("\").Equals($normalized, [System.StringComparison]::OrdinalIgnoreCase)) {
      $exists = $true
      break
    }
  }
  if (-not $exists) {
    $nextPath = ($parts + $Entry) -join ";"
    [Environment]::SetEnvironmentVariable("Path", $nextPath, "User")
    [IO.File]::AppendAllLines($PathRecord, [string[]]@($Entry))
    Write-Ok "Added $Entry to your user PATH"
  }
  if (-not (($env:Path -split ";") | Where-Object { $_.TrimEnd("\").Equals($normalized, [System.StringComparison]::OrdinalIgnoreCase) })) {
    $env:Path = "$Entry;$env:Path"
  }
}

function Invoke-InstalledCommand([string]$Command, [switch]$Required) {
  foreach ($name in @("md-preview", "kate-md-preview")) {
    $launcher = Join-Path $BinDir "$name.cmd"
    if (Test-OwnedShim $launcher) {
      $ErrorActionPreference = "Continue"
      & $launcher $Command
      if ($LASTEXITCODE -ne 0) { throw "$Command exited with code $LASTEXITCODE" }
      return
    }
  }
  if ($Required) { throw "No managed launcher was found" }
}

function Remove-UserPathEntry([bool]$HasManagedLauncher) {
  $entry = $BinDir.TrimEnd("\")
  $recorded = (Test-Path -LiteralPath $PathRecord -PathType Leaf) -and
    ([IO.File]::ReadAllLines($PathRecord) -contains $BinDir)
  $legacy = $HasManagedLauncher -and $BinDir -eq $DefaultBinDir -and (Test-Path -LiteralPath $LegacyCli -PathType Leaf)
  if (-not ($recorded -or $legacy)) { return }

  $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
  if ($userPath) {
    $remaining = ($userPath -split ";" | Where-Object { $_.TrimEnd("\") -ne $entry }) -join ";"
    if ($remaining -ne $userPath) {
      [Environment]::SetEnvironmentVariable("Path", $remaining, "User")
    }
  }
  $env:Path = ($env:Path -split ";" | Where-Object { $_.TrimEnd("\") -ne $entry }) -join ";"
  if ($recorded) {
    $otherEntries = @([IO.File]::ReadAllLines($PathRecord) | Where-Object { $_ -ne $BinDir })
    if ($otherEntries.Count -eq 0) {
      [IO.File]::Delete($PathRecord)
    } else {
      [IO.File]::WriteAllLines($PathRecord, [string[]]$otherEntries)
    }
  }
}

function Get-OwnedDirectories([string]$Root, [string]$Pattern) {
  $rootEntry = Get-Item -LiteralPath $Root -ErrorAction SilentlyContinue
  if (-not $rootEntry -or -not $rootEntry.PSIsContainer -or ($rootEntry.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return }
  foreach ($directory in (Get-ChildItem -LiteralPath $Root -Directory)) {
    if ($directory.Name -notmatch $Pattern -or ($directory.Attributes -band [IO.FileAttributes]::ReparsePoint)) { continue }
    $owner = Join-Path $directory.FullName $OwnerFile
    if ((Test-Path -LiteralPath $owner -PathType Leaf) -and [IO.File]::ReadAllText($owner) -eq $BinDir) {
      $directory
    }
  }
}

function Get-MenuContents {
  $menuDir = Join-Path $LocalAppData $PkgName
  if ((Test-Path -LiteralPath (Join-Path $menuDir "kate-md-preview.exe") -PathType Leaf) -and
      -not (Test-Path -LiteralPath (Join-Path $menuDir "launcher.json") -PathType Leaf)) {
    throw "Explorer launcher metadata is missing"
  }
  foreach ($name in @("launcher.json", "launch.js", "launch.vbs")) {
    $file = Join-Path $menuDir $name
    if (Test-Path -LiteralPath $file -PathType Leaf) { [IO.File]::ReadAllText($file) }
  }
}

function Remove-ManagedDirectory([string]$Directory) {
  try { Remove-Item -LiteralPath $Directory -Recurse -Force } catch {
    Write-Warn "Could not remove $Directory : $($_.Exception.Message)"
  }
}

function Remove-OldReleases([string]$CurrentRelease) {
  $references = @(Get-MenuContents)
  foreach ($stage in (Get-ChildItem -LiteralPath $BinDir -Directory -Force -Filter ".kate-md-preview-shims.*")) {
    if ($stage.Attributes -band [IO.FileAttributes]::ReparsePoint) { continue }
    foreach ($backup in (Get-ChildItem -LiteralPath $stage.FullName -File -Filter "*.old")) {
      $references += [IO.File]::ReadAllText($backup.FullName)
    }
  }
  foreach ($release in (Get-OwnedDirectories $ReleaseRoot $ReleasePattern)) {
    if ($release.FullName -ne $CurrentRelease -and -not ($references -like "*$($release.Name)*")) {
      Remove-ManagedDirectory $release.FullName
    }
  }
}

function Uninstall-OwnedMenu($Launchers, $OwnedReleases) {
  $menu = @(Get-MenuContents)
  if (-not $menu.Count) { return }
  $knownTargets = @($OwnedReleases | ForEach-Object { $_.Name })
  foreach ($launcher in $Launchers) {
    $text = [IO.File]::ReadAllText($launcher)
    $knownTargets += @([Regex]::Matches($text, 'release\.[a-fA-F0-9]{32}') | ForEach-Object { $_.Value })
    if ($text.IndexOf($LegacyCli, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
      $knownTargets += @($LegacyCli, $LegacyCli.Replace("\", "\\"))
    }
  }
  $foreignMenu = @($menu | Where-Object {
    $content = $_
    -not ($knownTargets | Where-Object { $content.IndexOf($_, [StringComparison]::OrdinalIgnoreCase) -ge 0 })
  })
  if ($foreignMenu.Count) {
    Write-Warn "Kept Explorer menu registrations with unverified ownership."
  } else {
    Invoke-InstalledCommand "uninstall-menu" -Required
  }
}

function Uninstall-Preview {
  $ownedReleases = @(Get-OwnedDirectories $ReleaseRoot $ReleasePattern)
  $launchers = @(foreach ($name in @("md-preview", "kate-md-preview")) {
    foreach ($extension in @("cmd", "ps1")) {
      $target = Join-Path $BinDir "$name.$extension"
      if (Test-OwnedShim $target) { $target }
    }
  })
  if ($launchers.Count) {
    try { Invoke-InstalledCommand "--stop" -Required } catch { Write-Warn "Could not stop the preview daemon: $($_.Exception.Message)" }
  }
  try { Uninstall-OwnedMenu $launchers $ownedReleases } catch {
    Write-Warn "Could not unregister the Explorer menu: $($_.Exception.Message)"
  }
  try { Remove-UserPathEntry ($launchers.Count -gt 0) } catch { Write-Warn "Could not remove the user PATH entry: $($_.Exception.Message)" }

  foreach ($launcher in $launchers) {
    try { [IO.File]::Delete($launcher) } catch { Write-Warn "Could not remove $launcher : $($_.Exception.Message)" }
  }
  foreach ($directory in ($ownedReleases + @(Get-OwnedDirectories $RuntimeRoot $RuntimePattern))) {
    Remove-ManagedDirectory $directory.FullName
  }
  Write-Ok "Standalone cleanup finished. Preview security settings were preserved."
}

function Install-Preview {
  Assert-ShimTargets
  $arch = Get-WindowsArch
  Write-Host "* Installing $PkgName (win/$arch)" -ForegroundColor Cyan

  $runtime = Resolve-Runtime $arch
  $NodeExe = $runtime.NodeExe
  $NpmCmd = $runtime.NpmCmd
  $nodeVer = & $NodeExe -v | Select-Object -First 1 -Wait
  if ($LASTEXITCODE -ne 0 -or -not $nodeVer) { throw "Could not run the selected Node.js runtime." }
  Write-Step "Using Node.js $nodeVer ($NodeExe)"

  $AppDir = Join-Path $ReleaseRoot ("release." + [Guid]::NewGuid().ToString("N"))
  $StageDir = Join-Path $BinDir (".kate-md-preview-shims." + [Guid]::NewGuid().ToString("N"))
  $published = $false
  $keepFiles = $false
  try {
    New-Item -ItemType Directory -Path $AppDir -Force | Out-Null
    $appPkgJson = Join-Path $AppDir "package.json"
    [IO.File]::WriteAllText($appPkgJson, '{"private":true}', [Text.Encoding]::ASCII)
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
    if ($npmExit -ne 0) { throw "npm install exited with code $npmExit" }

    $CliPath = Join-Path $AppDir "node_modules\$PkgName\bin\cli.mjs"
    if (-not (Test-Path -LiteralPath $CliPath -PathType Leaf)) {
      throw "Installation failed: CLI entry not found at $CliPath"
    }
    $installedVer = & $NodeExe $CliPath --version | Select-Object -First 1 -Wait
    if ($LASTEXITCODE -ne 0 -or -not $installedVer) { throw "Could not verify the installed CLI." }

    New-Item -ItemType Directory -Path $StageDir | Out-Null
    Write-WindowsShims -TargetBinDir $StageDir -NodeExe $NodeExe -CliPath $CliPath
    $daemonStopped = $true
    try { Invoke-InstalledCommand "--stop" } catch {
      $daemonStopped = $false
      Write-Warn "The running preview daemon could not be stopped."
    }
    [IO.File]::WriteAllText((Join-Path $AppDir $OwnerFile), $BinDir)
    Publish-WindowsShims $StageDir
    $published = $true
    if ($daemonStopped) {
      try { Remove-OldReleases $AppDir } catch { Write-Warn "Could not prune old releases: $($_.Exception.Message)" }
    }
  } catch {
    $keepFiles = $_.Exception.Data.Contains("PreserveInstallerFiles")
    if ($keepFiles) { Write-Warn "Launcher recovery was incomplete. Kept backups in $StageDir and release files in $AppDir." }
    throw
  } finally {
    if (-not $keepFiles -and (Test-Path -LiteralPath $StageDir)) {
      Remove-Item -LiteralPath $StageDir -Recurse -Force -ErrorAction SilentlyContinue
    }
    if (-not $keepFiles -and -not $published -and (Test-Path -LiteralPath $AppDir)) {
      Remove-Item -LiteralPath $AppDir -Recurse -Force -ErrorAction SilentlyContinue
    }
  }

  if (-not $NoModifyPath) {
    try { Add-UserPathEntry $BinDir } catch { Write-Warn "Could not update user PATH. Use the full path to the launcher." }
  }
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
      if ($LASTEXITCODE -ne 0) { Write-Warn "Menu registration failed. Retry with md-preview.cmd install-menu." }
    } catch {
      Write-Warn "Menu registration failed. Retry with md-preview.cmd install-menu."
    } finally {
      $ErrorActionPreference = $prevMenuEap
    }
  }
  Write-Host ""
  Write-Ok "Ready! Try: md-preview --app README.md"
  Write-Host "  (Open a new terminal if 'md-preview' is not yet recognized in existing shells.)"
}

New-Item -ItemType Directory -Path $BinDir, $InstallDir -Force | Out-Null
$lockFile = Join-Path $BinDir ".kate-md-preview-install.lock"
$installLock = [IO.FileStream]::new(
  $lockFile, [IO.FileMode]::CreateNew, [IO.FileAccess]::ReadWrite,
  [IO.FileShare]::None, 4096, [IO.FileOptions]::DeleteOnClose
)
$rootLock = $null
try {
  $rootLock = [IO.FileStream]::new(
    (Join-Path $InstallDir ".kate-md-preview-root.lock"), [IO.FileMode]::CreateNew, [IO.FileAccess]::ReadWrite,
    [IO.FileShare]::None, 4096, [IO.FileOptions]::DeleteOnClose
  )
  if ($env:KATE_MD_PREVIEW_UNINSTALL -eq "1") {
    Uninstall-Preview
  } else {
    Install-Preview
  }
} finally {
  if ($rootLock) { $rootLock.Dispose() }
  $installLock.Dispose()
}
