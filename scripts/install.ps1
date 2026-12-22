# Installs or updates Nako on Windows from a published release. Running it again updates in place.
#   iex (irm https://nako.bot/install.ps1)                                    stable
#   & ([scriptblock]::Create((irm https://nako.bot/install.ps1))) -Nightly    nightly (every merge to develop)
# -Check prints the channel's newest version and changes nothing.
param([switch]$Nightly, [switch]$Stable, [switch]$Check)
$ErrorActionPreference = "Stop"

function Say($Message) { Write-Host "nako: $Message" }

# The channel comes from the flag, then NAKO_CHANNEL, then the one this machine was installed with.
$Config = Join-Path $HOME ".config\nako"
$EnvFile = Join-Path $Config "gateway.env"
$Channel = $env:NAKO_CHANNEL
if (-not $Channel -and (Test-Path $EnvFile)) {
  $Saved = Select-String -Path $EnvFile -Pattern '^NAKO_CHANNEL=(.+)$' | Select-Object -First 1
  if ($Saved) { $Channel = $Saved.Matches[0].Groups[1].Value }
}
if ($Nightly) { $Channel = "nightly" } elseif ($Stable) { $Channel = "stable" }
if (-not $Channel) { $Channel = "stable" }

$Releases = "https://github.com/QuillDev/nako/releases"
switch ($Channel) {
  "nightly" { $Url = "$Releases/download/nightly/install.sh" }
  "stable" { $Url = "$Releases/latest/download/install.sh" }
  default { throw "unknown channel $Channel (use -Stable or -Nightly)" }
}

if (-not (Get-Command tar -ErrorAction SilentlyContinue)) { throw "tar is required. Install it and try again." }
function Find-Bun {
  $Cmd = Get-Command bun -ErrorAction SilentlyContinue
  if ($Cmd) { return $Cmd.Source }
  $Fallback = Join-Path $HOME ".bun\bin\bun.exe"
  if (Test-Path $Fallback) { return $Fallback }
  return $null
}
$Bun = Find-Bun
if (-not $Bun) {
  Say "installing bun..."
  Invoke-RestMethod https://bun.sh/install.ps1 | Invoke-Expression
  $Bun = Find-Bun
  if (-not $Bun) { throw "bun installed but could not be located." }
}

# The release's install.sh names its version, tag and archive checksum.
$Installer = Invoke-RestMethod $Url
function Field($Name) {
  $Match = [regex]::Match($Installer, "(?m)^$Name=(.+)$")
  if (-not $Match.Success) { throw "couldn't read the $Channel release" }
  return $Match.Groups[1].Value.Trim()
}
$Version = Field "version"
if ($Check) { Write-Output $Version; exit 0 }
$Tag = Field "tag"
$Sha = Field "sha"

$Root = Join-Path $env:LOCALAPPDATA "nako"
$Dest = Join-Path $Root "releases\$Version"
if (Test-Path $Dest) {
  Say "$Version ($Channel) is already installed"
} else {
  Say "installing $Version ($Channel)..."
  $Stage = Join-Path $Root "releases\.install-$([guid]::NewGuid().ToString('N'))"
  New-Item -ItemType Directory -Path (Join-Path $Stage "app") -Force | Out-Null
  try {
    $Archive = Join-Path $Stage "release.tar.gz"
    Invoke-WebRequest "$Releases/download/$Tag/nako-$Version.tar.gz" -OutFile $Archive -UseBasicParsing
    if ((Get-FileHash $Archive -Algorithm SHA256).Hash.ToLower() -ne $Sha) { throw "checksum mismatch for nako-$Version.tar.gz" }
    & tar -xzf $Archive -C (Join-Path $Stage "app")
    if ($LASTEXITCODE -ne 0) { throw "couldn't unpack nako-$Version.tar.gz" }
    Push-Location (Join-Path $Stage "app\agent")
    try {
      & $Bun install --frozen-lockfile --production
      if ($LASTEXITCODE -ne 0) { throw "bun install failed" }
    } finally { Pop-Location }
    Push-Location (Join-Path $Stage "app\portal\server")
    try {
      & $Bun install --frozen-lockfile --production
      if ($LASTEXITCODE -ne 0) { throw "bun install failed" }
    } finally { Pop-Location }
    Move-Item (Join-Path $Stage "app") $Dest
    Set-Content -Path (Join-Path $Dest "VERSION") -Value $Version -Encoding Ascii
  } catch {
    if (Test-Path $Dest) { Remove-Item -Recurse -Force $Dest }
    throw
  } finally {
    Remove-Item -Recurse -Force $Stage -ErrorAction SilentlyContinue
  }
}

New-Item -ItemType Directory -Path $Config -Force | Out-Null
$Lines = @()
if (Test-Path $EnvFile) { $Lines = @(Get-Content $EnvFile | Where-Object { $_ -notmatch '^NAKO_CHANNEL=' }) }
Set-Content -Path $EnvFile -Value ($Lines + "NAKO_CHANNEL=$Channel") -Encoding Ascii

