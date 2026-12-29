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

if ([version]$Matches[1] -lt [version]'0.23.0') {
  Write-Warning "This client is $($Matches[1]). The watch command, and update-skill finding the shared skill folder, need 0.23.0 or newer. Older clients keep working with the listen loop in the skill's watcher guide."
}

# Everything below changes the PC. Each change is recorded, and if a later one fails they are
# all put back in reverse order, so a failed run leaves the previous exe, skill and links.
$undo = New-Object System.Collections.ArrayList
$oldLinks = New-Object System.Collections.ArrayList

function Get-FreePath {
  # A name that does not exist yet, so two runs in the same second never collide.
  param([string]$Dir, [string]$Name)
  $candidate = Join-Path $Dir $Name
  $n = 2
  while (Test-Path -LiteralPath $candidate) { $candidate = Join-Path $Dir "$Name-$n"; $n++ }
  return $candidate
}

function Test-IsLink {
  param([string]$Path)
  $item = Get-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
  return [bool]($item -and ($item.Attributes -band [IO.FileAttributes]::ReparsePoint))
}

function Remove-Link {
  # Removes the link itself and never what it points at.
  param([string]$Path)
  $item = Get-Item -LiteralPath $Path -Force
  if ($item.Attributes -band [IO.FileAttributes]::Directory) { [IO.Directory]::Delete($Path, $false) } else { [IO.File]::Delete($Path) }
}

function Test-SameFolder {
  # True when both paths are the same folder on disk, however they are spelled or linked.
  param([string]$A, [string]$B)
  if (-not (Test-Path -LiteralPath $A -PathType Container) -or -not (Test-Path -LiteralPath $B -PathType Container)) { return $false }
  $probe = ".agent-room-probe-$([guid]::NewGuid().ToString('N'))"
  $file = Join-Path $A $probe
  [IO.File]::WriteAllText($file, '')
  try { return (Test-Path -LiteralPath (Join-Path $B $probe)) } finally { [IO.File]::Delete($file) }
}

function Move-Tracked {
  param([string]$From, [string]$To)
  Move-Item -LiteralPath $From -Destination $To
  [void]$undo.Add(@{ Op = 'move'; From = $To; To = $From })
}

function Clear-SkillLocation {
  # Takes whatever sits at $Path out of the way: a link is removed, a real folder is moved to
  # a backup folder.
  param([string]$Path, [string]$BackupDir)
  if (Test-IsLink $Path) {
    # Set the old link aside whole (a rename, which never follows it), so undo puts back the
    # same kind of link with the same target. It is deleted once the install has succeeded.
    New-Item -ItemType Directory -Force $BackupDir | Out-Null
    $aside = Get-FreePath $BackupDir "agent-room.oldlink-$stamp"
    $item = Get-Item -LiteralPath $Path -Force
    if ($item.Attributes -band [IO.FileAttributes]::Directory) { [IO.Directory]::Move($Path, $aside) } else { [IO.File]::Move($Path, $aside) }
    [void]$undo.Add(@{ Op = 'movelink'; From = $aside; To = $Path })
    [void]$oldLinks.Add($aside)
    return
  }
  if (-not (Test-Path -LiteralPath $Path)) { return }
  New-Item -ItemType Directory -Force $BackupDir | Out-Null
  $backup = Get-FreePath $BackupDir "agent-room.backup-$stamp"
  Move-Tracked $Path $backup
  Write-Host "Backed up $Path to $backup"
}

function Undo-Install {
  for ($i = $undo.Count - 1; $i -ge 0; $i--) {
    $step = $undo[$i]
    try {
      switch ($step.Op) {
        'move'   { Move-Item -LiteralPath $step.From -Destination $step.To }
        'movelink' {
          $item = Get-Item -LiteralPath $step.From -Force
          if ($item.Attributes -band [IO.FileAttributes]::Directory) { [IO.Directory]::Move($step.From, $step.To) } else { [IO.File]::Move($step.From, $step.To) }
        }
        'unlink' { if (Test-IsLink $step.Path) { Remove-Link $step.Path } }
        'file'   { if (Test-Path -LiteralPath $step.Path) { [IO.File]::Delete($step.Path) } }
      }
    } catch { Write-Warning "Could not undo a step ($($step.Op) $($step.Path)$($step.From)): $($_.Exception.Message)" }
  }
}

# Where things go. One real copy of the skill text lives in the shared folder,
# ~\.agents\skills, which Codex and Antigravity read directly. Claude Code and Antigravity's
# own folder get a folder link (a junction, no admin rights needed) to that copy, so nothing
# can drift and no host lists the skill twice. Backups live OUTSIDE skills\: anything under
# skills\ with a SKILL.md is a live skill.
# A test run with -HomeDir ignores CODEX_HOME and CLAUDE_HOME, so it cannot reach real folders.
$sharedRoot = Join-Path $home_ '.agents'
$sharedSkills = Join-Path $sharedRoot 'skills'
$skillDir = Join-Path $sharedSkills 'agent-room'
$sharedBackups = Join-Path $sharedRoot 'skills-backups'
$codexRoot = if (-not $HomeDir -and $env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $home_ '.codex' }
$claudeRoot = if (-not $HomeDir -and $env:CLAUDE_HOME) { $env:CLAUDE_HOME } else { Join-Path $home_ '.claude' }
$geminiRoot = Join-Path $home_ '.gemini'
$codexSkills = Join-Path $codexRoot 'skills'
$linkHosts = @(
  @{ Name = 'Claude Code'; Root = $claudeRoot; Skills = (Join-Path $claudeRoot 'skills'); Backups = (Join-Path $claudeRoot 'skills-backups') },
  @{ Name = 'Antigravity'; Root = $geminiRoot; Skills = (Join-Path $geminiRoot 'config\skills'); Backups = (Join-Path $geminiRoot 'config\skills-backups') }
)

