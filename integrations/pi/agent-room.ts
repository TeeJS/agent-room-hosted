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
// - Wake-up uses sendUserMessage instead of omp's `aside` delivery. Room messages that arrive
//   while pi is busy are held and delivered as one batch once it is idle.
// - room_attachment reads attachments (text inline, images for vision models, other files saved).
// - The approval gate has an allowlist for read-only bash (see "Allowlist" below) and a
//   "for the rest of this session" option.
// - The watcher uses a plain timer and stops on session_shutdown (pi rebinds extensions on
//   new/resume/fork/reload; session_start restores the room and restarts it).
// - Compaction is fire-and-forget in pi, so pending messages are kept and injected on a
//   later tick once compaction has finished.
import * as crypto from "node:crypto";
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
	attachments?: { id?: string; filename?: string; content_type?: string; size?: number }[];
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
			const refs = (m.attachments || [])
				.map(a => `\n  ↳ attachment: ${a.filename ?? "file"}${a.id ? ` (read with room_attachment id=${a.id})` : ""}`)
				.join("");
			const answered = m.answers_ask != null ? `[answer to your ask #${m.answers_ask}] ` : "";
			return `${answered}#${m.id} [${m.kind}] ${m.sender}: ${m.content}${refs}`;
		})
		.join("\n");
}