# `current` is a junction, so the CLI always runs the selected release.
$Current = Join-Path $Root "current"
$Old = $null
if (Test-Path $Current) { $Old = (Get-Item $Current).Target | Select-Object -First 1 }
function Point($Link, $Target) {
  if (Test-Path $Link) { (Get-Item $Link).Delete() }
  New-Item -ItemType Junction -Path $Link -Target $Target | Out-Null
}
if ($Old -ne $Dest) { Point $Current $Dest }

$BinDir = if ($env:NAKO_BIN_DIR) { $env:NAKO_BIN_DIR } else { Join-Path $HOME ".local\bin" }
New-Item -ItemType Directory -Path $BinDir -Force | Out-Null
$Entry = Join-Path $Current "agent\bin\nako-bun.ts"
# An unrelated `nako` already at this path is left alone.
$Shim = Join-Path $BinDir "nako.cmd"
if (-not (Test-Path $Shim) -or (Select-String -Path $Shim -Pattern "nako release shim" -Quiet)) {
  Set-Content -Path $Shim -Value "@echo off`r`nrem nako release shim`r`n`"$Bun`" `"$Entry`" %*" -Encoding Ascii
  # PowerShell would pick a nako.ps1 over nako.cmd, and a fresh Windows blocks running .ps1 files.
  $PsShim = Join-Path $BinDir "nako.ps1"
  if ((Test-Path $PsShim) -and (Select-String -Path $PsShim -Pattern "nako release shim" -Quiet)) { Remove-Item $PsShim }
} else {
  Say "left the existing $Shim alone"
}
$UserPath = [Environment]::GetEnvironmentVariable("Path", "User")
$Parts = if ($UserPath) { $UserPath -split ";" } else { @() }
if (-not ($Parts -contains $BinDir)) {
  $NewPath = if ($UserPath) { "$UserPath;$BinDir" } else { $BinDir }
  [Environment]::SetEnvironmentVariable("Path", $NewPath, "User")
  $env:Path = "$env:Path;$BinDir"
  Say "added $BinDir to your user PATH (open a new terminal if 'nako' isn't found)"
}

function Load-Env {
  if (-not (Test-Path $EnvFile)) { return }
  foreach ($Line in Get-Content $EnvFile) {
    if ($Line -match '^([A-Za-z_][A-Za-z0-9_]*)=(.*)$') { Set-Item "env:$($Matches[1])" $Matches[2] }
  }
}
function Refused {
  Point $Current $Old
  throw "$Version refused the handoff; still on $(Split-Path $Old -Leaf)"
}

# A first install runs the portal for this machine only, at http://localhost:8797.
$PortalData = Join-Path $HOME ".nako\nako-portal"
$PortalConfig = Join-Path $PortalData "server.json"
$SetupLink = Join-Path $PortalData "setup-link"
$PortalNew = -not (Test-Path $PortalConfig)
if ($PortalNew) {
  New-Item -ItemType Directory -Path $PortalData -Force | Out-Null
  Remove-Item $SetupLink -ErrorAction SilentlyContinue
  $Token = Join-Path $PortalData "local-token"
  if (-not (Test-Path $Token)) {
    $Bytes = New-Object byte[] 32
    [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($Bytes)
    [IO.File]::WriteAllText($Token, (($Bytes | ForEach-Object { $_.ToString("x2") }) -join ""))
  }
  [IO.File]::WriteAllText((Join-Path $PortalData "local-url"), "http://127.0.0.1:8798")
  $Settings = [ordered]@{ data = $PortalData; home = (Join-Path $HOME ".nako-bun"); origin = "http://localhost:8797"; port = 8797; contact = "mailto:owner@localhost"; code = "local" }
  if ($env:NAKO_BUN_HOME) { $Settings.home = $env:NAKO_BUN_HOME }
  # Without a byte order mark: the portal's JSON reader rejects one.
  [IO.File]::WriteAllText($PortalConfig, ($Settings | ConvertTo-Json))
}

# Background tasks. A scheduled task tracks one process, so an update restarts Nako on the new release.
$Logs = Join-Path $Root "logs"
New-Item -ItemType Directory -Path $Logs -Force | Out-Null
$Ps = (Get-Process -Id $PID).Path
$Launchers = @{
  "supervisor" = "& `"$Bun`" `"$Current\agent\bin\nako-bun.ts`" serve --portal-dir `"$HOME\.nako\nako-portal`" --port 8650 *>> `"$Logs\supervisor.log`""
  "portal" = "& `"$Bun`" `"$Current\portal\server\serve.ts`" `"$PortalConfig`" *>> `"$Logs\portal.log`""
  "update" = "& `"$Ps`" -NoProfile -ExecutionPolicy Bypass -File `"$Current\scripts\install.ps1`" *>> `"$Logs\update.log`""
}
$Tasks = @("supervisor", "update")
if (Test-Path $PortalConfig) { $Tasks += "portal" }
$Me = "$env:USERDOMAIN\$env:USERNAME"
foreach ($Name in $Tasks) {
  $Launcher = Join-Path $Root "run-$Name.ps1"
  # Not Stop: Windows PowerShell 5.1 turns each stderr line of a redirected native command into an error, so Stop would end Nako at its first log line.
  $Body = "# Written by install.ps1`r`n`$ErrorActionPreference = 'Continue'`r`nforeach (`$Line in Get-Content `"$EnvFile`" -ErrorAction SilentlyContinue) { if (`$Line -match '^([A-Za-z_][A-Za-z0-9_]*)=(.*)$') { Set-Item `"env:`$(`$Matches[1])`" `$Matches[2] } }`r`n$($Launchers[$Name])`r`n"
  Set-Content -Path $Launcher -Value $Body -Encoding Utf8
  # Headless conhost: where Windows Terminal is the default console, -WindowStyle Hidden still leaves a blank window that closing stops Nako.
  $Action = New-ScheduledTaskAction -Execute "conhost.exe" -Argument "--headless `"$Ps`" -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$Launcher`""
  $Principal = New-ScheduledTaskPrincipal -UserId $Me -LogonType Interactive -RunLevel Limited
  if ($Name -eq "update") {
    # No trigger: the portal's update button starts it.
    $Settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 30)
    Register-ScheduledTask -TaskName "nako-$Name" -Action $Action -Settings $Settings -Principal $Principal -Force | Out-Null
  } else {
    $Trigger = New-ScheduledTaskTrigger -AtLogOn -User $Me
    $Settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)
    Register-ScheduledTask -TaskName "nako-$Name" -Action $Action -Trigger $Trigger -Settings $Settings -Principal $Principal -Force | Out-Null
  }
}