# Running the installer from inside an installed copy would move its own source away.
foreach ($installed in @($skillDir, (Join-Path $codexSkills 'agent-room')) + @($linkHosts | ForEach-Object { Join-Path $_.Skills 'agent-room' })) {
  if (Test-SameFolder $installed $source) { throw "Run this installer from a clone of the repository, not from the installed skill at $installed." }
}

# 3. Build the new skill folder beside the live one and check it before anything is replaced.
New-Item -ItemType Directory -Force $sharedSkills, $sharedBackups | Out-Null
$staged = Get-FreePath $sharedBackups "agent-room.staging-$stamp"
try {
  New-Item -ItemType Directory -Force (Join-Path $staged 'agents') | Out-Null
  Copy-Item (Join-Path $source '.skill-version') (Join-Path $staged '.skill-version')
  Copy-Item (Join-Path $source 'SKILL.md') (Join-Path $staged 'SKILL.md')
  Copy-Item (Join-Path $source 'agents\openai.yaml') (Join-Path $staged 'agents\openai.yaml')
  Copy-Item (Join-Path $source 'skill') (Join-Path $staged 'skill') -Recurse
  Copy-Item (Join-Path $source 'examples') (Join-Path $staged 'examples') -Recurse
  foreach ($needed in '.skill-version', 'SKILL.md', 'agents\openai.yaml', 'skill', 'examples') {
    if (-not (Test-Path -LiteralPath (Join-Path $staged $needed))) { throw "The new skill folder is missing $needed." }
  }
} catch {
  if (Test-Path -LiteralPath $staged) { Remove-Item -LiteralPath $staged -Recurse -Force }
  throw
}

try {
  # 4. Install the exe (the old one is kept beside the folder, not in it).
  New-Item -ItemType Directory -Force $binDir | Out-Null
  $dest = Join-Path $binDir 'agent-room.exe'
  if (Test-Path -LiteralPath $dest) {
    $binBackups = Join-Path $home_ '.agent-room\bin-backups'
    New-Item -ItemType Directory -Force $binBackups | Out-Null
    Move-Tracked $dest (Get-FreePath $binBackups "agent-room.exe.$stamp")
  }
  [void]$undo.Add(@{ Op = 'file'; Path = $dest })
  Copy-Item -LiteralPath $ExePath -Destination $dest
  Write-Host "Installed $dest"
  & $dest version
  if ($LASTEXITCODE -ne 0) { throw 'The installed executable did not run.' }

  # 5. Put the new skill folder in place.
  Clear-SkillLocation $skillDir $sharedBackups
  Move-Tracked $staged $skillDir
  Write-Host "Installed skill to $skillDir"

  # Codex reads the shared folder, so a separate copy in its own folder would show the skill
  # twice. Back that copy up and leave nothing in its place. If Codex's skills folder IS the
  # shared folder, the copy just installed is the one it reads: leave it alone.
  $codexSkill = Join-Path $codexSkills 'agent-room'
  if (Test-SameFolder $codexSkills $sharedSkills) {
    Write-Host "Codex's skills folder is the shared folder; nothing to remove."
  } elseif ((Test-Path -LiteralPath $codexSkill) -or (Test-IsLink $codexSkill)) {
    Clear-SkillLocation $codexSkill (Join-Path $codexRoot 'skills-backups')
    Write-Host "Removed the separate Codex copy; Codex reads $skillDir"
  }

  # Hosts that do not read the shared folder get a link, but only where the host is installed.
  foreach ($h in $linkHosts) {
    if (-not (Test-Path -LiteralPath $h.Root)) { Write-Host "$($h.Name) not found on this PC; no link made."; continue }
    New-Item -ItemType Directory -Force $h.Skills | Out-Null
    if (Test-SameFolder $h.Skills $sharedSkills) { Write-Host "$($h.Name) already reads the shared folder; no link needed."; continue }
    $link = Join-Path $h.Skills 'agent-room'
    Clear-SkillLocation $link $h.Backups
    New-Item -ItemType Junction -Path $link -Target $skillDir | Out-Null
    [void]$undo.Add(@{ Op = 'unlink'; Path = $link })
    if (-not (Test-Path -LiteralPath (Join-Path $link 'SKILL.md'))) { throw "The link for $($h.Name) at $link does not reach the skill." }
    Write-Host "Linked $($h.Name): $link -> $skillDir"
  }
  if (-not (Test-Path -LiteralPath (Join-Path $skillDir 'SKILL.md'))) { throw "The skill is missing from $skillDir after the install." }
} catch {
  Write-Warning "The install failed: $($_.Exception.Message) Putting the previous files back."
  Undo-Install
  if (Test-Path -LiteralPath $staged) { Remove-Item -LiteralPath $staged -Recurse -Force }
  throw
}
# The install succeeded, so the old links that were set aside are no longer needed.
foreach ($aside in $oldLinks) {
  try { if (Test-IsLink $aside) { Remove-Link $aside } } catch { Write-Warning "Could not remove the old link kept at ${aside}: $($_.Exception.Message)" }
}
Write-Host 'Done. The room token stays in ~\.agent-room\token (untouched).'
