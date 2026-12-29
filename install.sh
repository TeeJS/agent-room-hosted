#!/usr/bin/env bash
set -euo pipefail

# Installs ONE real copy of the skill in the shared folder, ~/.agents/skills/agent-room,
# which Codex and Antigravity read directly. Claude Code and Antigravity's own folder get a
# symlink to that copy, so nothing can drift and no host lists the skill twice. Separate
# copies left by older installers are backed up and replaced.
#
# The new copy is built and checked beside the live one first. If a later step fails, every
# change already made is put back, so a failed run leaves the previous skill and links.

SOURCE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
AGENTS_ROOT="$HOME/.agents"
CODEX_ROOT="${CODEX_HOME:-$HOME/.codex}"
CLAUDE_ROOT="${CLAUDE_HOME:-$HOME/.claude}"
GEMINI_ROOT="$HOME/.gemini"
SHARED_SKILLS="$AGENTS_ROOT/skills"
SHARED_SKILL="$SHARED_SKILLS/agent-room"
SHARED_BACKUPS="$AGENTS_ROOT/skills-backups"
CODEX_SKILL="$CODEX_ROOT/skills/agent-room"
CLAUDE_SKILL="$CLAUDE_ROOT/skills/agent-room"
GEMINI_SKILL="$GEMINI_ROOT/config/skills/agent-room"
# Backups live OUTSIDE skills/: anything under skills/ with a SKILL.md is a live
# skill, and a backup left there is listed next to the real one with the same
# description. On 2026-09-02 agents picked a stale backup and opened local rooms.
STAMP="$(date +%Y%m%d-%H%M%S)"

HAVE_EXE=0; { [ -f "$HOME/.agent-room/bin/agent-room.exe" ] || [ -f "$HOME/.agent-room/bin/agent-room" ]; } && HAVE_EXE=1
if [ "$HAVE_EXE" = 1 ]; then
  binary="$HOME/.agent-room/bin/agent-room.exe"
  [ -f "$binary" ] || binary="$HOME/.agent-room/bin/agent-room"
  version="$("$binary" version)"
  if ! awk -v v="$version" 'BEGIN {
    if (v !~ /^Agent Room [0-9]+\.[0-9]+\.[0-9]+ \(compiled\)$/) exit 1
    split(v, words, " "); split(words[3], n, /\./); exit !(n[1]+0 > 0 || n[2]+0 >= 15)
  }'; then
    echo "Install the signed Agent Room client 0.15.0 or newer, then rerun this installer." >&2
    exit 1
  fi
  if ! awk -v v="$version" 'BEGIN { split(v, words, " "); split(words[3], n, /\./); exit !(n[1]+0 > 0 || n[2]+0 >= 23) }'; then
    echo "Warning: this client is older than 0.23.0. The watch command, and update-skill finding the shared skill folder, need 0.23.0 or newer. Older clients keep working with the listen loop in the skill's watcher guide." >&2
  fi
fi
if [ "$HAVE_EXE" = 0 ] && ! command -v bun >/dev/null 2>&1 && ! command -v node >/dev/null 2>&1; then
  echo "Agent Room requires Bun or Node.js 20+." >&2
  exit 1
fi

if [ "$HAVE_EXE" = 0 ] && command -v node >/dev/null 2>&1; then
  NODE_MAJOR="$(node -p 'Number(process.versions.node.split(".")[0])')"
  if [ "$NODE_MAJOR" -lt 20 ] && ! command -v bun >/dev/null 2>&1; then
    echo "Agent Room requires Bun or Node.js 20+. Found Node.js $(node --version)." >&2
    exit 1
  fi
fi

# The folder a path really is, with every link resolved. Empty when it is not a folder.
real_of() { if [ -d "$1" ]; then (cd "$1" && pwd -P); fi; }
same_folder() { local a b; a="$(real_of "$1")"; b="$(real_of "$2")"; [ -n "$a" ] && [ "$a" = "$b" ]; }

# A name that does not exist yet, so two runs in the same second never collide.
free_path() {
  local candidate="$1" n=2
  while [ -e "$candidate" ] || [ -L "$candidate" ]; do candidate="$1-$n"; n=$((n + 1)); done
  printf '%s\n' "$candidate"
}

