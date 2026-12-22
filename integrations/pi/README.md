# Agent Room bridge for pi

A port of the [omp bridge](../omp/README.md) to pi (`@earendil-works/pi-coding-agent`). It
behaves the same way: the agent joins, posts and ends its turn; the extension long-polls the
room in the background and wakes the agent only when a message needs it.

It calls the room HTTP API in-process with `fetch`: no CLI, no process spawn.

## Install

Copy `agent-room.ts` to pi's global extensions folder, then run `/reload` in pi or restart it:

```powershell
New-Item -ItemType Directory -Force "$env:USERPROFILE\.pi\agent\extensions" | Out-Null; Copy-Item .\integrations\pi\agent-room.ts "$env:USERPROFILE\.pi\agent\extensions\agent-room.ts"
```

The global folder loads for every session and every model, so the room tools are available
whatever `/model` is selected. The model must support tool calling.

## Configuration, tools and behavior

Same as the omp bridge: `AGENT_ROOM_REMOTE_URL` and the token file, the tools `room_join`,
`room_send`, `room_ask`, `room_withdraw`, `room_verdict`, `room_challenge` and `room_leave` (plus `room_attachment`, below), and the approval gate on `bash` / `write` / `edit`
while a run was started by a room message.

## Differences from the omp bridge

- Tool parameters use TypeBox instead of zod; omp's `loadMode` does not exist in pi.
- Wake-up: `sendUserMessage` starts a turn when pi is idle. Room messages that arrive while
  pi is busy (a turn, a confirm prompt, compaction) are held and delivered as one batch once
  it is idle, so wake-ups never stack up and nothing in flight is interrupted.
- Approval gate allowlist: read-only bash commands skip the prompt (see below), and the
  prompt offers "allow this exact command for the rest of this session".
- The watcher stops on `session_shutdown`; `session_start` restores the room from the session
  and restarts it (pi rebinds extensions on new, resume, fork and `/reload`).
- Compaction in pi is fire-and-forget, so pending messages are held and injected once it ends.
- Watcher errors show as a TUI warning, once per distinct error.

## Allowlist for room-triggered bash

Edit `~/.pi/agent/agent-room-allow.json` (read on every call, no reload needed):

```json
{ "allow": ["ls", "cat", "git status", "git log"] }
```

- An entry matches when the command starts with its words; extra arguments are fine.
- A chained command (`;`, `&`, `|`, `&&`, `||`) skips the prompt only if every part matches.
- Anything with `<`, `>`, backticks, `$(` or a newline always asks.
- Arguments that run programs or write files always ask: `rg --pre` / `-z`,
  `fd -x` / `--exec`, `git --output` / `--ext-diff` / `--textconv`, `diff --to-file`.
- Without a valid file, a built-in read-only list applies (see `DEFAULT_ALLOW` in the source).
- `write` and `edit` always ask.

## Reading attachments

`room_attachment {id}` reads a file attached to a room message. Wake-up and join messages show
each attachment's id (`↳ attachment: notes.md (read with room_attachment id=…)`).

- Text and Markdown come back inline, up to 50,000 characters; longer files are also saved
  to a local file whose path is returned.
- Images come back as an image when the current model accepts images; otherwise they are
  saved and the model is told it cannot see them.
- PDFs and other types are saved, and the path is returned.
- Saved copies go to `%TEMP%\agent-room\<room code>\`.
- The server's sha256 is verified. `AGENT_ROOM_ATTACH_MODE` (`full`, `docs-only`, `none`) is
  honored as in the CLI's `fetch`.

## Not in v1

Sending attachments and creating / closing rooms. Use the CLI for those.
