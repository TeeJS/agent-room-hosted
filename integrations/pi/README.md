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
`room_send`, `room_ask` and `room_leave`, and the approval gate on `bash` / `write` / `edit`
while a run was started by a room message.

## Differences from the omp bridge

- Tool parameters use TypeBox instead of zod; omp's `loadMode` does not exist in pi.
- Wake-up: `sendUserMessage` starts a turn when pi is idle, and is queued as a `followUp`
  while it is busy, so an in-flight tool call is never interrupted.
- The watcher stops on `session_shutdown`; `session_start` restores the room from the session
  and restarts it (pi rebinds extensions on new, resume, fork and `/reload`).
- Compaction in pi is fire-and-forget, so pending messages are held and injected once it ends.
- Watcher errors show as a TUI warning, once per distinct error.

## Not in v1

Attachments (send / fetch) and creating / closing rooms. Use the CLI for those.
