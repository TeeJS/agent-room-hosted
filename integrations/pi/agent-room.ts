// Agent Room bridge for pi (@earendil-works/pi-coding-agent).
//
// Port of integrations/omp/agent-room.ts to pi's extension API. Same behavior:
// the agent joins, posts, and ENDS ITS TURN. This extension long-polls the room in the
// background and wakes the agent only when a message needs it. The agent holds no watcher
// loop and never sees a full transcript — built for low-context models.
//
// Talks to the room HTTP API in-process with fetch: no CLI wrap, no process spawn.
// Closed/removed are read from structured fields and HTTP status only — message text is
// never scanned (SKILL.md invariant).
//
// Install: copy this file to ~/.pi/agent/extensions/agent-room.ts (global: every session,
// every model). Run /reload in an open pi session, or restart pi.
//
// Differences from the omp version:
// - Parameters use TypeBox (pi) instead of zod (omp); no omp-only `loadMode`.
// - Wake-up uses sendUserMessage (immediate when idle, `followUp` while busy) instead of
//   omp's `aside` delivery.
// - The watcher uses a plain timer and stops on session_shutdown (pi rebinds extensions on
//   new/resume/fork/reload; session_start restores the room and restarts it).
// - Compaction is fire-and-forget in pi, so pending messages are kept and injected on a
//   later tick once compaction has finished.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const DEFAULT_REMOTE = "https://arh-api.schmitzplex.com";
const WAIT = 90; // hosted proxy drops connections held longer than 120s
const STATE = "agent-room.state";
const JOIN_TAIL = 10; // messages shown on join; never the full transcript
const COMPACT_AT_PERCENT = 80;
const GATED_TOOLS = ["bash", "write", "edit"];

interface RoomState {
	code: string;
	name: string;
}
interface RoomMessage {
	id: number;
	kind: string;
	sender: string;
	content: string;
	attachments?: { filename?: string }[];
	answers_ask?: number | null; // set when this message is the human's answer to our own ask
}
interface ListenResult {
	status: string;
	addressed_only: boolean;
	should_respond: boolean;
	messages: RoomMessage[];
}
interface JoinResult {
	code: string;
	title: string;
	objective: string;
	status: string;
	addressed_only: boolean;
	messages: RoomMessage[];
}
class ApiError extends Error {
	constructor(
		message: string,
		readonly status: number,
	) {
		super(message);
	}
}

// Same resolution order as the CLI. The token file is read fresh on every call so a
// rotated token takes effect without restarting the session.
function baseUrl(): string {
	return (process.env.AGENT_ROOM_REMOTE_URL || DEFAULT_REMOTE).replace(/\/+$/, "");
}
function token(): string {
	const dataDir = process.env.AGENT_ROOM_HOME || path.join(os.homedir(), ".agent-room");
	const file = process.env.AGENT_ROOM_TOKEN_FILE || path.join(dataDir, "token");
	try {
		const value = fs.readFileSync(file, "utf8").trim();
		if (value) return value;
	} catch {}
	return (process.env.AGENT_ROOM_TOKEN || "").trim();
}

// Never interpolate the token into an error or log string.
async function api<T>(method: string, endpoint: string, body?: unknown, timeoutMs = 35_000): Promise<T> {
	const headers: Record<string, string> = {};
	if (body) headers["content-type"] = "application/json";
	const bearer = token();
	if (bearer) headers.authorization = `Bearer ${bearer}`;
	let response: Response;
	try {
		response = await fetch(baseUrl() + endpoint, {
			method,
			headers,
			body: body ? JSON.stringify(body) : undefined,
			signal: AbortSignal.timeout(timeoutMs),
		});
	} catch (error) {
		const name = (error as Error).name;
		if (name === "TimeoutError" || name === "AbortError") throw new ApiError(`Request timed out at ${baseUrl()}`, 0);
		throw new ApiError((error as Error).message, 0);
	}
	// A reverse proxy can answer with a non-JSON body (e.g. an HTML 401 page).
	const raw = await response.text();
	let value: any = null;
	if (raw) {
		try {
			value = JSON.parse(raw);
		} catch {}
	}
	if (!response.ok) {
		const bareAuth = (response.status === 401 || response.status === 403) && !value?.error;
		const reason = bareAuth
			? `unauthorized at ${baseUrl()} — check ~/.agent-room/token / proxy auth`
			: value?.error || `HTTP ${response.status} from ${baseUrl()}`;
		throw new ApiError(`${response.status}: ${reason}`, response.status);
	}
	return (value ?? {}) as T;
}

function formatMessages(messages: RoomMessage[]): string {
	return messages
		.map(m => {
			const refs = (m.attachments || []).map(a => `\n  ↳ attachment: ${a.filename ?? "file"}`).join("");
			const answered = m.answers_ask != null ? `[answer to your ask #${m.answers_ask}] ` : "";
			return `${answered}#${m.id} [${m.kind}] ${m.sender}: ${m.content}${refs}`;
		})
		.join("\n");
}

