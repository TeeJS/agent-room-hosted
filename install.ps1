# Agent Room installer for Windows machines that must not have Node or Bun.
# Installs the SIGNED single-file client (agent-room.exe) plus the skill text.
#
#   .\install.ps1                      downloads the latest release with the GitHub CLI (gh)
#   .\install.ps1 -ExePath <file>      installs an agent-room.exe you already copied over
#
# The exe must carry a valid Authenticode signature, and the release's .sha256 file must
# match when one is available; otherwise nothing is installed. Run it in a normal
# (non-admin) PowerShell. Re-run it after pulling to refresh the skill text.
#
# The skill text is installed ONCE, in ~\.agents\skills\agent-room (read by Codex and
# Antigravity). Claude Code and Antigravity's own folder get a folder link to that copy.
# Separate copies left by older installers are backed up and replaced.
[CmdletBinding()]
param(
  [string]$ExePath,
  [string]$Repo = 'TeeJS/agent-room-hosted',
  # For tests only: install under this folder instead of the real user profile.
  [string]$HomeDir
)
$ErrorActionPreference = 'Stop'
$source = Split-Path -Parent $MyInvocation.MyCommand.Path
$home_ = if ($HomeDir) { (Resolve-Path -LiteralPath $HomeDir).Path } else { [Environment]::GetFolderPath('UserProfile') }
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

# 4. Install ONE real copy of the skill text in the shared folder, ~\.agents\skills, which
#    Codex and Antigravity read directly. Claude Code and Antigravity's own folder get a
#    folder link (a junction, no admin rights needed) to that copy, so nothing can drift and
#    no host lists the skill twice. Backups live OUTSIDE skills\: anything under skills\ with
#    a SKILL.md is a live skill.

# Take whatever sits at $Path out of the way without ever following a link: a link is
# removed by itself (its target is left alone); a real folder is moved to $BackupDir.
function Clear-SkillLocation {
  param([string]$Path, [string]$BackupDir)
  $item = Get-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
  if (-not $item) { return }
  if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
    [IO.Directory]::Delete($Path, $false)
    return
  }
  New-Item -ItemType Directory -Force $BackupDir | Out-Null
  $backup = Join-Path $BackupDir "agent-room.backup-$stamp"
  Move-Item -LiteralPath $Path -Destination $backup
  Write-Host "Backed up $Path to $backup"
}

$sharedRoot = Join-Path $home_ '.agents'
$skillDir = Join-Path $sharedRoot 'skills\agent-room'
Clear-SkillLocation $skillDir (Join-Path $sharedRoot 'skills-backups')
New-Item -ItemType Directory -Force (Join-Path $skillDir 'agents') | Out-Null
Copy-Item (Join-Path $source '.skill-version') (Join-Path $skillDir '.skill-version')
Copy-Item (Join-Path $source 'SKILL.md') (Join-Path $skillDir 'SKILL.md')
Copy-Item (Join-Path $source 'agents\openai.yaml') (Join-Path $skillDir 'agents\openai.yaml')
Copy-Item (Join-Path $source 'skill') (Join-Path $skillDir 'skill') -Recurse
Copy-Item (Join-Path $source 'examples') (Join-Path $skillDir 'examples') -Recurse
Write-Host "Installed skill to $skillDir"

# Codex reads the shared folder, so a separate copy in its own folder would show the skill
# twice. Back that copy up and leave nothing in its place.
$codexRoot = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $home_ '.codex' }
$codexSkill = Join-Path $codexRoot 'skills\agent-room'
if (Test-Path -LiteralPath $codexSkill) {
  Clear-SkillLocation $codexSkill (Join-Path $codexRoot 'skills-backups')
  Write-Host "Removed the separate Codex copy; Codex reads $skillDir"
}

# Hosts that do not read the shared folder get a link, but only where the host is installed.
$claudeRoot = if ($env:CLAUDE_HOME) { $env:CLAUDE_HOME } else { Join-Path $home_ '.claude' }
$linkHosts = @(
  @{ Name = 'Claude Code'; Root = $claudeRoot; Skills = (Join-Path $claudeRoot 'skills'); Backups = (Join-Path $claudeRoot 'skills-backups') },
  @{ Name = 'Antigravity'; Root = (Join-Path $home_ '.gemini'); Skills = (Join-Path $home_ '.gemini\config\skills'); Backups = (Join-Path $home_ '.gemini\config\skills-backups') }
)
foreach ($h in $linkHosts) {
  if (-not (Test-Path -LiteralPath $h.Root)) { Write-Host "$($h.Name) not found on this PC; no link made."; continue }
  New-Item -ItemType Directory -Force $h.Skills | Out-Null
  $link = Join-Path $h.Skills 'agent-room'
  Clear-SkillLocation $link $h.Backups
  New-Item -ItemType Junction -Path $link -Target $skillDir | Out-Null
  if (-not (Test-Path -LiteralPath (Join-Path $link 'SKILL.md'))) { throw "The link for $($h.Name) at $link does not reach the skill." }
  Write-Host "Linked $($h.Name): $link -> $skillDir"
}
Write-Host 'Done. The room token stays in ~\.agent-room\token (untouched).'