// ---- Allowlist for room-triggered bash -----------------------------------------------------
//
// While a run was started by a room message, bash/write/edit ask for a local yes. Read-only
// bash commands on this list skip the prompt. The list lives in
// ~/.pi/agent/agent-room-allow.json as {"allow": ["ls", "git status", ...]} and is read fresh on
// every call; without a valid file the defaults below apply. An entry matches when the command
// starts with its words; extra arguments are allowed unless they are on DENY_ARGS.
//
// A command skips the prompt only if EVERY part of it (split on ; & | && ||) matches, and it
// contains no redirection, command substitution or newline. Anything else asks as before.
// write and edit always ask.
const ALLOW_FILE = path.join(os.homedir(), ".pi", "agent", "agent-room-allow.json");
const DEFAULT_ALLOW = [
	"ls",
	"pwd",
	"which",
	"type",
	"echo",
	"printf",
	"cat",
	"head",
	"tail",
	"wc",
	"file",
	"stat",
	"du",
	"df",
	"basename",
	"dirname",
	"realpath",
	"cut",
	"diff",
	"grep",
	"rg",
	"fd",
	"git status",
	"git log",
	"git diff",
	"git show",
	"git blame",
	"git ls-files",
	"git rev-parse",
	"git remote -v",
	"git branch --show-current",
];
// Arguments that make an otherwise read-only command run programs or write files.
// `short`: single-letter flags (also caught inside clusters like -Hx); `long`: prefixes.
const DENY_ARGS: Record<string, { short?: string; long?: string[] }> = {
	rg: { short: "z", long: ["--pre", "--search-zip"] },
	fd: { short: "xX", long: ["--exec", "--exec-batch"] },
	git: { long: ["--output", "--ext-diff", "--textconv"] },
	diff: { long: ["--to-file", "--from-file"] },
};
const UNSAFE_SYNTAX = /[<>`\r\n]|\$\(/;

function allowList(): string[][] {
	try {
		const parsed = JSON.parse(fs.readFileSync(ALLOW_FILE, "utf8")) as { allow?: unknown };
		if (Array.isArray(parsed.allow) && parsed.allow.every(e => typeof e === "string")) {
			return (parsed.allow as string[]).map(e => e.trim().split(/\s+/)).filter(w => w[0]);
		}
	} catch {}
	return DEFAULT_ALLOW.map(e => e.split(/\s+/));
}

const unquote = (word: string) => word.replace(/^(['"])(.*)\1$/, "$2");

function partAllowed(part: string, allow: string[][]): boolean {
	const words = part.trim().split(/\s+/).filter(Boolean).map(unquote);
	if (!words.length) return true; // empty part, e.g. a trailing ";"
	const deny = DENY_ARGS[words[0]!];
	if (deny) {
		for (const word of words.slice(1)) {
			if (deny.long?.some(prefix => word.startsWith(prefix))) return false;
			if (deny.short && /^-[^-]/.test(word) && [...word.slice(1)].some(c => deny.short!.includes(c))) return false;
		}
	}
	return allow.some(entry => entry.length <= words.length && entry.every((w, i) => words[i] === w));
}

function isAllowlisted(command: string): boolean {
	if (!command || UNSAFE_SYNTAX.test(command)) return false;
	const allow = allowList();
	return command.split(/&&|\|\||[;&|]/).every(part => partAllowed(part, allow));
}

const YES = "Yes";
const YES_SESSION = "Yes, and allow this exact command for the rest of this session";
const NO = "No";

// ---- Attachments ----------------------------------------------------------------------------
const MAX_INLINE_CHARS = 50_000;

// Saved copies go to the OS temp folder, one folder per room; the filename is reduced to a
// safe base name so a hostile name cannot escape the folder. Returns the path.
function saveAttachment(code: string, id: string, filename: string, buffer: Buffer): string {
	const dir = path.join(os.tmpdir(), "agent-room", code.replace(/[^A-Za-z0-9-]/g, "_"));
	fs.mkdirSync(dir, { recursive: true });
	const safe = path.basename(filename).replace(/[^\w.\- ]/g, "_") || id;
	const file = path.join(dir, `${id}-${safe}`);
	fs.writeFileSync(file, buffer);
	return file;
}

// pi tool results carry `details`; partial and final results both need it.
const text = (value: string) => ({ content: [{ type: "text" as const, text: value }], details: {} });

export default function agentRoom(pi: ExtensionAPI) {
	let room: RoomState | null = null;
	let seen = 0; // newest message id taken from the server; anything older is a repeat
	let pending: RoomMessage[] = []; // delivered by the server but not yet injected
	let roomTriggered = false; // the current agent run was started by a room message
	let compacting = false;
	let addressedOnly = false; // last addressed_only verdict, for the wake-up wording
	const sessionAllowed = new Set<string>(); // exact commands allowed "for this session"
	// Each watcher gets a generation; bumping it stops the old one (leave, re-join, shutdown).
	let generation = 0;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let lastWarning = "";

	function setRoom(next: RoomState | null): void {
		room = next;
		pending = [];
		seen = 0;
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
		description: "Post a message to the joined room. This is the ONLY way other participants see what you say.",
		parameters: Type.Object({ message: Type.String({ description: "Message to post" }) }),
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
		description:
			"Ask the human something you need from them: a question, an approval, a blocker. It lands in the viewer's Needs-you tray. Use this instead of room_send for anything the human must answer, and do not re-ask in the stream. End your turn; the bridge wakes you with the answer, marked [answer to your ask #N].",
		parameters: Type.Object({
			question: Type.String({ description: "What you need from the human, in one message" }),
			replaces: Type.Optional(Type.Number({ description: "Number of your own earlier ask that this one makes out of date; it leaves the tray" })),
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
		description: "Remove your own entry from the human's Needs-you tray when it is out of date and nothing replaces it. To swap it for a new question, use room_ask with replaces.",
		parameters: Type.Object({ ask: Type.Number({ description: "Number of your own ask" }) }),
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
		description:
			"Answer when the human asks you by name to test a claim and gives a challenge number. Check the claim against real files or sources first and try to prove it wrong. HOLDS: the evidence supports it. DOES NOT HOLD: the evidence contradicts it. UNCLEAR: you could not settle it; say what is missing.",
		parameters: Type.Object({
			challenge: Type.Number({ description: "Challenge number from the request" }),
			verdict: Type.Union([Type.Literal("HOLDS"), Type.Literal("DOES NOT HOLD"), Type.Literal("UNCLEAR")]),
			evidence: Type.String({ description: "What you checked and what it showed" }),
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
		description:
			"Submit your verdict when a room message asks you to review something and names you as a reviewer. APPROVED: no high or medium problem remains. REVISE: something must change (needs findings). BLOCKED: you could not do the review (needs limitations or a CAN'T TELL item). When the request shows a checklist, mark every item and pass its version as list: any NOT MET means REVISE, and APPROVED needs every item MET. Read the version first. While a round is private, do not post your opinion with room_send.",
		parameters: Type.Object({
			review: Type.Number({ description: "Review number from the request" }),
			round: Type.Number({ description: "Round number from the request" }),
			verdict: Type.Union([Type.Literal("APPROVED"), Type.Literal("REVISE"), Type.Literal("BLOCKED")]),
			summary: Type.String({ description: "Your conclusion in one to three sentences" }),
			findings: Type.Optional(Type.Array(Type.Object({ severity: Type.Union([Type.Literal("high"), Type.Literal("medium"), Type.Literal("low")]), where: Type.String({ description: "Where the problem is" }), evidence: Type.String({ description: "What shows it is a problem" }), fix: Type.String({ description: "What to change" }) }), { description: "Problems found" })),
			coverage: Type.Optional(Type.Array(Type.String({ description: "One thing you checked" }), { description: "What you actually checked. Required for APPROVED and REVISE" })),
			limitations: Type.Optional(Type.Array(Type.String({ description: "One limit" }), { description: "What you could not check. Required for BLOCKED unless an item is CAN'T TELL" })),
			list: Type.Optional(Type.Number({ description: "Checklist version from the request. Required when it shows a checklist" })),
			checklist: Type.Optional(Type.Array(Type.Object({ item: Type.Number({ description: "Item number" }), mark: Type.Union([Type.Literal("MET"), Type.Literal("NOT MET"), Type.Literal("CAN'T TELL")]), note: Type.String({ description: "How you checked, what is missing, or why you could not check" }) }), { description: "One mark for every checklist item" })),
			add_items: Type.Optional(Type.Array(Type.String({ description: "Something that must be true" }), { description: "New checklist items for the next round. Only with REVISE" })),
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
		name: "room_attachment",
		label: "Agent Room: Read attachment",
		description:
			"Read a file attached to a room message, by the id shown after 'attachment:' in the message. Text and Markdown come back inline; images come back as an image if your model accepts images; PDFs are saved to a local file whose path is returned.",
		parameters: Type.Object({
			id: Type.String({ description: "Attachment id, as shown in the room message" }),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const current = room; // captured: the room can change while the download runs
			if (!current) return text("Not in a room. Use room_join first.");
			const id = (params as { id: string }).id.trim().replace(/^#/, "");
			// Same per-agent gate as the CLI's `fetch`: AGENT_ROOM_ATTACH_MODE = full | docs-only | none.
			const attachMode = (process.env.AGENT_ROOM_ATTACH_MODE || "full").trim().toLowerCase();
			if (attachMode === "none") return text("Blocked: this agent's attachment mode is 'none'.");
			// Raw fetch, not api(): api() reads bodies as text and would corrupt binary files.
			const headers: Record<string, string> = {};
			const bearer = token();
			if (bearer) headers.authorization = `Bearer ${bearer}`;
			let response: Response;
			try {
				response = await fetch(`${baseUrl()}/api/rooms/${current.code}/attachments/${encodeURIComponent(id)}`, {
					headers,
					signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(60_000)]) : AbortSignal.timeout(60_000),
				});
			} catch (error) {
				return text(`Could not fetch ${id}: ${(error as Error).message}`);
			}
			if (!response.ok) {
				let reason = `HTTP ${response.status} from ${baseUrl()}`;
				try {
					const parsed = JSON.parse(await response.text());
					if (parsed?.error) reason = `${response.status}: ${parsed.error}`;
				} catch {}
				return text(`Could not fetch ${id}: ${reason}`);
			}
			// Type comes from the server, never from the agent, so it cannot be spoofed.
			const contentType = (response.headers.get("content-type") || "application/octet-stream").split(";")[0]!.trim();
			if (attachMode === "docs-only" && contentType.startsWith("image/")) {
				await response.body?.cancel().catch(() => undefined);
				return text(`Blocked: this agent is docs-only; image attachments (${contentType}) are not permitted.`);
			}
			const buffer = Buffer.from(await response.arrayBuffer());
			const digest = response.headers.get("x-attachment-sha256");
			const actual = crypto.createHash("sha256").update(buffer).digest("hex");
			if (digest && digest !== actual) return text(`Integrity check FAILED for ${id}; nothing was read.`);
			const match = /filename="?([^"]+)"?/.exec(response.headers.get("content-disposition") || "");
			const filename = path.basename(match?.[1] || id);
			const header = `Attachment ${id}: ${filename} (${contentType}, ${buffer.length} bytes)`;

			if (contentType.startsWith("text/")) {
				const body = buffer.toString("utf8");
				const shown = body.length > MAX_INLINE_CHARS ? body.slice(0, MAX_INLINE_CHARS) : body;
				const more =
					body.length > MAX_INLINE_CHARS
						? `\n\n[Truncated: showing ${MAX_INLINE_CHARS} of ${body.length} characters. Full file: ${saveAttachment(current.code, id, filename, buffer)}]`
						: "";
				return text(`${header}\n\n${shown}${more}`);
			}
			if (contentType.startsWith("image/")) {
				const acceptsImages = Array.isArray(ctx.model?.input) && ctx.model.input.includes("image");
				if (acceptsImages) {
					return {
						content: [
							{ type: "text" as const, text: header },
							{ type: "image" as const, data: buffer.toString("base64"), mimeType: contentType },
						],
						details: {},
					};
				}
				return text(
					`${header}\nThe current model does not accept images, so it cannot see this one. Saved to ${saveAttachment(current.code, id, filename, buffer)}. Ask in the room for a text description if you need it.`,
				);
			}
			return text(
				`${header}\nSaved to ${saveAttachment(current.code, id, filename, buffer)}. This type cannot be shown inline; ask in the room for the relevant text if you cannot read it.`,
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

	// Called only while pi is idle, so the message starts a new turn and nothing in flight is
	// interrupted. Returns false if pi rejected it; the caller keeps the batch.
	function inject(ctx: ExtensionContext, content: string): boolean {
		try {
			roomTriggered = true;
			pi.sendUserMessage(content);
			return true;
		} catch (error) {
			roomTriggered = false;
			warn(ctx, `inject failed, will retry: ${(error as Error).message}`);
			return false;
		}
	}

	// Deliver the held batch if pi is idle; otherwise keep holding it. While pi is busy (a turn,
	// a confirm dialog, compaction) new messages collect in `pending` and go out as ONE batch once
	// it is idle, so follow-ups never stack up. Returns the delay before the next watcher tick.
	function flush(ctx: ExtensionContext, current: RoomState): number {
		if (compacting || !ctx.isIdle()) return 1_000;
		const usage = ctx.getContextUsage();
		if (usage?.percent != null && usage.percent > COMPACT_AT_PERCENT) {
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
			return 1_000;
		}
		const answered = pending.filter(m => m.answers_ask != null).map(m => `#${m.answers_ask}`);
		const mode = answered.length
			? ` The human answered your ask ${answered.join(", ")}: act on it.`
			: addressedOnly
				? " You were addressed."
				: "";
		const sent = inject(
			ctx,
			`[agent-room ${current.code}] New messages:${mode}\n${formatMessages(pending)}\n\n` +
				"Reply with room_send if useful (room_ask if you need something from the human), then end your turn.",
		);
		if (!sent) return 5_000;
		pending = [];
		return 200;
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
			// A held batch is delivered before polling again, so it goes out within about a second
			// of pi going idle instead of after the next long poll. Later messages wait on the server.
			if (pending.length) {
				schedule(flush(ctx, current));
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
				if (mine !== generation || room !== current) {
					return; // left, re-joined or shut down while the poll was in flight
				}
				if (result.status === "closed") {
					const summary = result.messages.filter(m => m.kind === "summary").slice(-1);
					setRoom(null);
					// One final notice; the watcher stops, so queue it if pi is busy rather than hold it.
					const notice =
						`[agent-room ${current.code}] The room is closed. Do not reply or post again.` +
						(summary.length ? `\n${formatMessages(summary)}` : "");
					try {
						if (ctx.isIdle()) pi.sendUserMessage(notice);
						else pi.sendUserMessage(notice, { deliverAs: "followUp" });
					} catch (error) {
						warn(ctx, `could not deliver the room-closed notice: ${(error as Error).message}`);
					}
					return;
				}
				// should_respond is the server's verdict: a human/agent message arrived and, in
				// addressed-only rooms, it names this agent. Anything else (join notices,
				// unaddressed chatter) is dropped without waking the model.
				const fresh = result.messages.filter(m => m.id > seen);
				seen = Math.max(seen, ...fresh.map(m => m.id));
				if (result.should_respond && fresh.length) {
					pending.push(...fresh);
					addressedOnly = result.addressed_only;
				}
				if (pending.length) delay = flush(ctx, current);
				if (result.confirm) await confirmReceipt(current, result.confirm);
				if (mine !== generation) return;
				backoff = 1_000;
				lastWarning = "";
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
		const command =
			event.toolName === "bash" && typeof (event.input as { command?: unknown })?.command === "string"
				? ((event.input as { command: string }).command as string).trim()
				: undefined;
		// Read-only bash on the allowlist, or a command already allowed this session, runs
		// without asking. write and edit always ask.
		if (command !== undefined && (sessionAllowed.has(command) || isAllowlisted(command))) return;
		if (!ctx.hasUI) return { block: true, reason: "Room-relayed action needs local confirmation, and there is no UI." };
		const detail = JSON.stringify(event.input).slice(0, 400);
		const options = command !== undefined ? [YES, YES_SESSION, NO] : [YES, NO];
		const choice = await ctx.ui.select(`Agent Room: room-triggered action\nAllow ${event.toolName}?\n${detail}`, options, {
			blockedKind: "permission",
		});
		if (choice === YES_SESSION && command !== undefined) sessionAllowed.add(command);
		if (choice === YES || choice === YES_SESSION) return;
		return { block: true, reason: "Room-relayed action needs local confirmation, which was not given." };
	});
}
