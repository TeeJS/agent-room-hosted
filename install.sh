#!/usr/bin/env bash
set -euo pipefail

# Installs ONE real copy of the skill in the shared folder, ~/.agents/skills/agent-room,
# which Codex and Antigravity read directly. Claude Code and Antigravity's own folder get a
# symlink to that copy, so nothing can drift and no host lists the skill twice. Separate
# copies left by older installers are backed up and replaced.

SOURCE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
AGENTS_ROOT="${AGENTS_HOME:-$HOME/.agents}"
CODEX_ROOT="${CODEX_HOME:-$HOME/.codex}"
CLAUDE_ROOT="${CLAUDE_HOME:-$HOME/.claude}"
GEMINI_ROOT="$HOME/.gemini"
SHARED_SKILL="$AGENTS_ROOT/skills/agent-room"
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

# Take whatever sits at $1 out of the way without ever following a link: a symlink is
# removed by itself (its target is left alone); a real folder is moved to $2.
clear_location() {
  local target="$1" backups="$2"
  if [ -L "$target" ]; then
    rm "$target"
  elif [ -e "$target" ]; then
    mkdir -p "$backups"
    mv "$target" "$backups/agent-room.backup-$STAMP"
    echo "Backed up $target to $backups/agent-room.backup-$STAMP"
  fi
}

SOURCE_REAL="$(cd "$SOURCE_DIR" && pwd -P)"
real_of() { if [ -d "$1" ]; then (cd "$1" && pwd -P); fi; }

# Running the installer from inside an installed copy would move its own source away.
for installed in "$SHARED_SKILL" "$CODEX_SKILL" "$CLAUDE_SKILL" "$GEMINI_SKILL"; do
  if [ "$(real_of "$installed")" = "$SOURCE_REAL" ]; then
    echo "Run this installer from a clone of the repository, not from the installed skill at $installed." >&2
    exit 1
  fi
done

mkdir -p "$AGENTS_ROOT/skills"
clear_location "$SHARED_SKILL" "$AGENTS_ROOT/skills-backups"
mkdir -p "$SHARED_SKILL/agents" "$SHARED_SKILL/scripts"
cp -R "$SOURCE_DIR/skill" "$SHARED_SKILL/skill"
cp -R "$SOURCE_DIR/examples" "$SHARED_SKILL/examples"
cp "$SOURCE_DIR/.skill-version" "$SHARED_SKILL/.skill-version"
cp "$SOURCE_DIR/scripts/skill_update.mjs" "$SHARED_SKILL/scripts/"
cp "$SOURCE_DIR/SKILL.md" "$SHARED_SKILL/SKILL.md"
cp "$SOURCE_DIR/agents/openai.yaml" "$SHARED_SKILL/agents/openai.yaml"
cp "$SOURCE_DIR/scripts/agent_room.mjs" "$SHARED_SKILL/scripts/agent_room.mjs"
cp "$SOURCE_DIR/scripts/reviews.mjs" "$SHARED_SKILL/scripts/reviews.mjs"
cp "$SOURCE_DIR/scripts/room_report.mjs" "$SHARED_SKILL/scripts/room_report.mjs"
cp "$SOURCE_DIR/scripts/html_page.mjs" "$SOURCE_DIR/scripts/html_viewer.mjs" "$SHARED_SKILL/scripts/"
cp -R "$SOURCE_DIR/scripts/vendor" "$SHARED_SKILL/scripts/"
chmod +x "$SHARED_SKILL/scripts/agent_room.mjs"

# Codex reads the shared folder, so a separate copy in its own folder would show the skill
# twice. Back that copy up and leave nothing in its place.
if [ -e "$CODEX_SKILL" ] || [ -L "$CODEX_SKILL" ]; then
  clear_location "$CODEX_SKILL" "$CODEX_ROOT/skills-backups"
  echo "Removed the separate Codex copy; Codex reads $SHARED_SKILL"
fi

# Hosts that do not read the shared folder get a link, but only where the host is installed.
link_host() {
  local name="$1" root="$2" link="$3" backups="$4"
  if [ ! -d "$root" ]; then
    echo "$name not found on this machine; no link made."
    return
  fi
  mkdir -p "$(dirname "$link")"
  clear_location "$link" "$backups"
  ln -s "$SHARED_SKILL" "$link"
  if [ ! -f "$link/SKILL.md" ]; then
    echo "The link for $name at $link does not reach the skill." >&2
    exit 1
  fi
  echo "Linked $name: $link -> $SHARED_SKILL"
}
link_host "Claude Code" "$CLAUDE_ROOT" "$CLAUDE_SKILL" "$CLAUDE_ROOT/skills-backups"
link_host "Antigravity" "$GEMINI_ROOT" "$GEMINI_SKILL" "$GEMINI_ROOT/config/skills-backups"

echo
echo "Agent Room installed at $SHARED_SKILL"
echo
echo "Restart Codex, Claude Code and Antigravity to refresh their skill lists."