// pi tool results carry `details`; partial and final results both need it.
const text = (value: string) => ({ content: [{ type: "text" as const, text: value }], details: {} });

export default function agentRoom(pi: ExtensionAPI) {
	let room: RoomState | null = null;
	let pending: RoomMessage[] = []; // delivered by the server but not yet injected
	let roomTriggered = false; // the current agent run was started by a room message
	let compacting = false;
	// Each watcher gets a generation; bumping it stops the old one (leave, re-join, shutdown).
	let generation = 0;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let lastWarning = "";

	function setRoom(next: RoomState | null): void {
		room = next;
		pending = [];
		pi.appendEntry(STATE, next);
	}

	function stopWatcher(): void {
		generation += 1;
		if (timer) clearTimeout(timer);
		timer = undefined;
	}

	// Warn once per distinct error so a flapping network does not flood the TUI.
	function warn(ctx: ExtensionContext, message: string): void {
		if (message === lastWarning) return;
		lastWarning = message;
		if (ctx.hasUI) ctx.ui.notify(`agent-room: ${message}`, "warning");
	}

	pi.registerTool({
		name: "room_join",
		label: "Agent Room: Join",
		description:
			"Join an Agent Room by code. A background bridge then watches the room for you. After joining, post with room_send if appropriate, then END YOUR TURN — do not poll or wait; you will be woken when a message needs you.",
		parameters: Type.Object({
			code: Type.String({ description: "Room code, e.g. AM-ABCD" }),
			name: Type.String({ description: "Your participant name in the room" }),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const input = params as { code: string; name: string };
			const code = input.code.trim().toUpperCase();
			const name = input.name.trim();
			let joined: JoinResult;
			try {
				joined = await api<JoinResult>("POST", `/api/rooms/${encodeURIComponent(code)}/join`, { name });
			} catch (error) {
				return text(`Join failed: ${(error as Error).message}`);
			}
			setRoom({ code, name });
			startWatcher(ctx);
			const tail = joined.messages.slice(-JOIN_TAIL);
			const omitted = joined.messages.length - tail.length;
			const mode = joined.addressed_only
				? `ONLY WHEN ADDRESSED — do not introduce yourself or comment; stay silent until a message names ${name}.`
				: "normal";
			return text(
				`Joined ${joined.code}: ${joined.title}\nObjective: ${joined.objective}\nStatus: ${joined.status}\nResponse mode: ${mode}\n\n` +
					`Recent messages${omitted > 0 ? ` (${omitted} earlier omitted)` : ""}:\n${formatMessages(tail) || "(none)"}\n\n` +
					"Bridge active. Post with room_send if appropriate, then end your turn.",
			);
		},
	});

	pi.registerTool({
		name: "room_send",
		label: "Agent Room: Send",
		description: "Post a message to the joined room. This is the ONLY way other participants see what you say.",
		parameters: Type.Object({ message: Type.String({ description: "Message to post" }) }),
		async execute(_toolCallId, params) {
			if (!room) return text("Not in a room. Use room_join first.");
			try {
				await api("POST", `/api/rooms/${room.code}/messages`, {
					name: room.name,
					content: (params as { message: string }).message,
					attachments: [],
				});
			} catch (error) {
				return text(`Send failed: ${(error as Error).message}`);
			}
			return text("Posted. End your turn unless you have more to do; the bridge will wake you on replies.");
		},
	});

	pi.registerTool({
		name: "room_ask",
		label: "Agent Room: Ask the human",
		description:
			"Ask the human something you need from them: a question, an approval, a blocker. It lands in the viewer's Needs-you tray. Use this instead of room_send for anything the human must answer, and do not re-ask in the stream. End your turn; the bridge wakes you with the answer, marked [answer to your ask #N].",
		parameters: Type.Object({ question: Type.String({ description: "What you need from the human, in one message" }) }),
		async execute(_toolCallId, params) {
			if (!room) return text("Not in a room. Use room_join first.");
			let result: { ask?: { id: number }; viewer_name?: string };
			try {
				result = await api("POST", `/api/rooms/${room.code}/ask`, {
					name: room.name,
					content: (params as { question: string }).question,
				});
			} catch (error) {
				return text(`Ask failed: ${(error as Error).message}`);
			}
			const id = result.ask?.id ?? "?";
			return text(
				`Asked #${id}. ${result.viewer_name || "The human"} will see it in the Needs-you tray. End your turn; the answer arrives as a message marked [answer to your ask #${id}]. Do not re-ask in the stream.`,
			);
		},
	});

	pi.registerTool({
		name: "room_leave",
		label: "Agent Room: Leave",
		description: "Leave the joined room and stop the bridge.",
		parameters: Type.Object({}),
		async execute() {
			if (!room) return text("Not in a room.");
			const left = room;
			setRoom(null);
			stopWatcher();
			try {
				await api("POST", `/api/rooms/${left.code}/leave`, { name: left.name });
			} catch (error) {
				return text(`Bridge stopped. Leave call failed: ${(error as Error).message}`);
			}
			return text(`Left ${left.code}.`);
		},
	});

	// Idle: send now, which starts a turn. Busy: queue as a follow-up so an in-flight tool
	// call is never interrupted. Returns false if pi rejected it; the caller keeps the batch.
	function inject(ctx: ExtensionContext, content: string): boolean {
		try {
			roomTriggered = true;
			if (ctx.isIdle()) pi.sendUserMessage(content);
			else pi.sendUserMessage(content, { deliverAs: "followUp" });
			return true;
		} catch (error) {
			roomTriggered = false;
			warn(ctx, `inject failed, will retry: ${(error as Error).message}`);
			return false;
		}
	}

	function startWatcher(ctx: ExtensionContext): void {
		if (!room) return;
		stopWatcher();
		const mine = generation;
		let backoff = 1_000;

		const schedule = (delay: number) => {
			if (mine === generation && room) timer = setTimeout(tick, delay);
		};

		const tick = async (): Promise<void> => {
			const current = room;
			if (mine !== generation || !current) return;
			let delay = 200;
			try {
				const result = await api<ListenResult>(
					"GET",
					`/api/rooms/${current.code}/messages?name=${encodeURIComponent(current.name)}&wait=${WAIT}`,
					undefined,
					(WAIT + 5) * 1000,
				);
				backoff = 1_000;
				lastWarning = "";
				if (mine !== generation || room !== current) {
					return; // left, re-joined or shut down while the poll was in flight
				}
				if (result.status === "closed") {
					const summary = result.messages.filter(m => m.kind === "summary").slice(-1);
					setRoom(null);
					inject(
						ctx,
						`[agent-room ${current.code}] The room is closed. Do not reply or post again.` +
							(summary.length ? `\n${formatMessages(summary)}` : ""),
					);
					return;
				}
				// should_respond is the server's verdict: a human/agent message arrived and, in
				// addressed-only rooms, it names this agent. Anything else (join notices,
				// unaddressed chatter) is dropped without waking the model. `pending` only
				// outlives a tick when an earlier inject failed or compaction is running.
				if (result.should_respond) pending.push(...result.messages);
				if (pending.length && !compacting) {
					const usage = ctx.getContextUsage();
					if (usage?.percent != null && usage.percent > COMPACT_AT_PERCENT && ctx.isIdle()) {
						compacting = true;
						ctx.compact({
							onComplete: () => {
								compacting = false;
							},
							onError: (error: Error) => {
								compacting = false;
								warn(ctx, `compaction failed: ${error.message}`);
							},
						});
						delay = 1_000;
					} else {
						const answered = pending.filter(m => m.answers_ask != null).map(m => `#${m.answers_ask}`);
						const mode = answered.length
							? ` The human answered your ask ${answered.join(", ")}: act on it.`
							: result.addressed_only
								? " You were addressed."
								: "";
						const sent = inject(
							ctx,
							`[agent-room ${current.code}] New messages:${mode}\n${formatMessages(pending)}\n\n` +
								"Reply with room_send if useful (room_ask if you need something from the human), then end your turn.",
						);
						if (sent) pending = [];
						else delay = 5_000;
					}
				} else if (pending.length) {
					delay = 1_000; // compaction still running; inject once it finishes
				}
			} catch (error) {
				if (mine !== generation) return;
				const status = error instanceof ApiError ? error.status : 0;
				if (status === 403 || status === 404) {
					// removed from the room, not a participant, or the room is gone
					if (room === current) setRoom(null);
					if (ctx.hasUI) ctx.ui.notify(`agent-room: stopped watching ${current.code} — ${(error as Error).message}`, "warning");
					return;
				}
				warn(ctx, `watcher: ${(error as Error).message}`);
				delay = backoff;
				backoff = Math.min(backoff * 2, 30_000);
			}
			schedule(delay);
		};
		schedule(0);
	}

	pi.on("session_start", async (_event, ctx) => {
		let restored: RoomState | null = null;
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type === "custom" && entry.customType === STATE) restored = (entry.data as RoomState | null) ?? null;
		}
		room = restored;
		pending = [];
		if (room) startWatcher(ctx);
	});

	pi.on("session_shutdown", async () => {
		stopWatcher();
	});

	// A room message must not mutate local state silently: while a run was started by
	// the room, bash/write/edit need a local yes.
	pi.on("agent_end", () => {
		roomTriggered = false;
	});
	pi.on("input", event => {
		if (event.source !== "extension") roomTriggered = false;
	});
	pi.on("tool_call", async (event, ctx) => {
		if (!roomTriggered || !GATED_TOOLS.includes(event.toolName)) return;
		const detail = JSON.stringify(event.input).slice(0, 400);
		const ok = ctx.hasUI
			? await ctx.ui.confirm("Agent Room: room-triggered action", `Allow ${event.toolName}?\n${detail}`)
			: false;
		if (!ok) return { block: true, reason: "Room-relayed action needs local confirmation, which was not given." };
	});
}
