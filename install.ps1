# Agent Room installer for Windows machines that must not have Node or Bun.
# Installs the SIGNED single-file client (agent-room.exe) plus the skill text.
#
#   .\install.ps1                      downloads the latest release with the GitHub CLI (gh)
#   .\install.ps1 -ExePath <file>      installs an agent-room.exe you already copied over
#
# The exe must carry a valid Authenticode signature, and the release's .sha256 file must
# match when one is available; otherwise nothing is installed. Run it in a normal
# (non-admin) PowerShell. Re-run it after pulling to refresh the skill text.
[CmdletBinding()]
param(
  [string]$ExePath,
  [string]$Repo = 'TeeJS/agent-room-hosted'
)
$ErrorActionPreference = 'Stop'
$source = Split-Path -Parent $MyInvocation.MyCommand.Path
$home_ = [Environment]::GetFolderPath('UserProfile')
$binDir = Join-Path $home_ '.agent-room\bin'
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'

if (-not $ExePath) {
  if (-not (Get-Command gh -ErrorAction SilentlyContinue)) {
    $ExePath = Read-Host 'GitHub CLI (gh) not found. Path to the signed agent-room.exe'
  } else {
    $tmp = Join-Path ([IO.Path]::GetTempPath()) "agent-room-$stamp"
    New-Item -ItemType Directory -Force $tmp | Out-Null
    gh release download --repo $Repo --pattern 'agent-room.exe*' --dir $tmp --clobber
    if ($LASTEXITCODE -ne 0) { throw "Could not download agent-room.exe from the latest release of $Repo." }
    $ExePath = Join-Path $tmp 'agent-room.exe'
  }
}
if (-not (Test-Path $ExePath)) { throw "No such file: $ExePath" }
$ExePath = (Resolve-Path $ExePath).Path

# 1. Signature must be valid.
$sig = Get-AuthenticodeSignature $ExePath
if ($sig.Status -ne 'Valid') { throw "Refusing to install: $ExePath is not validly signed ($($sig.Status))." }
Write-Host "Signed by $($sig.SignerCertificate.Subject)"

# 2. Checksum must match when the release's .sha256 sits beside the exe.
$sumFile = "$ExePath.sha256"
if (Test-Path $sumFile) {
  $want = ((Get-Content $sumFile -Raw).Trim() -split '\s+')[0].ToLower()
  $have = (Get-FileHash $ExePath -Algorithm SHA256).Hash.ToLower()
  if ($want -ne $have) { throw "Refusing to install: SHA-256 mismatch ($have, expected $want)." }
  Write-Host 'SHA-256 matches the release checksum.'
}

# Verify that the signed client supports updates before replacing any installed files.
$versionOutput = & $ExePath version
if ($LASTEXITCODE -ne 0 -or "$versionOutput" -notmatch '^Agent Room (\d+\.\d+\.\d+) \(compiled\)') {
  throw 'The signed executable did not report its Agent Room client version.'
}
if ([version]$Matches[1] -lt [version]'0.15.0') {
  throw 'This skill needs the signed Agent Room client 0.15.0 or newer. Download the matching release.'
}

# 3. Install the exe (the old one is kept beside the folder, not in it).
New-Item -ItemType Directory -Force $binDir | Out-Null
$dest = Join-Path $binDir 'agent-room.exe'
if (Test-Path $dest) {
  $backups = Join-Path $home_ '.agent-room\bin-backups'
  New-Item -ItemType Directory -Force $backups | Out-Null
  Move-Item $dest (Join-Path $backups "agent-room.exe.$stamp")
}
Copy-Item $ExePath $dest
Write-Host "Installed $dest"
& $dest version

# 4. Install the skill text for Claude Code and Codex (backups live OUTSIDE skills/:
#    anything under skills/ with a SKILL.md is a live skill).
foreach ($root in @((Join-Path $home_ '.claude'), (Join-Path $home_ '.codex'))) {
  $skillDir = Join-Path $root 'skills\agent-room'
  if (Test-Path $skillDir) {
    $bk = Join-Path $root 'skills-backups'
    New-Item -ItemType Directory -Force $bk | Out-Null
    Move-Item $skillDir (Join-Path $bk "agent-room.backup-$stamp")
  }
  New-Item -ItemType Directory -Force (Join-Path $skillDir 'agents') | Out-Null
  Copy-Item (Join-Path $source '.skill-version') (Join-Path $skillDir '.skill-version')
  Copy-Item (Join-Path $source 'SKILL.md') (Join-Path $skillDir 'SKILL.md')
  Copy-Item (Join-Path $source 'agents\openai.yaml') (Join-Path $skillDir 'agents\openai.yaml')
  Copy-Item (Join-Path $source 'skill') (Join-Path $skillDir 'skill') -Recurse
  Copy-Item (Join-Path $source 'examples') (Join-Path $skillDir 'examples') -Recurse
  Write-Host "Installed skill to $skillDir"
}
Write-Host 'Done. The room token stays in ~\.agent-room\token (untouched).'