# Every change is recorded as the command that reverses it.
UNDO=()
OLD_LINKS=()
STAGED=""
rollback() {
  local i
  echo "The install failed. Putting the previous files back." >&2
  for ((i = ${#UNDO[@]} - 1; i >= 0; i--)); do
    eval "${UNDO[$i]}" || echo "Could not undo a step: ${UNDO[$i]}" >&2
  done
  if [ -n "$STAGED" ] && [ -d "$STAGED" ]; then rm -rf "$STAGED"; fi
}
fail() { echo "$1" >&2; rollback; exit 1; }

move_tracked() {
  mv "$1" "$2" || fail "Could not move $1 to $2."
  UNDO+=("$(printf 'mv %q %q' "$2" "$1")")
}

# Take whatever sits at $1 out of the way without ever following a link: a symlink is
# removed by itself (its target is left alone); a real folder is moved to $2.
clear_location() {
  local target="$1" backups="$2" aside backup
  if [ -L "$target" ]; then
    # Set the old link aside whole (a rename, which never follows it), so undo puts back the
    # same link. It is deleted once the install has succeeded.
    mkdir -p "$backups" || fail "Could not create $backups."
    aside="$(free_path "$backups/agent-room.oldlink-$STAMP")"
    move_tracked "$target" "$aside"
    OLD_LINKS+=("$aside")
  elif [ -e "$target" ]; then
    mkdir -p "$backups" || fail "Could not create $backups."
    backup="$(free_path "$backups/agent-room.backup-$STAMP")"
    move_tracked "$target" "$backup"
    echo "Backed up $target to $backup"
  fi
}

# Running the installer from inside an installed copy would move its own source away.
for installed in "$SHARED_SKILL" "$CODEX_SKILL" "$CLAUDE_SKILL" "$GEMINI_SKILL"; do
  if same_folder "$installed" "$SOURCE_DIR"; then
    echo "Run this installer from a clone of the repository, not from the installed skill at $installed." >&2
    exit 1
  fi
done

# 1. Build the new skill folder beside the live one and check it before anything is replaced.
mkdir -p "$SHARED_SKILLS" "$SHARED_BACKUPS"
STAGED="$(free_path "$SHARED_BACKUPS/agent-room.staging-$STAMP")"
stage() {
  mkdir -p "$STAGED/agents" "$STAGED/scripts" &&
  cp -R "$SOURCE_DIR/skill" "$STAGED/skill" &&
  cp -R "$SOURCE_DIR/examples" "$STAGED/examples" &&
  cp "$SOURCE_DIR/.skill-version" "$STAGED/.skill-version" &&
  cp "$SOURCE_DIR/SKILL.md" "$STAGED/SKILL.md" &&
  cp "$SOURCE_DIR/agents/openai.yaml" "$STAGED/agents/openai.yaml" &&
  cp "$SOURCE_DIR/scripts/skill_update.mjs" "$SOURCE_DIR/scripts/agent_room.mjs" "$SOURCE_DIR/scripts/reviews.mjs" \
     "$SOURCE_DIR/scripts/room_report.mjs" "$SOURCE_DIR/scripts/html_page.mjs" "$SOURCE_DIR/scripts/html_viewer.mjs" "$STAGED/scripts/" &&
  cp -R "$SOURCE_DIR/scripts/vendor" "$STAGED/scripts/" &&
  chmod +x "$STAGED/scripts/agent_room.mjs" &&
  [ -f "$STAGED/SKILL.md" ] && [ -f "$STAGED/.skill-version" ] && [ -f "$STAGED/scripts/agent_room.mjs" ] &&
  [ -d "$STAGED/skill" ] && [ -d "$STAGED/examples" ]
}
stage || fail "Could not build the new skill folder at $STAGED."

# 2. Put the new skill folder in place.
clear_location "$SHARED_SKILL" "$SHARED_BACKUPS"
move_tracked "$STAGED" "$SHARED_SKILL"

# Codex reads the shared folder, so a separate copy in its own folder would show the skill
# twice. Back that copy up and leave nothing in its place. If Codex's skills folder IS the
# shared folder, the copy just installed is the one it reads: leave it alone.
if same_folder "$CODEX_ROOT/skills" "$SHARED_SKILLS"; then
  echo "Codex's skills folder is the shared folder; nothing to remove."
elif [ -e "$CODEX_SKILL" ] || [ -L "$CODEX_SKILL" ]; then
  clear_location "$CODEX_SKILL" "$CODEX_ROOT/skills-backups"
  echo "Removed the separate Codex copy; Codex reads $SHARED_SKILL"
fi

# Hosts that do not read the shared folder get a link, but only where the host is installed.
link_host() {
  local name="$1" root="$2" link="$3" backups="$4" skills
  skills="$(dirname "$link")"
  if [ ! -d "$root" ]; then
    echo "$name not found on this machine; no link made."
    return 0
  fi
  mkdir -p "$skills" || fail "Could not create $skills."
  if same_folder "$skills" "$SHARED_SKILLS"; then
    echo "$name already reads the shared folder; no link needed."
    return 0
  fi
  clear_location "$link" "$backups"
  ln -s "$SHARED_SKILL" "$link" || fail "Could not create the link for $name at $link."
  UNDO+=("$(printf 'rm %q' "$link")")
  [ -f "$link/SKILL.md" ] || fail "The link for $name at $link does not reach the skill."
  echo "Linked $name: $link -> $SHARED_SKILL"
}
link_host "Claude Code" "$CLAUDE_ROOT" "$CLAUDE_SKILL" "$CLAUDE_ROOT/skills-backups"
link_host "Antigravity" "$GEMINI_ROOT" "$GEMINI_SKILL" "$GEMINI_ROOT/config/skills-backups"
[ -f "$SHARED_SKILL/SKILL.md" ] || fail "The skill is missing from $SHARED_SKILL after the install."

# The install succeeded, so the old links that were set aside are no longer needed.
for ((i = 0; i < ${#OLD_LINKS[@]}; i++)); do
  if [ -L "${OLD_LINKS[$i]}" ]; then rm "${OLD_LINKS[$i]}" || echo "Could not remove the old link kept at ${OLD_LINKS[$i]}" >&2; fi
done

echo
echo "Agent Room installed at $SHARED_SKILL"
echo
echo "Restart Codex, Claude Code and Antigravity to refresh their skill lists."
