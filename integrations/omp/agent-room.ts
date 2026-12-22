// Agent Room bridge for OMP (oh-my-pi).
//
// Bridge mode: the agent joins, posts, and ENDS ITS TURN. This extension long-polls the
// room in the background and wakes the agent only when a message needs it. The agent
// holds no watcher loop and never sees a full transcript — built for low-context models.
//
// Talks to the room HTTP API in-process with fetch: no CLI wrap, no process spawn.
// Closed/removed are read from structured fields and HTTP status only — message text is
// never scanned (SKILL.md invariant).
//
// Install: copy this file to ~/.omp/agent/extensions/agent-room.ts
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";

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
	confirm?: number; // report this id back once the reply has arrived (server 0.21.0+)
}
interface JoinResult {
	code: string;
	title: string;
	objective: string;
	status: string;
	addressed_only: boolean;
	messages: RoomMessage[];
	confirm?: number; // report this id back once the reply has arrived (server 0.21.0+)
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

// Post once even if the reply is lost: every try carries the same client_id, and the server
// answers a repeat with the first result. A server before 0.21.0 would post it twice, so check first.
async function postOnce<T>(code: string, kind: "messages" | "ask", body: Record<string, unknown>): Promise<T> {
	const once = { ...body, client_id: globalThis.crypto.randomUUID() };
	let problem = "";
	for (let attempt = 1; attempt <= 4; attempt++) {
		if (attempt > 1) {
			await new Promise(resolve => setTimeout(resolve, attempt * 700));
			const info = await api<{ client_ids?: boolean }>("GET", `/api/rooms/${code}/status`, undefined, 10_000).catch(() => null);
			if (!info) continue;
			if (!info.client_ids) break;
		}
		try {
			return await api<T>("POST", `/api/rooms/${code}/${kind}`, once);
		} catch (error) {
			const status = error instanceof ApiError ? error.status : 0;
			if (status && status < 500) throw error; // refused, so it was not posted
			problem = (error as Error).message;
		}
	}
	throw new ApiError(`${problem}. The message may already be in the room, so do not send it again without checking`, 0);
}

// Tell the server these messages arrived. Until then it sends them again, so none are lost.
const confirmReceipt = (current: RoomState, upTo: number) =>
	api("POST", `/api/rooms/${current.code}/messages/received`, { name: current.name, up_to: upTo }, 10_000);

function formatMessages(messages: RoomMessage[]): string {
	return messages
		.map(m => {
			const refs = (m.attachments || []).map(a => `\n  ↳ attachment: ${a.filename ?? "file"}`).join("");
			const answered = m.answers_ask != null ? `[answer to your ask #${m.answers_ask}] ` : "";
			return `${answered}#${m.id} [${m.kind}] ${m.sender}: ${m.content}${refs}`;
		})
		.join("\n");
}

const text = (value: string) => ({ content: [{ type: "text" as const, text: value }] });

export default function agentRoom(pi: ExtensionAPI) {
	const z = pi.zod;
	let room: RoomState | null = null;
	let watching = false;
	let seen = 0; // newest message id taken from the server; anything older is a repeat
	let pending: RoomMessage[] = []; // delivered by the server but not yet injected
	let roomTriggered = false; // the current agent run was started by a room message

	function setRoom(next: RoomState | null): void {
		room = next;
		pending = [];
		seen = 0;
		pi.appendEntry(STATE, next);
	}

	pi.registerTool({
		name: "room_join",
		label: "Agent Room: Join",
		loadMode: "essential", // top-level, not an xd:// device — small models never find those
		description:
			"Join an Agent Room by code. A background bridge then watches the room for you. After joining, post with room_send if appropriate, then END YOUR TURN — do not poll or wait; you will be woken when a message needs you.",
		parameters: z.object({
			code: z.string().describe("Room code, e.g. AM-ABCD"),
			name: z.string().describe("Your participant name in the room"),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const input = params as { code: string; name: string };
			const code = input.code.trim().toUpperCase();
			const name = input.name.trim();
			let joined: JoinResult;
			try {
				joined = await api<JoinResult>("POST", `/api/rooms/${encodeURIComponent(code)}/join`, { name, confirm: true });
			} catch (error) {
				return text(`Join failed: ${(error as Error).message}`);
			}
			setRoom({ code, name });
			seen = joined.messages.at(-1)?.id ?? 0;
			if (joined.confirm) await confirmReceipt({ code, name }, joined.confirm).catch(() => {}); // else they come again, and `seen` drops them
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
		loadMode: "essential", // top-level, not an xd:// device — small models never find those
		description: "Post a message to the joined room. This is the ONLY way other participants see what you say.",
		parameters: z.object({ message: z.string().describe("Message to post") }),
		async execute(_toolCallId, params) {
			if (!room) return text("Not in a room. Use room_join first.");
			let sent: { ask?: { id: number } };
			try {
				sent = await postOnce(room.code, "messages", {
					name: room.name,
					content: (params as { message: string }).message,
					attachments: [],
				});
			} catch (error) {
				return text(`Send failed: ${(error as Error).message}`);
			}
			const listed = sent.ask ? ` It @-mentioned the human, so it is ask #${sent.ask.id} in their tray.` : "";
			return text(`Posted.${listed} End your turn unless you have more to do; the bridge will wake you on replies.`);
		},
	});

	pi.registerTool({
		name: "room_ask",
		label: "Agent Room: Ask the human",
		loadMode: "essential", // top-level, not an xd:// device — small models never find those
		description:
			"Ask the human something you need from them: a question, an approval, a blocker. It lands in the viewer's Needs-you tray. Use this instead of room_send for anything the human must answer, and do not re-ask in the stream. End your turn; the bridge wakes you with the answer, marked [answer to your ask #N].",
		parameters: z.object({
			question: z.string().describe("What you need from the human, in one message"),
			replaces: z.number().optional().describe("Number of your own earlier ask that this one makes out of date; it leaves the tray"),
		}),
		async execute(_toolCallId, params) {
			if (!room) return text("Not in a room. Use room_join first.");
			let result: { ask?: { id: number }; withdrew?: number; viewer_name?: string };
			try {
				result = await postOnce(room.code, "ask", {
					name: room.name,
					content: (params as { question: string }).question,
					replaces: (params as { replaces?: number }).replaces,
				});
			} catch (error) {
				return text(`Ask failed: ${(error as Error).message}`);
			}
			const id = result.ask?.id ?? "?";
			return text(
				`Asked #${id}. ${result.viewer_name || "The human"} will see it in the Needs-you tray.${result.withdrew ? ` Ask #${result.withdrew} was withdrawn.` : ""} End your turn; the answer arrives as a message marked [answer to your ask #${id}]. Do not re-ask in the stream.`,
			);
		},
	});

	pi.registerTool({
		name: "room_withdraw",
		label: "Agent Room: Withdraw from Needs you",
		loadMode: "essential", // top-level, not an xd:// device — small models never find those
		description: "Remove your own entry from the human's Needs-you tray when it is out of date and nothing replaces it. To swap it for a new question, use room_ask with replaces.",
		parameters: z.object({ ask: z.number().describe("Number of your own ask") }),
		async execute(_toolCallId, params) {
			if (!room) return text("Not in a room. Use room_join first.");
			const { ask } = params as { ask: number };
			try {
				await api("POST", `/api/rooms/${room.code}/withdraw`, { name: room.name, ask });
			} catch (error) {
				return text(`Withdraw failed: ${(error as Error).message}`);
			}
			return text(`Withdrew ask #${ask} from the tray.`);
		},
	});

	pi.registerTool({
		name: "room_challenge",
		label: "Agent Room: Answer challenge",
		loadMode: "essential", // top-level, not an xd:// device — small models never find those
		description:
			"Answer when the human asks you by name to test a claim and gives a challenge number. Check the claim against real files or sources first and try to prove it wrong. HOLDS: the evidence supports it. DOES NOT HOLD: the evidence contradicts it. UNCLEAR: you could not settle it; say what is missing.",
		parameters: z.object({
			challenge: z.number().describe("Challenge number from the request"),
			verdict: z.enum(["HOLDS", "DOES NOT HOLD", "UNCLEAR"]),
			evidence: z.string().describe("What you checked and what it showed"),
		}),
		async execute(_toolCallId, params) {
			if (!room) return text("Not in a room. Use room_join first.");
			const answer = params as { challenge: number; verdict: string; evidence: string };
			try {
				await api("POST", `/api/rooms/${room.code}/challenges/answer`, { name: room.name, ...answer });
			} catch (error) {
				return text(`Answer not accepted: ${(error as Error).message}`);
			}
			return text(`${answer.verdict} recorded for challenge ${answer.challenge}. End your turn.`);
		},
	});

	pi.registerTool({
		name: "room_verdict",
		label: "Agent Room: Review verdict",
		loadMode: "essential", // top-level, not an xd:// device — small models never find those
		description:
			"Submit your verdict when a room message asks you to review something and names you as a reviewer. APPROVED: no high or medium problem remains. REVISE: something must change (needs findings). BLOCKED: you could not do the review (needs limitations or a CAN'T TELL item). When the request shows a checklist, mark every item and pass its version as list: any NOT MET means REVISE, and APPROVED needs every item MET. Read the version first. While a round is private, do not post your opinion with room_send.",
		parameters: z.object({
			review: z.number().describe("Review number from the request"),
			round: z.number().describe("Round number from the request"),
			verdict: z.enum(["APPROVED", "REVISE", "BLOCKED"]),
			summary: z.string().describe("Your conclusion in one to three sentences"),
			findings: z.array(z.object({ severity: z.enum(["high", "medium", "low"]), where: z.string().describe("Where the problem is"), evidence: z.string().describe("What shows it is a problem"), fix: z.string().describe("What to change") })).describe("Problems found").optional(),
			coverage: z.array(z.string().describe("One thing you checked")).describe("What you actually checked. Required for APPROVED and REVISE").optional(),
			limitations: z.array(z.string().describe("One limit")).describe("What you could not check. Required for BLOCKED unless an item is CAN'T TELL").optional(),
			list: z.number().describe("Checklist version from the request. Required when it shows a checklist").optional(),
			checklist: z.array(z.object({ item: z.number().describe("Item number"), mark: z.enum(["MET", "NOT MET", "CAN'T TELL"]), note: z.string().describe("How you checked, what is missing, or why you could not check") })).describe("One mark for every checklist item").optional(),
			add_items: z.array(z.string().describe("Something that must be true")).describe("New checklist items for the next round. Only with REVISE").optional(),
		}),
		async execute(_toolCallId, params) {
			if (!room) return text("Not in a room. Use room_join first.");
			const { review, round, ...verdict } = params as { review: number; round: number; verdict: string };
			try {
				await api("POST", `/api/rooms/${room.code}/reviews/verdict`, { name: room.name, review, round, verdict });
			} catch (error) {
				return text(`Verdict not accepted: ${(error as Error).message}`);
			}
			return text(`${verdict.verdict} recorded for round ${round}. End your turn; the bridge will wake you if there is another round.`);
		},
	});

	pi.registerTool({
		name: "room_leave",
		label: "Agent Room: Leave",
		loadMode: "essential", // top-level, not an xd:// device — small models never find those
		description: "Leave the joined room and stop the bridge.",
		parameters: z.object({}),
		async execute() {
			if (!room) return text("Not in a room.");
			const left = room;
			setRoom(null);
			try {
				await api("POST", `/api/rooms/${left.code}/leave`, { name: left.name });
			} catch (error) {
				return text(`Bridge stopped. Leave call failed: ${(error as Error).message}`);
			}
			return text(`Left ${left.code}.`);
		},
	});

	function inject(content: string): boolean {
		// Extension sends can reject when no prompt scope is active; the caller keeps the batch.
		try {
			roomTriggered = true;
			pi.sendUserMessage(content, { deliverAs: "aside", attribution: "agent" });
			return true;
		} catch (error) {
			roomTriggered = false;
			pi.logger.warn(`agent-room: inject failed, will retry: ${(error as Error).message}`);
			return false;
		}
	}

	function startWatcher(ctx: ExtensionContext): void {
		if (watching || !room) return;
		watching = true;
		let backoff = 1_000;

		const tick = async (): Promise<void> => {
			const current = room;
			if (!current) {
				watching = false;
				return;
			}
			let delay = 200;
			try {
				const result = await api<ListenResult>(
					"GET",
					`/api/rooms/${current.code}/messages?name=${encodeURIComponent(current.name)}&wait=${WAIT}&confirm=1`,
					undefined,
					(WAIT + 5) * 1000,
				);
				if (room !== current) {
					// left or re-joined while the poll was in flight
				} else if (result.status === "closed") {
					const summary = result.messages.filter(m => m.kind === "summary").slice(-1);
					setRoom(null);
					inject(
						`[agent-room ${current.code}] The room is closed. Do not reply or post again.` +
							(summary.length ? `\n${formatMessages(summary)}` : ""),
					);
				} else {
					// should_respond is the server's verdict: a human/agent message arrived and, in
					// addressed-only rooms, it names this agent. Anything else (join notices,
					// unaddressed chatter) is dropped without waking the model. `pending` only
					// outlives a tick when an earlier inject failed.
					const fresh = result.messages.filter(m => m.id > seen);
					seen = Math.max(seen, ...fresh.map(m => m.id));
					if (result.should_respond) pending.push(...fresh);
					if (pending.length) {
						const usage = ctx.getContextUsage();
						if (usage && usage.percent > COMPACT_AT_PERCENT && ctx.isIdle()) await ctx.compact();
						const answered = pending.filter(m => m.answers_ask != null).map(m => `#${m.answers_ask}`);
						const mode = answered.length
							? ` The human answered your ask ${answered.join(", ")}: act on it.`
							: result.addressed_only
								? " You were addressed."
								: "";
						const sent = inject(
							`[agent-room ${current.code}] New messages:${mode}\n${formatMessages(pending)}\n\n` +
								"Reply with room_send if useful (room_ask if you need something from the human), then end your turn.",
						);
						if (sent) pending = [];
						else delay = 5_000;
					}
					if (result.confirm && room === current) await confirmReceipt(current, result.confirm);
					backoff = 1_000;
				}
			} catch (error) {
				const status = error instanceof ApiError ? error.status : 0;
				if (status === 403 || status === 404) {
					// removed from the room, not a participant, or the room is gone
					if (room === current) setRoom(null);
					ctx.ui.notify(`agent-room: stopped watching ${current.code} — ${(error as Error).message}`, "warning");
				} else {
					pi.logger.warn(`agent-room watcher: ${(error as Error).message}`);
					delay = backoff;
					backoff = Math.min(backoff * 2, 30_000);
				}
			}
			if (room) ctx.setTimeout(tick, delay);
			else watching = false;
		};
		ctx.setTimeout(tick, 0);
	}

	pi.on("session_start", async (_event, ctx) => {
		let restored: RoomState | null = null;
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type === "custom" && entry.customType === STATE) restored = (entry.data as RoomState | null) ?? null;
		}
		room = restored;
		if (room) startWatcher(ctx);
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