if (-not $Old) {
  foreach ($Name in $Tasks | Where-Object { $_ -ne "update" }) { Start-ScheduledTask -TaskName "nako-$Name" }
} elseif ($Old -ne $Dest) {
  Stop-ScheduledTask -TaskName "nako-supervisor"
  Start-ScheduledTask -TaskName "nako-supervisor"
  if ($Tasks -contains "portal") {
    $Changed = Compare-Object (Get-ChildItem -Recurse -File (Join-Path $Old "portal") -Exclude *.pyc | Where-Object { $_.FullName -notmatch '\\.venv\\' } | Get-FileHash | Select-Object -ExpandProperty Hash) `
      (Get-ChildItem -Recurse -File (Join-Path $Dest "portal") -Exclude *.pyc | Where-Object { $_.FullName -notmatch '\\.venv\\' } | Get-FileHash | Select-Object -ExpandProperty Hash)
    if ($Changed) { Stop-ScheduledTask -TaskName "nako-portal"; Start-ScheduledTask -TaskName "nako-portal" }
  }
}
if ($Old -and $PortalNew) {
  Start-ScheduledTask -TaskName "nako-portal"
  # Restart to pick up the new Portal configuration unless the update already restarted the gateway.
  if ($Old -eq $Dest) { Stop-ScheduledTask -TaskName "nako-supervisor"; Start-ScheduledTask -TaskName "nako-supervisor" }
}

# Keep the three newest releases for rollback, plus any release a process still runs from.
$Keep = @($Dest)
$Running = (Get-CimInstance Win32_Process | Select-Object -ExpandProperty CommandLine) -join "`n"
Get-ChildItem (Join-Path $Root "releases") -Directory | Where-Object { $_.Name -notlike ".install-*" } |
  Sort-Object LastWriteTime -Descending | Select-Object -Skip 3 |
  Where-Object { $Keep -notcontains $_.FullName -and -not $Running.Contains($_.FullName) } |
  ForEach-Object { Remove-Item -Recurse -Force $_.FullName -ErrorAction SilentlyContinue }

if ($PortalNew) {
  for ($i = 0; $i -lt 30 -and -not (Test-Path $SetupLink); $i++) { Start-Sleep -Seconds 1 }
  if (Test-Path $SetupLink) {
    Say "open this link in Chrome or Edge to make your passkey and sign in (it works once, for an hour):"
    Say (Get-Content $SetupLink -Raw).Trim()
  } else {
    Say "the portal didn't start yet; once it does, its sign-in link is in $SetupLink (log: $Logs\portal.log)"
  }
}
if (-not $Old) {
  Say "installed $Version and started it. update it from its version in the portal, or rerun this script."
} elseif ($Old -ne $Dest) {
  Say "updated $(Split-Path $Old -Leaf) -> $Version"
} else {
  Say "$Version is current"
}
