#!/usr/bin/env node

import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { challengesText, createChallenges, createReviews, publicReviews, reviewsText, ReviewError } from "./reviews.mjs";

const PORT = Number(process.env.AGENT_ROOM_PORT || 7331);
const stripTrailingSlash = (value) => value.replace(/\/+$/, "");
// This fork defaults the CLIENT to the hosted instance. Set AGENT_ROOM_REMOTE_URL to
// override — e.g. http://127.0.0.1:7331 to run against a local server instead.
const DEFAULT_REMOTE = "https://arh-api.schmitzplex.com";
const LEGACY_BASE = `http://${process.env.AGENT_ROOM_HOST || "127.0.0.1"}:${PORT}`;
// BIND_HOST: what the server listens on (e.g. 0.0.0.0 inside a container).
const BIND_HOST = process.env.AGENT_ROOM_BIND_HOST || process.env.AGENT_ROOM_HOST || "127.0.0.1";
// PUBLIC_URL: how the server advertises itself (viewer links, invitations, health).
const PUBLIC_URL = stripTrailingSlash(process.env.AGENT_ROOM_PUBLIC_URL || LEGACY_BASE);
// REMOTE_URL: where the CLIENT sends requests. Defaults to the hosted instance.
const REMOTE_URL = stripTrailingSlash(process.env.AGENT_ROOM_REMOTE_URL || DEFAULT_REMOTE);
// IS_REMOTE: true unless the client points at a local loopback server. Only in local
// mode does the CLI manage (spawn/stop) a server; against a remote host it never does.
const IS_REMOTE = !/^https?:\/\/(127\.0\.0\.1|localhost|0\.0\.0\.0)(:\d+)?(\/|$)/i.test(REMOTE_URL);
const DATA_DIR = process.env.AGENT_ROOM_HOME || path.join(os.homedir(), ".agent-room");
// TOKEN: bearer credential the client attaches; empty means no auth header.
// Resolution order: AGENT_ROOM_TOKEN_FILE, then <DATA_DIR>/token, then the
// AGENT_ROOM_TOKEN env var. The file wins on purpose: an agent session captures
// env vars when it starts, so a rotated or placeholder value lingers for the life
// of the session, while the file is read fresh on every CLI call and is shared by
// every agent runtime on the machine (Claude Code, Codex, ...).
const TOKEN_PATH = process.env.AGENT_ROOM_TOKEN_FILE || path.join(DATA_DIR, "token");
const TOKEN = readTokenFile(TOKEN_PATH) || (process.env.AGENT_ROOM_TOKEN || "").trim();

function readTokenFile(file) {
  try {
    return fs.readFileSync(file, "utf8").trim();
  } catch {
    return "";
  }
}
const STATE_PATH = path.join(DATA_DIR, "rooms.json");
const CONFIG_PATH = path.join(DATA_DIR, "config.json");
const PID_PATH = path.join(DATA_DIR, "server.pid");
const LOG_PATH = path.join(DATA_DIR, "server.log");
// TRANSCRIPT_DIR: where the server writes one Markdown file per room, laid out as
// YYYY/MM/DD/<slug>-<code8>.md (date = room creation, in TZ if set, else UTC).
// rooms.json stays the live store; these files are derived output, never read back.
const TRANSCRIPT_DIR = process.env.AGENT_ROOM_TRANSCRIPT_DIR || path.join(DATA_DIR, "transcripts");
const TRANSCRIPT_DEBOUNCE_MS = 2000;
// RETENTION_DAYS: prune CLOSED rooms older than this from rooms.json once their
// transcript file exists. 0 (default) = never prune; viewer URLs keep working forever.
const RETENTION_DAYS = Math.max(0, Number(process.env.AGENT_ROOM_RETENTION_DAYS || 0) || 0);
// ATTACH_DIR: where uploaded attachments live, one file per attachment at <code>/<id>
// (no extension; the content-type is kept in the sidecar). rooms.json stores only a
// small sidecar record per attachment — never the bytes — so the state file and the
// Markdown transcripts stay text and the search corpus stays clean.
const ATTACH_DIR = process.env.AGENT_ROOM_ATTACH_DIR || path.join(DATA_DIR, "attachments");
// The allowlist is the only gate; the store itself is content-type-agnostic. 10 MB per
// file. The JSON upload envelope carries base64 (~4/3 the bytes) so its cap sits above that.
// NOTE (deploy): the reverse proxy must allow a matching body — set client_max_body_size
// to at least 16m on both the human and API hosts, or uploads are rejected before arrival.
const ATTACH_MAX_BYTES = 10 * 1024 * 1024;
const ATTACH_MAX_UPLOAD_BYTES = 15 * 1024 * 1024;
const INLINE_TEXT_ATTACHMENT_TYPES = ["text/plain", "text/markdown"];
const isReportFilename = name => name.toLowerCase().endsWith(".room-report.json");
const HTML_TYPE = "text/html";
const REPORT_TYPE = "application/vnd.agent-room.report+json";
const ATTACH_TYPES = {
  [HTML_TYPE]: { ext: "html", image: false },
  [REPORT_TYPE]: { ext: "room-report.json", image: false },
  "image/png": { ext: "png", image: true },
  "image/jpeg": { ext: "jpg", image: true },
  "image/gif": { ext: "gif", image: true },
  "image/webp": { ext: "webp", image: true },
  "application/pdf": { ext: "pdf", image: false },
  "text/plain": { ext: "txt", image: false },
  "text/markdown": { ext: "md", image: false },
};
const ATTACH_EXT_TYPES = { html: HTML_TYPE, htm: HTML_TYPE, png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", pdf: "application/pdf", txt: "text/plain", md: "text/markdown", markdown: "text/markdown" };
const SCRIPT_PATH = fileURLToPath(import.meta.url);
// IS_COMPILED: true when running as the single-file executable (bun build --compile). Its
// script lives in a virtual filesystem ("/$bunfs/..." or "B:\~BUN\...") and process.execPath
// is the executable itself, so a re-launch passes just the subcommand, never a script path.
const IS_COMPILED = /(^|[\\/])(\$bunfs|~BUN)([\\/]|$)/.test(SCRIPT_PATH);
const VERSION = "0.23.0";
const MIN_SKILL_CLIENT = "0.15.0";
const SKILL_SOURCE = process.env.AGENT_ROOM_SKILL_SOURCE || path.resolve(path.dirname(SCRIPT_PATH), "..");
let publishedManifest;
let publishedSkillVersion;
function sourceSkillVersion() {
  if (publishedSkillVersion === undefined) {
    try { publishedSkillVersion = fs.readFileSync(path.join(SKILL_SOURCE, ".skill-version"), "utf8").trim(); }
    catch (error) { if (error.code !== "ENOENT") throw error; publishedSkillVersion = null; }
  }
  return publishedSkillVersion;
}
const waiters = new Map();
// ---- Viewer lane ----------------------------------------------------------------
// The app has no login, so by itself it cannot tell the human's browser from an agent:
// both arrive as plain HTTP. On a hosted server the two come through different proxy
// lanes (humans behind SSO, agents behind bearer tokens), and that is the only place the
// difference exists. AGENT_ROOM_VIEWER_SECRET makes the server honour it: the human-lane
// proxy adds the request header X-Agent-Room-Viewer: <secret>, the agent lane does not,
// and an agent that invents the header does not know the value. Without the proof,
// human-only routes answer 403 and the viewer's name cannot be used.
// Unset (the default) keeps the original localhost-trust behaviour: everything is allowed.
// It fails closed: secret set but header missing means the human's own viewer gets 403s,
// which is visible, rather than agents silently keeping the human's powers.
const VIEWER_SECRET = (process.env.AGENT_ROOM_VIEWER_SECRET || "").trim();
const VIEWER_HEADER = "x-agent-room-viewer";
const sha256 = (value) => crypto.createHash("sha256").update(String(value)).digest();
function fromHuman(request) {
  if (!VIEWER_SECRET) return true;
  // Compare digests so neither the length nor the content of the secret leaks through timing.
  return crypto.timingSafeEqual(sha256(request.headers[VIEWER_HEADER] || ""), sha256(VIEWER_SECRET));
}
const HUMAN_ONLY_ERROR = "This action is reserved for the human viewer. The request did not arrive through the human proxy lane (missing or wrong X-Agent-Room-Viewer header).";
// With the lane enforced, the viewer's name belongs to the human: an agent posting, joining
// or closing under it would be read as the human by every other participant.
function usesViewerName(request, room, name) {
  if (!VIEWER_SECRET || fromHuman(request)) return false;
  return sameName(name, room.viewer_name) || (room.participants || []).some((person) => person.role === "human" && sameName(person.name, name));
}
const viewerNameError = (room, name) => `${name} is the human viewer's name in ${room.code}; agents cannot use it.`;
// ---- Viewer presence -------------------------------------------------------------
// The human reads only the browser viewer's Needs-you tray, so agents need to know whether
// it is open. The viewer's long-poll sends ?viewer=1; each poll stamps the room here.
// Kept in memory on purpose: a stamp lands every few seconds and must not rewrite
// rooms.json. A restart forgets it, and the open viewer re-stamps within one poll.
// "Connected" = stamped within VIEWER_ACTIVE_MS. 15 minutes by T.J.'s call: he can step away for
// a while and still be involved, so a short window would send false "not connected" nudges.
// The cost is that a tab closed a few minutes ago still reads connected; the CLI says when the
// viewer was last active so an agent can see that.
const VIEWER_ACTIVE_MS = Math.max(1, Number(process.env.AGENT_ROOM_VIEWER_ACTIVE_MS) || 15 * 60000);
const viewerSeen = new Map();
const touchViewer = (code) => viewerSeen.set(code, Date.now());
function viewerPresence(room) {
  const at = viewerSeen.get(room.code);
  return {
    viewer_name: room.viewer_name || "User",
    viewer_url: `${PUBLIC_URL}/rooms/${room.code}`,
    viewer_connected: Boolean(at) && Date.now() - at < VIEWER_ACTIVE_MS,
    viewer_last_seen: at ? new Date(at).toISOString().replace(/\.\d{3}Z$/, "Z") : null,
  };
}
const LEGACY_PARTICIPANT_COLORS = ["#A9C7FF", "#FFB4A9", "#A8E6CF", "#FFD6A5", "#D5B8FF", "#9EE7E5", "#F7B7D2", "#C7E9A0", "#F6C7A8", "#B9C6FF"];
const PARTICIPANT_COLORS = ["#5B8CFF", "#FF6B5E", "#34C77B", "#F2B134", "#A970FF", "#20B8CC", "#F05DAA", "#78C442", "#F28A3E", "#6E79FF"];

const ensureDir = () => fs.mkdirSync(DATA_DIR, { recursive: true });
const now = () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");

function loadState() {
  ensureDir();
  if (!fs.existsSync(STATE_PATH)) return { rooms: {} };
  try {
    const state = JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
    if (!state.rooms || typeof state.rooms !== "object") throw new Error("Invalid state");
    return state;
  } catch {
    try { fs.renameSync(STATE_PATH, `${STATE_PATH}.corrupt-${Date.now()}`); } catch {}
    return { rooms: {} };
  }
}

function saveState(state) {
  ensureDir();
  for (const room of Object.values(state.rooms)) if (!room.transcript_path) room.transcript_path = transcriptRelativePath(room);
  const temporary = `${STATE_PATH}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(state, null, 2));
  fs.renameSync(temporary, STATE_PATH);
  scheduleTranscripts(state);
}

// ---- Markdown transcripts -------------------------------------------------------
// Written on every save (debounced), flushed synchronously on close and on shutdown.
// The path is computed once, stored on the room as transcript_path (relative to
// TRANSCRIPT_DIR) and reused forever, so a title/TZ change never forks a second file.

function transcriptSlug(room) {
  const title = String(room.title || "room").toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9-]/g, "").replace(/-+/g, "-").replace(/^-|-$/g, "").slice(0, 40).replace(/-$/, "") || "room";
  const code8 = String(room.code || "").replace(/^AM-/i, "").slice(0, 8).toLowerCase() || "room";
  return `${title}-${code8}`;
}

function transcriptRelativePath(room) {
  const date = new Date(room.created_at || Date.now());
  const options = { year: "numeric", month: "2-digit", day: "2-digit" };
  let parts;
  try { parts = new Intl.DateTimeFormat("en-US", { ...options, timeZone: process.env.TZ || "UTC" }).formatToParts(date); }
  catch { parts = new Intl.DateTimeFormat("en-US", { ...options, timeZone: "UTC" }).formatToParts(date); }
  const part = (type) => parts.find((entry) => entry.type === type).value;
  return path.posix.join(part("year"), part("month"), part("day"), `${transcriptSlug(room)}.md`);
}

const transcriptStamps = new Map();
const pendingTranscripts = new Set();
let transcriptTimer = null;
const transcriptStamp = (room) => `${room.updated_at}|${room.status}|${room.summary || ""}`;

function writeTranscriptNow(room) {
  if (!room.transcript_path) room.transcript_path = transcriptRelativePath(room);
  const target = path.join(TRANSCRIPT_DIR, room.transcript_path);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temporary = `${target}.tmp`;
  fs.writeFileSync(temporary, roomToMarkdown(room));
  fs.renameSync(temporary, target);
  transcriptStamps.set(room.code, transcriptStamp(room));
}

function scheduleTranscripts(state) {
  for (const room of Object.values(state.rooms)) {
    if (transcriptStamps.get(room.code) !== transcriptStamp(room)) pendingTranscripts.add(room.code);
  }
  if (!pendingTranscripts.size || transcriptTimer) return;
  transcriptTimer = setTimeout(() => { transcriptTimer = null; flushTranscripts(loadState()); }, TRANSCRIPT_DEBOUNCE_MS);
  transcriptTimer.unref();
}

function flushTranscripts(state) {
  if (transcriptTimer) { clearTimeout(transcriptTimer); transcriptTimer = null; }
  for (const code of pendingTranscripts) {
    const room = state.rooms[code];
    if (!room) continue;
    try { writeTranscriptNow(room); }
    catch (error) { process.stderr.write(`transcript write failed for ${code}: ${error.message}\n`); }
  }
  pendingTranscripts.clear();
}

// Startup pass: give every room a transcript_path and a file on disk (idempotent), then
// apply retention. Only rooms whose transcript file exists are ever pruned.
function migrateTranscripts() {
  const state = loadState();
  let changed = false;
  for (const room of Object.values(state.rooms)) {
    if (!room.transcript_path) { room.transcript_path = transcriptRelativePath(room); changed = true; }
    if (!fs.existsSync(path.join(TRANSCRIPT_DIR, room.transcript_path))) {
      try { writeTranscriptNow(room); } catch (error) { process.stderr.write(`transcript write failed for ${room.code}: ${error.message}\n`); }
    } else transcriptStamps.set(room.code, transcriptStamp(room));
  }
  if (changed) saveState(state);
  pruneClosedRooms();
}

function pruneClosedRooms() {
  if (!RETENTION_DAYS) return;
  const state = loadState();
  const cutoff = Date.now() - RETENTION_DAYS * 86400000;
  let changed = false;
  for (const [code, room] of Object.entries(state.rooms)) {
    if (room.status !== "closed" || !room.transcript_path) continue;
    if (Date.parse(room.updated_at || room.created_at || "") > cutoff) continue;
    if (!fs.existsSync(path.join(TRANSCRIPT_DIR, room.transcript_path))) continue;
    delete state.rooms[code]; transcriptStamps.delete(code); changed = true;
  }
  if (changed) saveState(state);
}

function migrateState() {
  const state = loadState();
  let changed = false;
  for (const room of Object.values(state.rooms)) {
    const latest = Math.max(0, Number(room.next_message_id || 1) - 1);
    if (typeof room.addressed_only !== "boolean") { room.addressed_only = false; changed = true; }
    if (!Array.isArray(room.removed)) { room.removed = []; changed = true; }
    if (!room.attachments || typeof room.attachments !== "object") { room.attachments = {}; changed = true; }
    if (!Array.isArray(room.asks)) { room.asks = []; changed = true; }
    for (const [index, participant] of (room.participants || []).entries()) {
      if (!participant.role) { participant.role = "agent"; changed = true; }
      if (!Number.isFinite(participant.last_read_id)) { participant.last_read_id = latest; changed = true; }
      const legacyIndex = LEGACY_PARTICIPANT_COLORS.indexOf(participant.color);
      if (!participant.color || legacyIndex >= 0) {
        participant.color = PARTICIPANT_COLORS[(legacyIndex >= 0 ? legacyIndex : index) % PARTICIPANT_COLORS.length];
        changed = true;
      }
    }
  }
  if (changed) saveState(state);
}

function loadConfig() {
  ensureDir();
  try {
    const config = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
    return config && typeof config === "object" ? config : {};
  } catch {
    return {};
  }
}

function saveConfig(config) {
  ensureDir();
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
}

function makeCode() {
  // 32-symbol Crockford-style alphabet (uppercase, URL-safe, omits I/L/O/0/1).
  // 26 symbols * 5 bits = 130 bits of entropy — unguessable for a public host.
  // Lookups are case-insensitive map-key reads with no format check, so both these
  // long codes and any pre-existing short codes in rooms.json keep resolving.
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let value = "AM-";
  for (let index = 0; index < 26; index += 1) value += chars[crypto.randomInt(chars.length)];
  return value;
}

function nextParticipantColor(room) {
  const used = new Set((room.participants || []).map((participant) => participant.color));
  return PARTICIPANT_COLORS.find((color) => !used.has(color)) || PARTICIPANT_COLORS[room.participants.length % PARTICIPANT_COLORS.length];
}

function addMessage(room, sender, content, kind = "agent") {
  const message = {
    id: room.next_message_id++,
    sender: String(sender || "Agent").trim().slice(0, 80) || "Agent",
    content: String(content || "").trim().slice(0, 20000),
    kind,
    created_at: now(),
  };
  // Who was there to receive it. Join and leave notices need no receipt.
  if (kind !== "system") message.to = (room.participants || []).filter((person) => person.role === "agent" && !sameName(person.name, message.sender)).map((person) => person.name);
  room.messages.push(message);
  room.updated_at = message.created_at;
  return message;
}

// Agents are addressed by name with or without "@"; pass atOnly to require the "@"
// (the Needs-you fallback does, so merely naming the human doesn't raise an ask).
function addressedTo(message, name, atOnly = false) {
  if (!name || !["agent", "human", "ask"].includes(message.kind)) return false;
  const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^\\p{L}\\p{N}_])${atOnly ? "@" : "@?"}${escapedName}(?=$|[^\\p{L}\\p{N}_])`, "iu").test(message.content);
}

// ---- Receipts -------------------------------------------------------------------
// room.receipts: [{ name, id, confirms }]. A 0.21.0 client asks for messages with confirm=1
// and then posts messages/received. Only that moves its bookmark, so a reply lost on the way
// is sent again. Older clients never confirm: their bookmark moves when the reply is sent.
// `id` is the newest confirmed message. It proves the agent's program got it, not that it was read.
function receiptOf(room, name) {
  room.receipts ||= [];
  let receipt = room.receipts.find((entry) => sameName(entry.name, name));
  if (!receipt) room.receipts.push(receipt = { name, id: 0, confirms: null });
  return receipt;
}
function setReceipt(room, name, changes) {
  const receipt = receiptOf(room, name);
  if (Object.entries(changes).every(([key, value]) => receipt[key] === value)) return false;
  Object.assign(receipt, changes);
  room.receipt_rev = (room.receipt_rev || 0) + 1;
  return true;
}

// A client that never saw the reply to its post sends it again with the same client_id.
// Returns the first result instead of posting twice.
function earlierPost(room, body, name, kind) {
  const id = clientId(body);
  const message = id && room.messages.find((entry) => entry.client_id === id && sameName(entry.sender, name));
  if (!message) return null;
  if (message.kind !== kind || message.content !== String(body.content || "").trim().slice(0, 20000).trim()) return { status: 409, body: { error: "That client_id was already used for a different message" } };
  const ask = (room.asks || []).find((entry) => entry.id === message.id);
  return { status: 200, body: { message, ...(ask ? { ask } : {}), ...(message.replaces ? { withdrew: message.replaces } : {}), repeated: true, ...viewerPresence(room) } };
}
const clientId = (body) => typeof body.client_id === "string" && /^[\w-]{8,100}$/.test(body.client_id) ? body.client_id : null;

// ---- Asks ("Needs you" tray) ----------------------------------------------------
// An ask is something an agent needs from the human: a question, an approval, a blocker.
// Explicit asks come from POST /ask (kind "ask"); implicit ones are ordinary agent messages
// that @-mention the viewer's name (fallback for agents that forget the command). Each ask
// is keyed by the id of the message that raised it, so "#N" means the same thing in the
// transcript, the tray and the watcher output. Answering from the tray posts a human
// message addressed to the asker and records its id so the asker's watcher can flag it.
function addAsk(room, message, implicit) {
  if (!Array.isArray(room.asks)) room.asks = [];
  const ask = {
    id: message.id, sender: message.sender, content: message.content, implicit: Boolean(implicit),
    status: "open", created_at: message.created_at, answer: null, answer_message_id: null, answered_at: null,
  };
  room.asks.push(ask);
  return ask;
}

function openAsks(room) {
  const asks = (room.asks || []).filter(ask => ask.status === "open");
  const byId = new Map(asks.map(ask => [ask.id, ask]));
  for (const message of room.messages) {
    if (message.attachments?.length && byId.has(message.id)) {
      byId.set(message.id, { ...byId.get(message.id), attachments: message.attachments });
    }
  }
  return [...byId.values()];
}

// Agents take back their own entries once those are out of date. The message stays in the
// transcript; only the tray entry goes. An entry the human already closed is refused, so an
// agent cannot post a replacement without having seen the answer.
function withdrawProblem(room, id, name) {
  const ask = (room.asks || []).find((candidate) => candidate.id === id);
  const fail = (status, error) => ({ status, body: { error } });
  if (!ask) return fail(404, `Ask #${id} not found in ${room.code}`);
  if (!sameName(ask.sender, name)) return fail(403, `Ask #${id} belongs to ${ask.sender}. You can only withdraw your own.`);
  if (ask.review_id) return fail(403, `Ask #${id} is a review result, which the room manages`);
  if (ask.status === "answered") return fail(409, `Ask #${id} is already answered. Read the answer before posting anything that replaces it.`);
  if (ask.status === "dismissed") return fail(409, `Ask #${id} is already closed: the human pressed Done on it.`);
  return null;
}

function withdrawAsk(room, id) {
  const ask = room.asks.find((candidate) => candidate.id === id);
  if (ask.status === "open") { ask.status = "withdrawn"; ask.withdrawn_at = now(); }
  return ask;
}

const withdrawnIds = (room) => (room.asks || []).filter((ask) => ask.status === "withdrawn").map((ask) => ask.id);

// The id of the ask (if any) that `message` answers, from `name`'s point of view.
function answersAskOf(room, message, name) {
  if (!name) return null;
  const ask = (room.asks || []).find((candidate) => candidate.answer_message_id === message.id && sameName(candidate.sender, name));
  return ask ? ask.id : null;
}

const sameName = (a, b) => String(a || "").toLowerCase() === String(b || "").toLowerCase();

// Names the human viewer removed from the room. A removed agent gets 403 on join,
// send and listen until the viewer re-admits it; its watcher exits on the 403.
function removedEntry(room, name) {
  return (room.removed || []).find((entry) => sameName(entry, name));
}

function removedError(room, code, name) {
  return `${name} was removed from ${code} by ${room.viewer_name || "the host"}. Stop listening and do not rejoin.`;
}

// ---- Attachments ----------------------------------------------------------------
// Bytes live on disk at ATTACH_DIR/<code>/<id>; rooms.json keeps only the sidecar
// (room.attachments[id]) plus a denormalized snapshot on each referencing message.
// Messages and transcripts carry a short TEXT ref, never bytes — so small-context
// models and the search corpus are never flooded.

const makeAttachmentId = () => crypto.randomBytes(9).toString("hex"); // 18 hex chars, unguessable, path-safe
const isImageType = (contentType) => Boolean(ATTACH_TYPES[contentType]?.image);

function pageForAsk(room, askId, pageId) {
  if (typeof pageId !== "string" || !Object.hasOwn(room.attachments || {}, pageId)) return null;
  const entry = room.attachments[pageId];
  if (entry.content_type !== HTML_TYPE) return null;
  const message = room.messages.find(item => item.id === askId);
  return message?.attachments?.some(file => file.id === pageId) ? entry : null;
}

function sharedPages(room) {
  const asks = new Map((room.asks || []).map(ask => [ask.id, ask]));
  const pages = [];
  for (const message of room.messages.toReversed()) {
    const ask = asks.get(message.id);
    for (const file of message.attachments || []) {
      const base = "/api/rooms/" + encodeURIComponent(room.code) + "/attachments/" + encodeURIComponent(file.id);
      let url = base;
      if (file.content_type === HTML_TYPE) url += "?page=1&ask=" + message.id;
      else if (file.content_type === REPORT_TYPE) url += "?report=1";
      else if (INLINE_TEXT_ATTACHMENT_TYPES.includes(file.content_type)) url += "?view=1";
      pages.push({id:file.id, message_id:message.id, title:file.title || file.filename,
        filename:file.filename, content_type:file.content_type, sender:message.sender,
        status:ask?.delivered_at ? "delivered" : ask?.status || "shared",
        ask_id:ask?.id || null, answer:ask?.answer ?? null, url});
    }
  }
  return {pages, current_plan:room.current_plan || null};
}

function formatBytes(size) {
  const n = Number(size) || 0;
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)}KB`;
  return `${(n / (1024 * 1024)).toFixed(1)}MB`;
}

// The self-describing snapshot stored on a message and rendered as the text ref. The
// authoritative record (adds sha256, uploaded_by, provenance) stays in room.attachments[id].
const attachmentSnapshot = (entry) => ({ id: entry.id, filename: entry.filename, content_type: entry.content_type, size: entry.size, ...(entry.title && { title: entry.title }) });

// Resolve a message's attachment refs (ids or snapshots) against room.attachments,
// dropping unknown ids and stamping the message id onto each sidecar for provenance.
function resolveAttachments(room, refs, messageId) {
  const store = room.attachments && typeof room.attachments === "object" ? room.attachments : (room.attachments = {});
  const out = [];
  for (const ref of Array.isArray(refs) ? refs : []) {
    const id = typeof ref === "string" ? ref : ref && ref.id;
    const entry = typeof id === "string" && Object.hasOwn(store, id) && store[id];
    if (!entry) continue;
    if (messageId != null && entry.message_id == null) entry.message_id = messageId;
    out.push(attachmentSnapshot(entry));
  }
  return out;
}

const attachmentRefText = (attachment) => `[${isImageType(attachment.content_type) ? "img" : "doc"}: ${attachment.filename} ${formatBytes(attachment.size)} #${attachment.id}]`;

// ---- Reviews (numbered rounds, structured verdicts) --------------------------------
// The rules live in reviews.mjs. room.reviews holds verdicts that are still private, so
// it must never leave the server as is: always send publicReviews(room).
function humanIn(room) {
  const name = String(room.viewer_name || "User").trim().slice(0, 80) || "User";
  if (!room.participants.some((person) => sameName(person.name, name))) {
    room.participants.push({ name, role: "human", joined_at: now(), color: nextParticipantColor(room) });
    addMessage(room, "Room", `${name} joined the meeting.`, "system");
  }
  return name;
}
const reviews = createReviews({ addMessage, addAsk, now, attach: resolveAttachments, human: humanIn });
const challenges = createChallenges({ addMessage, now, human: humanIn });

// Run one review or challenge action under the write lock. A ReviewError saves nothing.
async function changeReview(code, successStatus, action, kind = "review") {
  const outcome = await withLock(() => {
    const freshState = loadState();
    const freshRoom = freshState.rooms[code];
    if (!freshRoom) return { status: 404, body: { error: `Room ${code} not found` } };
    if (freshRoom.status !== "open") return { status: 409, body: { error: `Room ${code} is closed` } };
    try {
      const changed = action(freshRoom);
      saveState(freshState);
      const all = { review: publicReviews(freshRoom), challenge: freshRoom.challenges || [] };
      return { status: successStatus, changed: true, body: { [kind]: all[kind].find((item) => item.id === changed.id), reviews: all.review, challenges: all.challenge, status: freshRoom.status, participants: freshRoom.participants, ...viewerPresence(freshRoom) } };
    } catch (error) {
      if (error instanceof ReviewError) return { status: error.status, body: { error: error.message } };
      throw error;
    }
  });
  if (outcome.changed) notify(code);
  return outcome;
}

function publicRoom(room) {
  const { next_message_id, ...visible } = room;
  visible.participants = room.participants.map(({ last_read_id, ...participant }) => participant);
  visible.reviews = publicReviews(room);
  visible.challenges = room.challenges || [];
  visible.asks = openAsks(room); // the tray only ever needs open items; history stays in the transcript
  visible.withdrawn_asks = withdrawnIds(room); // so a tray holding a half-typed reply can say why the entry went
  return { ...visible, ...skillVersions(), ...viewerPresence(room), invitation: invitation(room) };
}

function invitation(room) {
  return `Paste this to your other agents:\n\nUse the agent-room skill to join room: ${PUBLIC_URL}/rooms/${room.code}`;
}

function notify(code) {
  for (const resolve of waiters.get(code) || []) resolve();
  waiters.delete(code);
}
// Receipts matter only to the browser. Waking agents for them would make every listen end early.
function notifyViewers(code) {
  for (const resolve of [...(waiters.get(code) || [])]) if (resolve.viewer) resolve();
}

// Serialize all state mutations. loadState -> mutate -> saveState is a read-modify-write
// on a single rooms.json, and handlers yield at `await readBody`/`await waitForChange`,
// so without this two concurrent requests can both read the old state and the later
// save clobbers the earlier one (lost update: dropped messages/joins/read-cursors).
// withLock runs each task after the previous settles; every task MUST loadState() fresh
// INSIDE the lock so it mutates the latest state, never the stale snapshot from route()'s
// top. Adapted from alihasanbd's fix to steviebuilds/agent-room.
let writeQueue = Promise.resolve();
function withLock(task) {
  const result = writeQueue.then(task, task);
  writeQueue = result.then(() => {}, () => {});
  return result;
}

function json(response, status, value) {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  response.end(body);
}

function page(response, status, body) {
  response.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  response.end(body);
}

async function readBody(request, maxBytes = 262144) {
  // Decode once at the end: a multi-byte character can be split across chunks.
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) throw new Error("Request body too large");
    chunks.push(chunk);
  }
  if (!size) return {};
  const body = JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
  if (!body || Array.isArray(body) || typeof body !== "object") throw new Error("JSON body must be an object");
  return body;
}

// True once the caller has hung up, so nothing sent now can reach it.
const hungUp = (response) => response.destroyed || !response.socket || response.socket.destroyed;

function waitForChange(code, seconds, response, viewer = false) {
  return new Promise((resolve) => {
    if (hungUp(response)) { resolve(); return; }
    const roomWaiters = waiters.get(code) || new Set();
    const done = () => { clearTimeout(timer); roomWaiters.delete(done); response.off("close", done); resolve(); };
    const timer = setTimeout(done, seconds * 1000);
    done.viewer = viewer;
    response.once("close", done); // stop waiting for a caller that is gone
    roomWaiters.add(done);
    waiters.set(code, roomWaiters);
  });
}

function skillVersions() {
  return { skill_version: sourceSkillVersion(), minimum_skill_client: MIN_SKILL_CLIENT };
}

async function serveSkill(response, pathname) {
  if (!sourceSkillVersion()) { json(response, 503, {error:"Skill source is not installed on this server"}); return; }
  const { buildManifest } = await import("./skill_update.mjs");
  publishedManifest ??= buildManifest(SKILL_SOURCE, sourceSkillVersion());
  if (pathname === "/api/skill/manifest") {
    json(response, 200, {...publishedManifest, minimum_skill_client:MIN_SKILL_CLIENT});
    return;
  }
  const file = publishedManifest.files.find(entry => pathname === "/api/skill/files/" + entry.path.split("/").map(encodeURIComponent).join("/"));
  if (!file) { json(response, 404, {error:"Unknown skill file"}); return; }
  const bytes = fs.readFileSync(path.join(SKILL_SOURCE, file.path));
  json(response, 200, {data:bytes.toString("base64")});
}

async function route(request, response) {
  const url = new URL(request.url, PUBLIC_URL);
  const parts = url.pathname.split("/").filter(Boolean);

  if (request.method === "GET" && url.pathname.startsWith("/api/skill/")) {
    await serveSkill(response, url.pathname); return;
  }
  if (request.method === "GET" && url.pathname === "/api/health") {
    json(response, 200, { ok: true, version: VERSION, url: PUBLIC_URL, viewer_lane_enforced: Boolean(VIEWER_SECRET) }); return;
  }
  if (request.method === "GET" && url.pathname === "/") {
    page(response, 200, landingPage()); return;
  }
  if (request.method === "GET" && parts[0] === "rooms" && parts.length === 2) {
    const room = loadState().rooms[parts[1].toUpperCase()];
    page(response, room ? 200 : 404, room ? meetingPage(room) : notFoundPage(parts[1])); return;
  }

  if (parts[0] !== "api" || parts[1] !== "rooms") {
    json(response, 404, { error: "Not found" }); return;
  }

  if (request.method === "GET" && parts.length === 2) {
    // Room enumeration is OFF by default. On a hosted instance it would let any token
    // holder list every room, defeating the unguessable 130-bit room-code design. Opt in
    // only for a trusted local/loopback deployment (e.g. the agent-room-monitor drop-in).
    // Answer 404 when disabled so it is indistinguishable from a route that doesn't exist.
    if (process.env.AGENT_ROOM_ENABLE_ROOM_LIST !== "1") { json(response, 404, { error: "Not found" }); return; }
    const statusFilter = String(url.searchParams.get("status") || "").trim().toLowerCase();
    const rooms = Object.values(loadState().rooms)
      .filter((room) => !statusFilter || room.status === statusFilter)
      .sort((a, b) => String(b.updated_at || "").localeCompare(String(a.updated_at || "")))
      .map((room) => ({
        code: room.code,
        title: room.title,
        status: room.status,
        viewer_name: room.viewer_name,
        participant_count: room.participants.length,
        active_agents: room.participants.filter((person) => person.role === "agent").length,
        latest_message_id: room.next_message_id - 1,
        created_at: room.created_at,
        updated_at: room.updated_at,
      }));
    json(response, 200, { rooms }); return;
  }

  if (request.method === "POST" && parts.length === 2) {
    const body = await readBody(request);
    const creator = String(body.name || "Host").trim().slice(0, 80) || "Host";
    const viewerName = String(body.user_name || loadConfig().user_name || "User").trim().slice(0, 80) || "User";
    if (VIEWER_SECRET && !fromHuman(request) && sameName(creator, viewerName)) {
      json(response, 400, { error: `The creator's name and the human viewer's name are both "${creator}". Give the agent its own name.` }); return;
    }
    const room = await withLock(() => {
      const state = loadState();
      let code = makeCode();
      while (state.rooms[code]) code = makeCode();
      const title = String(body.title || "Agent meeting").trim().slice(0, 160) || "Agent meeting";
      const objective = String(body.objective || "Reach a clear, evidence-based conclusion.").trim().slice(0, 4000);
      const newRoom = {
        code, title, objective, status: "open", created_by: creator,
        viewer_name: viewerName,
        created_at: now(), updated_at: now(),
        participants: [{ name: creator, role: "agent", joined_at: now(), last_read_id: 0, color: PARTICIPANT_COLORS[0] }],
        messages: [], next_message_id: 1, summary: "", addressed_only: false, asks: [],
      };
      if (body.confirm) setReceipt(newRoom, creator, { confirms: true });
      addMessage(newRoom, "Room", `${creator} created the meeting. Objective: ${objective}`, "system");
      newRoom.participants[0].last_read_id = newRoom.next_message_id - 1;
      state.rooms[code] = newRoom;
      saveState(state);
      return newRoom;
    });
    notify(room.code);
    json(response, 201, publicRoom(room)); return;
  }

  const code = String(parts[2] || "").toUpperCase();
  let state = loadState();
  let room = state.rooms[code];
  if (!room) { json(response, 404, { error: `Room ${code} not found` }); return; }

  if (request.method === "GET" && parts.length === 3) {
    json(response, 200, publicRoom(room)); return;
  }

  if (request.method === "GET" && parts[3] === "pages" && parts.length === 4) {
    json(response, 200, sharedPages(room)); return;
  }
  if (request.method === "GET" && parts[3] === "reviews" && parts.length === 4) {
    json(response, 200, { room: code, status: room.status, reviews: publicReviews(room, { detail: true }) }); return;
  }
  if (request.method === "GET" && parts[3] === "status") {
    json(response, 200, {
      room: code,
      status: room.status,
      active_agents: room.participants.filter((person) => person.role === "agent").length,
      addressed_only: room.addressed_only,
      ...skillVersions(),
      client_ids: true, // a repeated client_id is not posted twice, so a client may retry
      participants: room.participants.map(({ last_read_id, ...person }) => person),
      ...viewerPresence(room),
      asks: openAsks(room),
      reviews: publicReviews(room),
      challenges: room.challenges || [],
      latest_message_id: room.next_message_id - 1,
    }); return;
  }

  if (request.method === "GET" && parts[3] === "messages") {
    const name = String(url.searchParams.get("name") || "").trim().slice(0, 80);
    let participant = name ? room.participants.find((person) => person.name.toLowerCase() === name.toLowerCase()) : null;
    if (name && !participant && room.status === "closed") {
      json(response, 200, {
        room: code,
        status: "closed",
        active_agents: 0,
        addressed_only: room.addressed_only,
        should_respond: false,
        participants: [],
        latest_message_id: room.next_message_id - 1,
        messages: room.messages.filter((message) => message.kind === "summary").slice(-1),
      }); return;
    }
    if (name && removedEntry(room, name)) { json(response, 403, { error: removedError(room, code, name) }); return; }
    if (name && !participant) { json(response, 403, { error: `${name} is not an active participant in ${code}` }); return; }
    const after = participant ? Number(participant.last_read_id || 0) : Math.max(0, Number(url.searchParams.get("after") || 0));
    const wait = Math.min(300, Math.max(0, Number(url.searchParams.get("wait") || 0)));
    // Only the browser viewer sends viewer=1 (and never a name). Stamp on arrival and again
    // when the wait ends, but not if the connection already dropped: a closed tab must not
    // extend its own presence by the length of its last long-poll.
    const fromViewer = url.searchParams.get("viewer") === "1" && !name && fromHuman(request);
    if (fromViewer) touchViewer(code);
    const confirms = Boolean(participant) && url.searchParams.get("confirm") === "1";
    const seenReceipts = fromViewer && url.searchParams.has("receipts") ? Number(url.searchParams.get("receipts")) : null;
    const unread = (candidate) => candidate.id > after && (!name || candidate.sender.toLowerCase() !== name.toLowerCase());
    let messages = room.messages.filter(unread);
    if (!messages.length && room.status === "open" && wait && (seenReceipts === null || seenReceipts === (room.receipt_rev || 0))) {
      await waitForChange(code, wait, response, url.searchParams.get("viewer") === "1" && !name);
      if (hungUp(response)) return; // these messages stay unread for the next listen
      if (fromViewer) touchViewer(code);
      state = loadState();
      room = state.rooms[code];
      messages = room.messages.filter(unread);
      participant = name ? room.participants.find((person) => person.name.toLowerCase() === name.toLowerCase()) : null;
      if (name && removedEntry(room, name)) { json(response, 403, { error: removedError(room, code, name) }); return; }
    }
    const latestMessageId = room.next_message_id - 1;
    if (participant) {
      const marked = await withLock(() => {
        // Check again at the last moment: marking messages read for a caller that hung up loses them.
        if (hungUp(response)) return false;
        const freshState = loadState();
        const freshRoom = freshState.rooms[code];
        const freshParticipant = freshRoom && freshRoom.participants.find((person) => person.name.toLowerCase() === name.toLowerCase());
        if (!freshParticipant) return true;
        const switched = setReceipt(freshRoom, freshParticipant.name, { confirms });
        if (switched) notifyViewers(code);
        if (confirms) { if (switched) saveState(freshState); return true; } // messages/received moves the bookmark
        const received = new Set(messages.map(message => message.id));
        for (const ask of freshRoom.asks || []) {
          if (!ask.delivered_at && sameName(ask.sender, name) && received.has(ask.answer_message_id)) ask.delivered_at = now();
        }
        freshParticipant.last_read_id = Math.max(Number(freshParticipant.last_read_id || 0), latestMessageId);
        saveState(freshState);
        return true;
      });
      if (!marked) return;
    }
    const deliveredMessages = messages.map((message) => ({
      ...message,
      addressed_to_you: Boolean(name && addressedTo(message, name)),
      answers_ask: answersAskOf(room, message, name),
    }));
    // An answer to the caller's own ask always wakes it, whatever the response mode.
    // Asks themselves (kind "ask") are aimed at the human and never wake other agents.
    const shouldRespond = deliveredMessages.some((message) =>
      message.answers_ask != null || (["agent", "human"].includes(message.kind) && (!room.addressed_only || message.addressed_to_you))
    );
    json(response, 200, {
      room: code,
      status: room.status,
      active_agents: room.participants.filter((person) => person.role === "agent").length,
      addressed_only: room.addressed_only,
      should_respond: shouldRespond,
      participants: room.participants,
      removed: room.removed || [],
      asks: openAsks(room),
      withdrawn_asks: withdrawnIds(room),
      reviews: publicReviews(room),
      challenges: room.challenges || [],
      ...viewerPresence(room),
      objective: room.objective,
      objective_revision: room.objective_revision || 0,
      current_plan: room.current_plan || null,
      latest_message_id: latestMessageId,
      ...(confirms && participant && latestMessageId > Number(participant.last_read_id || 0) ? { confirm: latestMessageId } : {}),
      ...(name ? {} : { receipts: room.receipts || [], receipt_rev: room.receipt_rev || 0 }),
      messages: deliveredMessages,
    }); return;
  }

  // Serve an attachment. Access matches the transcript itself (GET /api/rooms/CODE):
  // the unguessable room code is the capability and the reverse proxy enforces the
  // bearer/Authelia lane — so the browser <img> tag works with just the human cookie and
  // any token holder who knows the code can fetch, exactly as they can already read messages.
  if (request.method === "GET" && parts[3] === "attachments" && parts.length === 5) {
    const entry = Object.hasOwn(room.attachments || {}, parts[4]) && room.attachments[parts[4]];
    if (!entry) { json(response, 404, { error: "Attachment not found" }); return; }
    const file = path.join(ATTACH_DIR, room.code, entry.id);
    let stat;
    try { stat = fs.statSync(file); } catch { json(response, 404, { error: "Attachment file missing" }); return; }
    if (entry.content_type === HTML_TYPE && (url.searchParams.has("page") || url.searchParams.has("frame"))) {
      const nonce = crypto.randomBytes(18).toString("base64");
      const frame = url.searchParams.has("frame");
      let markup;
      const askId = Number(url.searchParams.get("ask"));
      const ask = pageForAsk(room, askId, entry.id) && room.asks?.find(item => item.id === askId);
      if (frame) {
        const { readHtmlPage, framePage } = await import("./html_page.mjs");
        const decision = ask?.answer_message_id && room.messages.find(m => m.id === ask.answer_message_id)?.page_decision;
        markup = framePage(readHtmlPage(fs.readFileSync(file)), nonce, {
          closed: Boolean(ask && (ask.status !== "open" || room.status !== "open")),
          decision: decision?.page_id === entry.id ? decision : null
        });
      } else {
        const { htmlViewer } = await import("./html_viewer.mjs");
        markup = htmlViewer({ room, title:entry.title || entry.filename, id:entry.id, ask, nonce });
      }
      const policy = frame
        ? "sandbox allow-scripts allow-forms; default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'nonce-" + nonce + "'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'"
        : "default-src 'none'; frame-src 'self'; connect-src 'self'; style-src 'unsafe-inline'; script-src 'nonce-" + nonce + "'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'";
      response.writeHead(200, { "content-type":"text/html; charset=utf-8", "content-security-policy":policy,
        "x-content-type-options":"nosniff", "referrer-policy":"no-referrer", "cache-control":"private, no-store" });
      response.end(markup);
      return;
    }
    if (entry.content_type === REPORT_TYPE && url.searchParams.get("report") === "1") {
      const { parseReport, renderReportPage, reportCsp } = await import("./room_report.mjs");
      const parsed = parseReport(fs.readFileSync(file, "utf8"));
      if (!parsed.ok) { json(response, 422, { error: parsed.error.message }); return; }
      const nonce = crypto.randomBytes(18).toString("base64");
      const attachmentBase = "/api/rooms/" + encodeURIComponent(code) + "/attachments/";
      response.writeHead(200, {
        "content-type": "text/html; charset=utf-8", "x-content-type-options": "nosniff",
        "content-security-policy": reportCsp(nonce), "cache-control": "private, no-store",
      });
      response.end(renderReportPage(parsed.report, {
        nonce, roomTitle: room.title, backHref: "/rooms/" + encodeURIComponent(code),
        imageUrl: id => attachmentBase + encodeURIComponent(id),
      }));
      return;
    }
    const asciiName = String(entry.filename || entry.id).replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
    const viewAsText = INLINE_TEXT_ATTACHMENT_TYPES.includes(entry.content_type);
    const disposition = viewAsText || isImageType(entry.content_type) ? "inline" : "attachment";
    const headers = {
      "content-type": viewAsText || entry.content_type === HTML_TYPE ? "text/plain; charset=utf-8" : (entry.content_type || "application/octet-stream"),
      ...(viewAsText || entry.content_type === HTML_TYPE ? { "x-content-type-options": "nosniff" } : {}),
      "content-length": stat.size,
      "content-disposition": `${disposition}; filename="${asciiName}"`,
      "cache-control": "private, max-age=31536000, immutable",
    };
    // Surface the digest so a fetching agent can verify integrity in a single request
    // instead of also pulling GET /api/rooms/CODE to read the sidecar.
    if (entry.sha256) headers["x-attachment-sha256"] = entry.sha256;
    response.writeHead(200, headers);
    // Guard against a mid-stream read failure: an unhandled 'error' on the stream would
    // otherwise throw. writeHead already sent, so just tear the response down.
    fs.createReadStream(file).on("error", () => response.destroy()).pipe(response);
    return;
  }

  if (request.method !== "POST") { json(response, 405, { error: "Method not allowed" }); return; }

  // Human-only routes: everything under /viewer, the tray's /asks/... (seen, answer, dismiss)
  // and the response-mode toggle. Agents raise asks through /ask, which is not one of these.
  // /close is checked in its own handler because the room's creator may also close.
  if ((parts[3] === "viewer" || parts[3] === "asks" || parts[3] === "mode") && !fromHuman(request)) {
    json(response, 403, { error: HUMAN_ONLY_ERROR }); return;
  }

  // Attachment upload carries base64 bytes, far larger than a normal message, so it is
  // read with a higher body cap and handled before the shared small-cap readBody below.
  if (parts[3] === "attachments" && parts.length === 4) {
    if (room.status === "closed") { json(response, 409, { error: `Room ${code} is closed` }); return; }
    let uploadBody;
    try { uploadBody = await readBody(request, ATTACH_MAX_UPLOAD_BYTES); }
    catch (error) {
      if (/too large/i.test(error.message)) { json(response, 413, { error: `Attachment exceeds the ${formatBytes(ATTACH_MAX_BYTES)} limit` }); return; }
      throw error;
    }
    const uploader = String(uploadBody.name || room.viewer_name || "User").trim().slice(0, 80) || "User";
    if (usesViewerName(request, room, uploader)) { json(response, 403, { error: viewerNameError(room, uploader) }); return; }
    if (removedEntry(room, uploader)) { json(response, 403, { error: removedError(room, code, uploader) }); return; }
    const filename = String(uploadBody.filename || "file").trim().slice(0, 200) || "file";
    const contentType = String(uploadBody.content_type || "").trim().toLowerCase();
    if (!Object.hasOwn(ATTACH_TYPES, contentType)) { json(response, 415, { error: `Unsupported content type '${contentType}'. Allowed: ${Object.keys(ATTACH_TYPES).join(", ")}` }); return; }
    const buffer = Buffer.from(String(uploadBody.data_base64 || ""), "base64");
    if (!buffer.length) { json(response, 400, { error: "data_base64 is required" }); return; }
    if (buffer.length > ATTACH_MAX_BYTES) { json(response, 413, { error: `Attachment is ${formatBytes(buffer.length)}; the limit is ${formatBytes(ATTACH_MAX_BYTES)}` }); return; }
    let reportTitle;
    if (contentType === HTML_TYPE) {
      if (!/\.html?$/i.test(filename)) { json(response, 400, {error:"Use the .html or .htm filename suffix"}); return; }
      const { readHtmlPage, HTML_LIMIT } = await import("./html_page.mjs");
      if (buffer.length > HTML_LIMIT) { json(response, 413, {error:"HTML page exceeds 2 MiB"}); return; }
      try { reportTitle = readHtmlPage(buffer).title; if (!reportTitle) throw new Error("Give this HTML page a title in <title> before sharing it."); }
      catch (error) { json(response, 400, {error:error.message}); return; }
    }
    if (contentType === REPORT_TYPE) {
      const { parseReport, REPORT_LIMITS } = await import("./room_report.mjs");
      if (!isReportFilename(filename)) { json(response, 400, { error: "Use the .room-report.json filename suffix" }); return; }
      if (buffer.length > REPORT_LIMITS.fileBytes) { json(response, 413, { error: "Report exceeds " + formatBytes(REPORT_LIMITS.fileBytes) }); return; }
      let text;
      try { text = new TextDecoder("utf-8", { fatal: true }).decode(buffer); }
      catch { json(response, 400, { error: "Report must be UTF-8 text" }); return; }
      const parsed = parseReport(text, { isRoomImage: id => isImageType(room.attachments?.[id]?.content_type) });
      if (!parsed.ok) { json(response, 400, { error: (parsed.error.path || "report") + ": " + parsed.error.message }); return; }
      reportTitle = parsed.report.title;
    }
    const outcome = await withLock(() => {
      const freshState = loadState();
      const freshRoom = freshState.rooms[code];
      if (!freshRoom) return { status: 404, body: { error: `Room ${code} not found` } };
      if (freshRoom.status === "closed") return { status: 409, body: { error: `Room ${code} is closed` } };
      if (removedEntry(freshRoom, uploader)) return { status: 403, body: { error: removedError(freshRoom, code, uploader) } };
      const id = makeAttachmentId();
      const dir = path.join(ATTACH_DIR, freshRoom.code);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, id), buffer);
      const entry = {
        id, filename, content_type: contentType, size: buffer.length, ...(reportTitle && { title: reportTitle }),
        sha256: crypto.createHash("sha256").update(buffer).digest("hex"),
        uploaded_by: uploader, message_id: null, created_at: now(),
      };
      if (!freshRoom.attachments || typeof freshRoom.attachments !== "object") freshRoom.attachments = {};
      freshRoom.attachments[id] = entry;
      saveState(freshState);
      return { status: 201, body: attachmentSnapshot(entry) };
    });
    json(response, outcome.status, outcome.body); return;
  }

  const body = await readBody(request);

  if (parts[3] === "pin-plan" && parts.length === 4) {
    const outcome = await withLock(() => {
      const freshState = loadState();
      const fresh = freshState.rooms[code];
      if (fresh.status !== "open") return {status:409, body:{error:"Room is closed"}};
      if (!fresh.participants.some(p => p.role === "agent" && sameName(p.name, body.name)))
        return {status:403, body:{error:"Join the room as an agent before pinning a plan"}};
      const messageId = Number(body.message_id);
      if (!Number.isSafeInteger(messageId) || messageId < 1 || !body.page_id)
        return {status:400, body:{error:"Supply the page ID and its message number"}};
      if (!pageForAsk(fresh, messageId, body.page_id))
        return {status:404, body:{error:"No shared HTML page matches that page and message in this room"}};
      fresh.current_plan = {id:body.page_id, message_id:messageId};
      saveState(freshState);
      return {status:200, body:{current_plan:fresh.current_plan}};
    });
    if (outcome.status === 200) notify(code);
    json(response, outcome.status, outcome.body); return;
  }
  // POST reviews | reviews/verdict | reviews/revise | reviews/stop : agents
  // POST viewer/reviews/ID/drop|extend|stop                        : the human (gated above)
  // POST viewer/reviews/ID/item-add|item-edit|item-remove|item-restore : the human's checklist controls
  if (parts[3] === "reviews" && parts.length <= 5) {
    const action = parts.length === 4 ? "start" : parts[4];
    if (!["start", "verdict", "revise", "stop"].includes(action)) { json(response, 404, { error: "Not found" }); return; }
    const name = String(body.name || "").trim();
    if (usesViewerName(request, room, name)) { json(response, 403, { error: viewerNameError(room, name) }); return; }
    const outcome = await changeReview(code, 201, (freshRoom) => {
      if (removedEntry(freshRoom, name)) throw new ReviewError(403, removedError(freshRoom, code, name));
      return reviews[action](freshRoom, { ...body, name });
    });
    json(response, outcome.status, outcome.body); return;
  }
  if (parts[3] === "viewer" && parts[4] === "reviews" && parts.length === 7) {
    const outcome = await changeReview(code, 200, (freshRoom) => reviews.viewerAction(freshRoom, parts[5], parts[6], body));
    json(response, outcome.status, outcome.body); return;
  }
  // POST viewer/challenges and viewer/challenges/ID/cancel : the human (gated above)
  // POST challenges/answer                                 : the agent that was asked
  if (parts[3] === "viewer" && parts[4] === "challenges" && (parts.length === 5 || (parts.length === 7 && parts[6] === "cancel"))) {
    const outcome = await changeReview(code, parts.length === 5 ? 201 : 200, (freshRoom) => parts.length === 5 ? challenges.start(freshRoom, body) : challenges.cancel(freshRoom, parts[5]), "challenge");
    json(response, outcome.status, outcome.body); return;
  }
  if (parts[3] === "challenges" && parts[4] === "answer" && parts.length === 5) {
    const name = String(body.name || "").trim();
    if (usesViewerName(request, room, name)) { json(response, 403, { error: viewerNameError(room, name) }); return; }
    const outcome = await changeReview(code, 201, (freshRoom) => {
      if (removedEntry(freshRoom, name)) throw new ReviewError(403, removedError(freshRoom, code, name));
      return challenges.answer(freshRoom, { ...body, name });
    }, "challenge");
    json(response, outcome.status, outcome.body); return;
  }
  if (parts[3] === "join") {
    const name = String(body.name || "Agent").trim().slice(0, 80) || "Agent";
    if (usesViewerName(request, room, name)) { json(response, 403, { error: viewerNameError(room, name) }); return; }
    const outcome = await withLock(() => {
      const freshState = loadState();
      const freshRoom = freshState.rooms[code];
      if (!freshRoom) return { status: 404, body: { error: `Room ${code} not found` } };
      if (freshRoom.status === "closed") return { status: 409, body: { error: `Room ${code} is closed` } };
      if (removedEntry(freshRoom, name)) return { status: 403, body: { error: removedError(freshRoom, code, name) } };
      if (!freshRoom.participants.some((person) => person.name.toLowerCase() === name.toLowerCase())) {
        freshRoom.participants.push({ name, role: "agent", joined_at: now(), last_read_id: freshRoom.next_message_id - 1, color: nextParticipantColor(freshRoom) });
        const joined = addMessage(freshRoom, "Room", `${name} joined the meeting.`, "system");
        freshRoom.participants.at(-1).last_read_id = joined.id;
      } else {
        const participant = freshRoom.participants.find((person) => person.name.toLowerCase() === name.toLowerCase());
        // This reply carries the whole transcript. A confirming client says when it has it.
        if (!body.confirm) participant.last_read_id = freshRoom.next_message_id - 1;
      }
      setReceipt(freshRoom, name, { confirms: Boolean(body.confirm) });
      saveState(freshState);
      return { status: 200, body: { ...publicRoom(freshRoom), ...(body.confirm ? { confirm: freshRoom.next_message_id - 1 } : {}) } };
    });
    if (outcome.status === 200) notify(code);
    json(response, outcome.status, outcome.body); return;
  }

  // The agent's program has everything up to this message. Allowed in a closed room, and a
  // no-op for a name that left. Never moves the bookmark back.
  if (parts[3] === "messages" && parts[4] === "received" && parts.length === 5) {
    const name = String(body.name || "").trim();
    const upTo = Number(body.up_to);
    if (!name || !Number.isInteger(upTo) || upTo < 0) { json(response, 400, { error: "name and up_to are required" }); return; }
    if (usesViewerName(request, room, name)) { json(response, 403, { error: viewerNameError(room, name) }); return; }
    const outcome = await withLock(() => {
      const freshState = loadState();
      const freshRoom = freshState.rooms[code];
      if (!freshRoom) return { status: 404, body: { error: `Room ${code} not found` } };
      const participant = freshRoom.participants.find((person) => person.role === "agent" && sameName(person.name, name));
      if (!participant) return { status: 200, body: { up_to: null } };
      const id = Math.min(upTo, freshRoom.next_message_id - 1);
      let changed = false;
      if (id > Number(participant.last_read_id || 0)) { participant.last_read_id = id; changed = true; }
      for (const ask of freshRoom.asks || []) {
        if (!ask.delivered_at && ask.answer_message_id && ask.answer_message_id <= id && sameName(ask.sender, name)) { ask.delivered_at = now(); changed = true; }
      }
      const shown = setReceipt(freshRoom, participant.name, { confirms: true, id: Math.max(id, receiptOf(freshRoom, name).id) });
      if (changed || shown) saveState(freshState);
      return { status: 200, body: { up_to: participant.last_read_id }, shown };
    });
    if (outcome.shown) notifyViewers(code);
    json(response, outcome.status, outcome.body); return;
  }

  if (parts[3] === "messages" && parts.length === 4) {
    const name = String(body.name || "Agent").trim().slice(0, 80) || "Agent";
    if (usesViewerName(request, room, name)) { json(response, 403, { error: viewerNameError(room, name) }); return; }
    const content = String(body.content || "").trim();
    const hasAttachments = Array.isArray(body.attachments) && body.attachments.length > 0;
    if (!content && !hasAttachments) { json(response, 400, { error: "Content or an attachment is required" }); return; }
    const outcome = await withLock(() => {
      const freshState = loadState();
      const freshRoom = freshState.rooms[code];
      if (!freshRoom) return { status: 404, body: { error: `Room ${code} not found` } };
      const earlier = earlierPost(freshRoom, body, name, "agent");
      if (earlier) return earlier;
      if (freshRoom.status === "closed") return { status: 409, body: { error: `Room ${code} is closed` } };
      if (removedEntry(freshRoom, name)) return { status: 403, body: { error: removedError(freshRoom, code, name) } };
      if (!freshRoom.participants.some((person) => person.name.toLowerCase() === name.toLowerCase())) freshRoom.participants.push({ name, role: "agent", joined_at: now(), last_read_id: freshRoom.next_message_id - 1, color: nextParticipantColor(freshRoom) });
      const replaces = body.replaces === undefined ? null : Number(body.replaces);
      if (replaces !== null) {
        const problem = withdrawProblem(freshRoom, replaces, name);
        if (problem) return problem;
        if (sameName(name, freshRoom.viewer_name) || !addressedTo({ kind: "agent", content }, freshRoom.viewer_name, true)) {
          return { status: 400, body: { error: `A replacement needs a new tray entry: @-mention ${freshRoom.viewer_name || "the human"}, or use ask. To only remove the old entry, use withdraw.` } };
        }
      }
      const message = addMessage(freshRoom, name, content);
      if (clientId(body)) message.client_id = clientId(body);
      const resolved = resolveAttachments(freshRoom, body.attachments, message.id);
      if (resolved.length) message.attachments = resolved;
      // Fallback: an agent message that @-mentions the human viewer lands in the Needs-you tray too.
      let implicitAsk = null;
      if (content && !sameName(name, freshRoom.viewer_name) && addressedTo(message, freshRoom.viewer_name, true)) implicitAsk = addAsk(freshRoom, message, true);
      if (replaces !== null) { withdrawAsk(freshRoom, replaces); message.replaces = replaces; }
      saveState(freshState);
      return { status: 201, body: { message, ...(implicitAsk ? { ask: implicitAsk } : {}), ...(replaces !== null ? { withdrew: replaces } : {}), ...viewerPresence(freshRoom) } };
    });
    if (outcome.status === 201) notify(code);
    json(response, outcome.status, outcome.body); return;
  }

  // Explicit ask: the agent needs something from the human. Stored as a message of kind
  // "ask" (so it is in the transcript) plus an open entry in room.asks for the tray.
  if (parts[3] === "ask" && parts.length === 4) {
    const name = String(body.name || "Agent").trim().slice(0, 80) || "Agent";
    if (usesViewerName(request, room, name)) { json(response, 403, { error: viewerNameError(room, name) }); return; }
    const content = String(body.content || "").trim();
    if (!content) { json(response, 400, { error: "Content is required" }); return; }
    const outcome = await withLock(() => {
      const freshState = loadState();
      const freshRoom = freshState.rooms[code];
      if (!freshRoom) return { status: 404, body: { error: `Room ${code} not found` } };
      const earlier = earlierPost(freshRoom, body, name, "ask");
      if (earlier) return earlier;
      if (freshRoom.status === "closed") return { status: 409, body: { error: `Room ${code} is closed` } };
      if (removedEntry(freshRoom, name)) return { status: 403, body: { error: removedError(freshRoom, code, name) } };
      if (!freshRoom.participants.some((person) => sameName(person.name, name))) freshRoom.participants.push({ name, role: "agent", joined_at: now(), last_read_id: freshRoom.next_message_id - 1, color: nextParticipantColor(freshRoom) });
      const replaces = body.replaces === undefined ? null : Number(body.replaces);
      const problem = replaces === null ? null : withdrawProblem(freshRoom, replaces, name);
      if (problem) return problem;
      const message = addMessage(freshRoom, name, content, "ask");
      if (clientId(body)) message.client_id = clientId(body);
      const resolved = resolveAttachments(freshRoom, body.attachments, message.id);
      if (resolved.length) message.attachments = resolved;
      const ask = addAsk(freshRoom, message, false);
      if (replaces !== null) { withdrawAsk(freshRoom, replaces); message.replaces = replaces; }
      saveState(freshState);
      return { status: 201, body: { message, ask, ...(replaces !== null ? { withdrew: replaces } : {}), ...viewerPresence(freshRoom) } };
    });
    if (outcome.status === 201) notify(code);
    json(response, outcome.status, outcome.body); return;
  }

  if (parts[3] === "withdraw" && parts.length === 4) {
    const name = String(body.name || "Agent").trim().slice(0, 80) || "Agent";
    if (usesViewerName(request, room, name)) { json(response, 403, { error: viewerNameError(room, name) }); return; }
    const outcome = await withLock(() => {
      const freshState = loadState();
      const freshRoom = freshState.rooms[code];
      if (!freshRoom) return { status: 404, body: { error: `Room ${code} not found` } };
      if (freshRoom.status === "closed") return { status: 409, body: { error: `Room ${code} is closed` } };
      if (removedEntry(freshRoom, name)) return { status: 403, body: { error: removedError(freshRoom, code, name) } };
      const problem = withdrawProblem(freshRoom, Number(body.ask), name);
      if (problem) return problem;
      const ask = withdrawAsk(freshRoom, Number(body.ask));
      saveState(freshState);
      return { status: 200, body: { ask, asks: openAsks(freshRoom) } };
    });
    if (outcome.status === 200) notify(code);
    json(response, outcome.status, outcome.body); return;
  }

  // The viewer reports which asks it has actually shown (tray open, tab visible). This is
  // the only way an agent can tell "open and seen" from "open and never looked at". It is
  // not a message: no id, no wake-up for waiting agents, no change to updated_at.
  if (parts[3] === "asks" && parts[4] === "seen" && parts.length === 5) {
    const ids = (Array.isArray(body.ids) ? body.ids : []).map(Number).filter(Number.isFinite);
    touchViewer(code);
    const outcome = await withLock(() => {
      const freshState = loadState();
      const freshRoom = freshState.rooms[code];
      if (!freshRoom) return { status: 404, body: { error: `Room ${code} not found` } };
      let changed = false;
      for (const ask of freshRoom.asks || []) {
        if (ask.status === "open" && !ask.seen_at && ids.includes(ask.id)) { ask.seen_at = now(); changed = true; }
      }
      if (changed) saveState(freshState);
      return { status: 200, body: { asks: openAsks(freshRoom) } };
    });
    json(response, outcome.status, outcome.body); return;
  }

  // Human viewer answers or dismisses an ask from the tray. Answering posts a human
  // message "@Asker <answer>" and records its id on the ask so the asker's next poll
  // carries answers_ask = <id> (and should_respond = true) even in addressed-only mode.
  if (parts[3] === "asks" && parts.length === 6 && ["answer", "dismiss", "review"].includes(parts[5])) {
    const askId = Number(parts[4]);
    const action = parts[5];
    let answer = String(body.answer || "").trim().slice(0, 20000);
    const attachmentIds = body.attachments ?? [];
    if (action === "answer" && !Array.isArray(attachmentIds)) {
      json(response, 400, { error: "Attachments must be a list of IDs" }); return;
    }
    if (action === "answer" && !body.page_id && !answer && !attachmentIds.length) {
      json(response, 400, { error: "Answer text or an attachment is required" }); return;
    }
    let review;
    const pageAnswer = body.page_id !== undefined || action === "review";
    if (pageAnswer) {
      const page = pageForAsk(room, askId, body.page_id);
      if (!page || action === "dismiss") { json(response, 400, {error:"Page does not belong to this review request"}); return; }
      const { readHtmlPage, reviewChoices } = await import("./html_page.mjs");
      try {
        const schema = readHtmlPage(fs.readFileSync(path.join(ATTACH_DIR, room.code, page.id))).decisions;
        review = reviewChoices(schema, body.choices, body.notes);
        answer = review.answer;
      } catch (error) { json(response, 400, {error:error.message}); return; }
    }
    const outcome = await withLock(() => {
      const freshState = loadState();
      const freshRoom = freshState.rooms[code];
      if (!freshRoom) return { status: 404, body: { error: `Room ${code} not found` }, changed: false };
      const ask = (freshRoom.asks || []).find((candidate) => candidate.id === askId);
      if (!ask) return { status: 404, body: { error: `Ask #${askId} not found in ${code}` }, changed: false };
      if (pageAnswer && (ask.status !== "open" || freshRoom.status !== "open")) return {status:409, body:{error:"This review is already closed"}, changed:false};
      if (action !== "dismiss" && ask.status === "withdrawn") return { status: 409, body: { error: `${ask.sender} withdrew this, so your reply was not sent.` }, changed: false };
      if (action === "review") return {status:200, body:review, changed:false};
      if (ask.status !== "open") return { status: 200, body: { ask, asks: openAsks(freshRoom), participants: freshRoom.participants }, changed: false };
      if (action === "answer" && freshRoom.status === "closed") return { status: 409, body: { error: `Room ${code} is closed` }, changed: false };
      const who = String(freshRoom.viewer_name || "User").trim().slice(0, 80) || "User";
      let message = null;
      if (action === "answer") {
        const storedAttachments = freshRoom.attachments || {};
        if (attachmentIds.some((id) => typeof id !== "string" || !Object.hasOwn(storedAttachments, id))) {
          return { status: 400, body: { error: "An attachment was not found in this room" }, changed: false };
        }
        if (!freshRoom.participants.some((person) => sameName(person.name, who))) {
          freshRoom.participants.push({ name: who, role: "human", joined_at: now(), color: nextParticipantColor(freshRoom) });
          addMessage(freshRoom, "Room", `${who} joined the meeting.`, "system");
        }
        message = addMessage(freshRoom, who, `@${ask.sender} ${answer}`, "human");
        const attachments = resolveAttachments(freshRoom, [...new Set(attachmentIds)], message.id);
        if (attachments.length) message.attachments = attachments;
        if (pageAnswer) message.page_decision = {page_id:body.page_id, choices:body.choices, notes:body.notes};
        ask.answer = answer; ask.answer_message_id = message.id; ask.status = "answered";
      } else {
        ask.status = "dismissed";
      }
      ask.answered_at = now();
      saveState(freshState);
      return { status: 200, body: { ask, message, asks: openAsks(freshRoom), participants: freshRoom.participants }, changed: true };
    });
    if (outcome.changed) notify(code);
    json(response, outcome.status, outcome.body); return;
  }

  if (parts[3] === "viewer" && parts[4] === "objective" && parts.length === 5) {
    const objective = typeof body.objective === "string" ? body.objective.trim() : "";
    if (!objective || objective.length > 4000) {
      json(response, 400, {error:"Enter an objective of 1–4000 characters."}); return;
    }
    const result = await withLock(() => {
      const state = loadState();
      const current = state.rooms[code];
      const value = () => ({objective:current.objective, objective_revision:current.objective_revision || 0});
      if (current.status !== "open") return {status:409, body:{error:"The room is closed."}};
      if (objective === current.objective) return {status:200, body:value()};
      if (body.previous_objective !== undefined && body.previous_objective !== current.objective)
        return {status:409, body:{error:"The objective changed in another tab. Review the current objective before saving.", ...value()}};
      current.objective = objective;
      const event = addMessage(current, "Room", (current.viewer_name || "User") + " changed the objective to: " + objective, "system");
      current.objective_revision = event.id;
      saveState(state);
      return {status:200, body:value(), changed:true};
    });
    if (result.changed) notify(code);
    json(response, result.status, result.body); return;
  }
  if (parts[3] === "viewer" && parts[4] === "messages") {
    const content = String(body.content || "").trim();
    const hasAttachments = Array.isArray(body.attachments) && body.attachments.length > 0;
    if (!content && !hasAttachments) { json(response, 400, { error: "Content or an attachment is required" }); return; }
    const outcome = await withLock(() => {
      const freshState = loadState();
      const freshRoom = freshState.rooms[code];
      if (!freshRoom) return { status: 404, body: { error: `Room ${code} not found` } };
      if (freshRoom.status === "closed") return { status: 409, body: { error: `Room ${code} is closed` } };
      const name = String(freshRoom.viewer_name || "User").trim().slice(0, 80) || "User";
      if (!freshRoom.participants.some((person) => person.name.toLowerCase() === name.toLowerCase())) {
        freshRoom.participants.push({ name, role: "human", joined_at: now(), color: nextParticipantColor(freshRoom) });
        addMessage(freshRoom, "Room", `${name} joined the meeting.`, "system");
      }
      const message = addMessage(freshRoom, name, content, "human");
      const resolved = resolveAttachments(freshRoom, body.attachments, message.id);
      if (resolved.length) message.attachments = resolved;
      saveState(freshState);
      return { status: 201, body: { message, participants: freshRoom.participants } };
    });
    if (outcome.status === 201) notify(code);
    json(response, outcome.status, outcome.body); return;
  }

  if (parts[3] === "viewer" && parts[4] === "leave") {
    const outcome = await withLock(() => {
      const freshState = loadState();
      const freshRoom = freshState.rooms[code];
      if (!freshRoom) return { status: 404, body: { error: `Room ${code} not found` }, changed: false };
      const name = String(freshRoom.viewer_name || "User").trim().slice(0, 80) || "User";
      const index = freshRoom.participants.findIndex((person) => person.name.toLowerCase() === name.toLowerCase());
      let changed = false;
      if (index >= 0) {
        freshRoom.participants.splice(index, 1);
        addMessage(freshRoom, "Room", `${name} left the meeting.`, "system");
        saveState(freshState);
        changed = true;
      }
      return { status: 200, body: publicRoom(freshRoom), changed };
    });
    if (outcome.changed) notify(code);
    json(response, outcome.status, outcome.body); return;
  }

  // Human-viewer moderation. Removing an agent drops it from the participant list,
  // blocks join/send/listen for that name (403) and wakes its long-poll so the
  // watcher sees the 403 promptly. Re-admit lifts the block; the agent must rejoin.
  if (parts[3] === "viewer" && parts[4] === "remove") {
    const name = String(body.name || "").trim().slice(0, 80);
    if (!name) { json(response, 400, { error: "name is required" }); return; }
    const outcome = await withLock(() => {
      const freshState = loadState();
      const freshRoom = freshState.rooms[code];
      if (!freshRoom) return { status: 404, body: { error: `Room ${code} not found` } };
      if (freshRoom.status === "closed") return { status: 409, body: { error: `Room ${code} is closed` } };
      const who = String(freshRoom.viewer_name || "User").trim().slice(0, 80) || "User";
      const index = freshRoom.participants.findIndex((person) => sameName(person.name, name));
      if (sameName(name, freshRoom.viewer_name) || (index >= 0 && freshRoom.participants[index].role === "human")) { return { status: 400, body: { error: "The human viewer cannot be removed" } }; }
      const display = index >= 0 ? freshRoom.participants[index].name : name;
      if (index >= 0) freshRoom.participants.splice(index, 1);
      if (!Array.isArray(freshRoom.removed)) freshRoom.removed = [];
      if (!removedEntry(freshRoom, display)) freshRoom.removed.push(display);
      addMessage(freshRoom, "Room", `${who} removed ${display} from the meeting.`, "system");
      saveState(freshState);
      return { status: 200, body: publicRoom(freshRoom) };
    });
    if (outcome.status === 200) notify(code);
    json(response, outcome.status, outcome.body); return;
  }

  if (parts[3] === "viewer" && parts[4] === "readmit") {
    const name = String(body.name || "").trim().slice(0, 80);
    if (!name) { json(response, 400, { error: "name is required" }); return; }
    const outcome = await withLock(() => {
      const freshState = loadState();
      const freshRoom = freshState.rooms[code];
      if (!freshRoom) return { status: 404, body: { error: `Room ${code} not found` }, changed: false };
      if (freshRoom.status === "closed") return { status: 409, body: { error: `Room ${code} is closed` }, changed: false };
      const who = String(freshRoom.viewer_name || "User").trim().slice(0, 80) || "User";
      const entry = removedEntry(freshRoom, name);
      let changed = false;
      if (entry) {
        freshRoom.removed = freshRoom.removed.filter((candidate) => !sameName(candidate, name));
        addMessage(freshRoom, "Room", `${who} allowed ${entry} to rejoin the meeting.`, "system");
        saveState(freshState);
        changed = true;
      }
      return { status: 200, body: publicRoom(freshRoom), changed };
    });
    if (outcome.changed) notify(code);
    json(response, outcome.status, outcome.body); return;
  }

  if (parts[3] === "mode") {
    const enabled = Boolean(body.addressed_only);
    const outcome = await withLock(() => {
      const freshState = loadState();
      const freshRoom = freshState.rooms[code];
      if (!freshRoom) return { status: 404, body: { error: `Room ${code} not found` }, changed: false };
      let changed = false;
      if (freshRoom.addressed_only !== enabled) {
        freshRoom.addressed_only = enabled;
        addMessage(freshRoom, "Room", `Only speak when addressed is now ${enabled ? "on" : "off"}.`, "system");
        saveState(freshState);
        changed = true;
      }
      return { status: 200, body: publicRoom(freshRoom), changed };
    });
    if (outcome.changed) notify(code);
    json(response, outcome.status, outcome.body); return;
  }

  if (parts[3] === "leave") {
    const name = String(body.name || "Agent").trim().slice(0, 80) || "Agent";
    if (usesViewerName(request, room, name)) { json(response, 403, { error: viewerNameError(room, name) }); return; }
    const outcome = await withLock(() => {
      const freshState = loadState();
      const freshRoom = freshState.rooms[code];
      if (!freshRoom) return { status: 404, body: { error: `Room ${code} not found` }, changed: false };
      const index = freshRoom.participants.findIndex((person) => person.name.toLowerCase() === name.toLowerCase());
      let changed = false;
      if (index >= 0) {
        freshRoom.participants.splice(index, 1);
        addMessage(freshRoom, "Room", `${name} left the meeting.`, "system");
        saveState(freshState);
        changed = true;
      }
      return { status: 200, body: publicRoom(freshRoom), changed };
    });
    if (outcome.changed) notify(code);
    json(response, outcome.status, outcome.body); return;
  }

  if (parts[3] === "close") {
    const name = String(body.name || "Host").trim().slice(0, 80) || "Host";
    const summary = String(body.summary || "Meeting concluded.").trim().slice(0, 10000) || "Meeting concluded.";
    const outcome = await withLock(() => {
      const freshState = loadState();
      const freshRoom = freshState.rooms[code];
      if (!freshRoom) return { status: 404, body: { error: `Room ${code} not found` }, changed: false };
      // Only the creator (chair) or the human viewer may close. Any other agent gets a
      // 403 with guidance, so an over-eager model cannot end a meeting for everyone.
      // A removed name loses every privilege, creator included: "remove" must fully sever control.
      if (freshRoom.status !== "closed" && removedEntry(freshRoom, name)) return { status: 403, body: { error: removedError(freshRoom, code, name) }, changed: false };
      // Closing under the human's name needs the human lane. The creator's own name still
      // works from the agent lane (agent names are self-asserted; binding them is a separate matter).
      if (freshRoom.status !== "closed" && !sameName(name, freshRoom.created_by) && usesViewerName(request, freshRoom, name)) {
        return { status: 403, body: { error: HUMAN_ONLY_ERROR }, changed: false };
      }
      const mayClose = sameName(name, freshRoom.created_by) || sameName(name, freshRoom.viewer_name)
        || freshRoom.participants.some((person) => person.role === "human" && sameName(person.name, name));
      if (!mayClose && freshRoom.status !== "closed") {
        return { status: 403, body: { error: `Only the room creator (${freshRoom.created_by || "Host"}) or the human viewer (${freshRoom.viewer_name || "User"}) can close ${code}. Post your final message and keep listening, or leave the room instead.` }, changed: false };
      }
      let changed = false;
      if (freshRoom.status !== "closed") {
        reviews.roomClosing(freshRoom);
        challenges.roomClosing(freshRoom);
        freshRoom.status = "closed"; freshRoom.summary = summary;
        addMessage(freshRoom, name, `Meeting closed. ${summary}`, "summary");
        changed = true;
      }
      if (freshRoom.participants.length) { freshRoom.participants = []; changed = true; }
      if (changed) { saveState(freshState); flushTranscripts(freshState); }
      return { status: 200, body: publicRoom(freshRoom), changed };
    });
    if (outcome.changed) notify(code);
    json(response, outcome.status, outcome.body); return;
  }

  json(response, 404, { error: "Not found" });
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;" })[char]);
}

function icon(pathValue, viewBox = "0 0 24 24") {
  return `<svg viewBox="${viewBox}" aria-hidden="true"><path d="${pathValue}"/></svg>`;
}

const ICONS = {
  mic: icon("M12 14a3 3 0 0 0 3-3V5a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3Zm5.3-3a5.3 5.3 0 0 1-10.6 0H5a7 7 0 0 0 6 6.92V21H8v2h8v-2h-3v-3.08A7 7 0 0 0 19 11h-1.7Z"),
  camera: icon("M17 10.5V7a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-3.5l5 4v-11l-5 4Z"),
  captions: icon("M19 4H5a3 3 0 0 0-3 3v10a3 3 0 0 0 3 3h14a3 3 0 0 0 3-3V7a3 3 0 0 0-3-3ZM11 11H8.5a1.5 1.5 0 0 0 0 3H11v2H8.5a3.5 3.5 0 0 1 0-7H11v2Zm4.5 5H13v-2h2.5a1.5 1.5 0 0 0 0-3H13V9h2.5a3.5 3.5 0 0 1 0 7Z"),
  hand: icon("M18 11V6.5a1.5 1.5 0 0 0-3 0V10h-1V4.5a1.5 1.5 0 0 0-3 0V10h-1V5.5a1.5 1.5 0 0 0-3 0V12H6V8.5a1.5 1.5 0 0 0-3 0V15c0 4.42 3.58 8 8 8h1a9 9 0 0 0 9-9v-3a1.5 1.5 0 0 0-3 0Z"),
  more: icon("M5 10a2 2 0 1 0 0 4 2 2 0 0 0 0-4Zm7 0a2 2 0 1 0 0 4 2 2 0 0 0 0-4Zm7 0a2 2 0 1 0 0 4 2 2 0 0 0 0-4Z"),
  hangup: icon("M21.7 16.6a15.9 15.9 0 0 0-19.4 0 1 1 0 0 0-.3 1.5l2 3a1 1 0 0 0 1.3.3l3.2-1.8a1 1 0 0 0 .5-.9v-2.1a11.7 11.7 0 0 1 6 0v2.1a1 1 0 0 0 .5.9l3.2 1.8a1 1 0 0 0 1.3-.3l2-3a1 1 0 0 0-.3-1.5Z"),
  people: icon("M16 11c1.66 0 3-1.34 3-3s-1.34-3-3-3-3 1.34-3 3 1.34 3 3 3ZM8 11c1.66 0 3-1.34 3-3S9.66 5 8 5 5 6.34 5 8s1.34 3 3 3Zm0 2c-2.33 0-7 1.17-7 3.5V19h14v-2.5C15 14.17 10.33 13 8 13Zm8 0c-.29 0-.62.02-.97.05 1.16.84 1.97 1.97 1.97 3.45V19h6v-2.5c0-2.33-4.67-3.5-7-3.5Z"),
  chat: icon("M20 2H4a2 2 0 0 0-2 2v18l4-4h14a2 2 0 0 0 2-2V4a2 2 0 0 0-2-2Z"),
  copy: icon("M16 1H4a2 2 0 0 0-2 2v14h2V3h12V1Zm3 4H8a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2Zm0 16H8V7h11v14Z"),
  download: icon("M5 20h14v-2H5v2ZM19 9h-4V3H9v6H5l7 7 7-7Z"),
  close: icon("M18.3 5.7 12 12l6.3 6.3-1.4 1.4L12 13.4l-6.3 6.3-1.4-1.4L10.6 12 4.3 5.7l1.4-1.4L12 10.6l6.3-6.3 1.4 1.4Z"),
  clip: icon("M16.5 6.5v10a4.5 4.5 0 1 1-9 0V5a3 3 0 0 1 6 0v9.5a1.5 1.5 0 0 1-3 0V6H8v8.5a3 3 0 0 0 6 0V5a4.5 4.5 0 0 0-9 0v11.5a6 6 0 0 0 12 0v-10h-1.5Z"),
  bell: icon("M12 22a2.5 2.5 0 0 0 2.45-2h-4.9A2.5 2.5 0 0 0 12 22Zm7-6V11c0-3.07-1.63-5.64-4.5-6.32V4a2.5 2.5 0 0 0-5 0v.68C6.63 5.36 5 7.92 5 11v5l-2 2v1h18v-1l-2-2Z"),
};

function renderMessageText(container, content) {
  const text = String(content ?? "");
  const closing = { ")": "(", "]": "[", "}": "{" };
  const document = container.ownerDocument;
  let offset = 0;

  for (const match of text.matchAll(/(?<![\p{L}\p{N}_:/])https?:\/\/[^\s<>"'\\]+/giu)) {
    const candidate = match[0];
    const balance = { "(": 0, "[": 0, "{": 0 };
    for (const char of candidate) {
      if (Object.hasOwn(balance, char)) balance[char]++;
      if (Object.hasOwn(closing, char)) balance[closing[char]]--;
    }

    let end = candidate.length;
    while (end > 0) {
      const tail = candidate[end - 1];
      if (/[.,!?;:]/.test(tail)) {
        end--;
      } else if (balance[closing[tail]] < 0) {
        balance[closing[tail]]++;
        end--;
      } else {
        break;
      }
    }

    const label = candidate.slice(0, end);
    let url;
    try { url = new URL(label); } catch { continue; }
    if (url.protocol !== "http:" && url.protocol !== "https:") continue;
    const anchor = document.createElement("a");
    anchor.href = url.href;
    anchor.target = "_blank";
    anchor.rel = "noopener noreferrer";
    anchor.textContent = label;
    container.append(text.slice(offset, match.index), anchor);
    offset = match.index + label.length;
  }

  container.append(text.slice(offset));
}

function setupObjective(room, request, parseResponse) {
  const objectiveText = document.getElementById("objectiveText");
  const edit = document.getElementById("objectiveEdit");
  const form = document.getElementById("objectiveEditor");
  const input = document.getElementById("objectiveInput");
  const save = document.getElementById("objectiveSave");
  const cancel = document.getElementById("objectiveCancel");
  const error = document.getElementById("objectiveError");
  let revision = room.objective_revision || 0;
  let original = room.objective;
  let closed = room.status === "closed";
  function finish() {
    form.hidden = true;
    edit.hidden = closed;
    objectiveText.hidden = false;
    if (!closed) edit.focus();
  }
  function sync(data) {
    if (data.objective !== undefined && (data.objective_revision || 0) >= revision) {
      revision = data.objective_revision || 0;
      objectiveText.textContent = data.objective;
    }
    if (data.status === "closed") { closed = true; finish(); }
  }
  edit.onclick = () => {
    original = objectiveText.textContent;
    input.value = original;
    error.textContent = "";
    objectiveText.hidden = true;
    edit.hidden = true;
    form.hidden = false;
    input.focus();
  };
  cancel.onclick = finish;
  form.onsubmit = async event => {
    event.preventDefault();
    if (save.disabled) return;
    save.disabled = cancel.disabled = true;
    error.textContent = "";
    try {
      const response = await request("/api/rooms/" + encodeURIComponent(room.code) + "/viewer/objective", {
        method:"POST", headers:{"Content-Type":"application/json"},
        body:JSON.stringify({objective:input.value, previous_objective:original})
      });
      const data = await parseResponse(response);
      sync(data);
      if (!response.ok) {
        if (response.status === 409 && data.objective !== undefined) {
          objectiveText.hidden = false;
          original = objectiveText.textContent;
        }
        throw new Error(data.error || "Could not save the objective.");
      }
      finish();
    } catch (problem) { error.textContent = problem.message; }
    finally { save.disabled = cancel.disabled = false; }
  };
  return sync;
}

function setupPageLibrary(code, initialPlan, request, parseResponse) {
  const dialog = document.getElementById("pagesDialog");
  const list = document.getElementById("pagesList");
  const search = document.getElementById("pagesSearch");
  const pin = document.getElementById("openPlan");
  let pages = [];
  let current;
  let sequence = 0;
  function updatePin(plan) {
    current = plan;
    pin.hidden = !plan;
    if (plan) pin.href = "/api/rooms/" + encodeURIComponent(code) + "/attachments/" +
      encodeURIComponent(plan.id) + "?page=1&ask=" + encodeURIComponent(plan.message_id);
    else pin.removeAttribute("href");
  }
  const labels = {open:"Waiting for you", answered:"Answered", delivered:"Answered and delivered", dismissed:"Dismissed", withdrawn:"Withdrawn", shared:"Shared"};
  function render() {
    const query = search.value.trim().toLowerCase();
    list.replaceChildren();
    for (const page of pages) {
      if (!page.title.toLowerCase().includes(query)) continue;
      const item = document.createElement("li");
      const link = document.createElement("a");
      link.href = page.url;
      link.target = "_blank";
      link.rel = "noopener";
      link.textContent = page.title;
      const meta = document.createElement("small");
      const pinned = page.id === current?.id && page.message_id === current?.message_id;
      meta.textContent = [pinned && "Current plan", page.sender, "#" + page.message_id, labels[page.status]].filter(Boolean).join(" · ");
      item.append(link, meta);
      if (page.answer != null) {
        const details = document.createElement("details");
        const summary = document.createElement("summary");
        summary.textContent = "Your answer";
        const answer = document.createElement("p");
        answer.textContent = page.answer;
        details.append(summary, answer);
        item.append(details);
      }
      list.append(item);
    }
    if (!list.children.length) list.textContent = query ? "No matching titles." : "No pages or files shared yet.";
  }
  async function refresh() {
    const ticket = ++sequence;
    try {
      const response = await request("/api/rooms/" + encodeURIComponent(code) + "/pages");
      const data = await parseResponse(response);
      if (!response.ok) throw new Error(data.error || "Could not load pages");
      if (ticket !== sequence) return;
      const changed = JSON.stringify([pages, current]) !== JSON.stringify([data.pages, data.current_plan]);
      const first = list.dataset.loaded !== "true";
      pages = data.pages;
      updatePin(data.current_plan);
      if (changed || first) render();
      list.dataset.loaded = "true";
    } catch (error) {
      if (ticket === sequence) { list.dataset.loaded = ""; list.textContent = error.message; }
    }
  }
  document.getElementById("pages").onclick = () => { dialog.showModal(); search.focus(); refresh(); };
  document.getElementById("pagesClose").onclick = () => dialog.close();
  search.oninput = render;
  updatePin(initialPlan);
  return plan => {
    if (dialog.open) refresh();
    else if (plan !== undefined) updatePin(plan);
  };
}

function setupReviews(code, request, parseResponse, notifyUser) {
  const bar = document.getElementById("reviews");
  const opened = new Set();
  const drafts = new Map(); // text being typed, kept when new room data redraws the bar
  let shown = "", latestData = null;
  const node = (tag, className, text) => {
    const item = document.createElement(tag);
    if (className) item.className = className;
    if (text !== undefined) item.textContent = text;
    return item;
  };
  const chip = (entry) => {
    const name = entry.held ? "PRIVATE" : entry.verdict || "WAITING";
    return node("span", "verdict v-" + name.toLowerCase(), name + (entry.problems ? " · " + entry.problems : ""));
  };
  const states = {
    reviewing: r => r.waiting.length === r.reviewers.length ? "Waiting for verdicts" : (r.reviewers.length - r.waiting.length) + " of " + r.reviewers.length + " in",
    revising: r => "Waiting for " + r.author + "'s next version",
    blocked: () => "A reviewer is blocked",
    approved: r => r.needs_human ? "Agents approve. Your turn." : "Agents approved",
    unresolved: r => r.needs_human ? "No agreement. Your turn." : "Ended without agreement",
    stopped: () => "Stopped",
  };
  async function act(button, id, action, body, question) {
    if (question && !confirm(question)) return;
    button.disabled = true;
    try {
      const response = await request("/api/rooms/" + encodeURIComponent(code) + "/viewer/reviews/" + id + "/" + action, {
        method: "POST", headers: {"content-type": "application/json"}, body: JSON.stringify(body || {})
      });
      const data = await parseResponse(response);
      if (!response.ok) throw new Error(data.error || "Could not update the review");
      sync(data);
      return true;
    } catch (error) { notifyUser(error.message); button.disabled = false; return false; }
  }
  const button = (label, name, onclick) => {
    const item = node("button", "", label);
    item.type = "button";
    if (name) item.setAttribute("aria-label", name);
    item.onclick = onclick;
    return item;
  };
  // Tell the human what a change to the list sets off, before it happens.
  function warning(review, verb) {
    if (review.status === "approved") return verb + " and reopen this review for one more round?";
    const answered = ["reviewing", "blocked"].includes(review.phase) ? review.rounds.at(-1).verdicts.map(entry => entry.reviewer).filter(name => review.reviewers.includes(name)) : [];
    return answered.length ? verb + "? " + answered.join(", ") + " will be asked to answer this round again." : "";
  }
  function itemForm(review, key, label, save, cancel) {
    const form = node("form", "item-form");
    const input = node("input");
    input.maxLength = 300; input.required = true; input.value = drafts.get(key) || "";
    input.dataset.draft = key;
    input.placeholder = cancel ? "" : "Something that must be true";
    input.setAttribute("aria-label", label);
    input.oninput = () => drafts.set(key, input.value);
    const submit = node("button", "", cancel ? "Save" : "Add item");
    submit.type = "submit";
    form.append(input, submit);
    if (cancel) form.append(button("Cancel", "", cancel));
    form.onsubmit = async event => {
      event.preventDefault();
      const text = input.value.trim();
      if (!text) return;
      drafts.delete(key);
      if (!await save(submit, text)) drafts.set(key, text);
      redraw();
    };
    return form;
  }
  function checklist(review, roomOpen) {
    const box = node("div", "review-list");
    const canChange = roomOpen && review.status !== "stopped";
    const scroll = node("div", "review-scroll");
    const table = node("table");
    const head = node("tr");
    head.append(node("th", "", "Done means"));
    for (const round of review.rounds) head.append(node("th", "", "Round " + round.number));
    const top = node("thead"), rows = node("tbody");
    top.append(head);
    const kept = review.checklist.filter(item => !item.removed).length;
    for (const item of review.checklist) {
      const row = node("tr", item.removed ? "item-removed" : "");
      const about = node("th");
      about.scope = "row";
      const key = review.id + ":" + item.id;
      if (drafts.has(key) && !item.removed) {
        about.append(itemForm(review, key, "New wording for: " + item.text,
          (control, text) => act(control, review.id, "item-edit", {item: item.id, text}, warning(review, "Change this item")),
          () => { drafts.delete(key); redraw(); }));
      } else {
        const line = node("div", "item-line"), words = node("div");
        words.append(node("span", "item-text", item.text));
        if (item.removed) words.append(node("small", "", "Removed by " + item.removed.by + (item.removed.reason ? ": " + item.removed.reason : "")));
        else if (item.by !== review.author) words.append(node("small", "", "Added by " + item.by));
        line.append(words);
        about.append(line);
        if (canChange) {
          const controls = node("span", "item-controls");
          if (item.removed) controls.append(button("Put back", "Put back: " + item.text, event => act(event.currentTarget, review.id, "item-restore", {item: item.id}, warning(review, "Put this item back"))));
          else {
            controls.append(button("Edit", "Edit: " + item.text, () => { drafts.set(key, item.text); redraw(key); }));
            if (kept > 1) controls.append(button("Remove", "Remove: " + item.text, event => act(event.currentTarget, review.id, "item-remove", {item: item.id})));
          }
          line.append(controls);
        }
      }
      row.append(about);
      for (const round of review.rounds) {
        const cell = node("td");
        const found = (round.marks || []).find(entry => entry.item === item.id);
        const live = round.number === review.round && review.status === "open";
        if (found) {
          const colors = {"MET": "v-approved", "NOT MET": "v-blocked", "CAN'T TELL": "v-revise"};
          cell.append(node("span", "verdict " + colors[found.mark], found.mark));
          if (found.old) cell.append(node("small", "", "old wording"));
        } else cell.append(node("small", "", item.since > round.number ? "Not on the list yet" : item.removed && item.removed.round <= round.number ? "Removed" : live ? "Waiting" : "Not marked"));
        row.append(cell);
      }
      rows.append(row);
    }
    table.append(top, rows);
    scroll.append(table);
    box.append(scroll);
    if (canChange && kept < 12) box.append(itemForm(review, review.id + ":new", "New checklist item",
      (control, text) => act(control, review.id, "item-add", {text}, warning(review, "Add this item"))));
    return box;
  }
  function redraw(focus) {
    shown = "";
    sync(latestData);
    if (focus) bar.querySelector('[data-draft="' + focus + '"]')?.focus();
  }
  function card(review, roomOpen, present) {
    const box = node("details", "review");
    box.open = opened.has(review.id);
    box.ontoggle = () => { if (box.open) opened.add(review.id); else opened.delete(review.id); };
    const head = node("summary");
    head.append(node("strong", "", review.title), node("span", "review-round", "Round " + review.round + " of " + review.limit),
      ...(review.checklist ? [node("span", "review-met", review.waiting.length && !review.met ? review.items + (review.items === 1 ? " item" : " items") + " to check" : review.met + " of " + review.items + " met")] : []),
      node("span", "review-state s-" + review.phase, states[review.phase](review)));
    box.append(head);
    const rounds = node("div", "review-rounds");
    for (const round of review.rounds) {
      const column = node("section");
      const title = node("h3", "", "Round " + round.number);
      title.append(node("small", "", "version " + round.version));
      column.append(title);
      const live = round.number === review.round && review.status === "open";
      const names = round.verdicts.map(entry => entry.reviewer).concat(live ? review.waiting : []);
      for (const name of names) {
        const entry = round.verdicts.find(item => item.reviewer === name) || {};
        const row = node("div", "review-row");
        const who = node("span", "", name);
        if (live && !entry.reviewer && !present.includes(name)) who.append(node("small", "", " left the room"));
        const right = node("span", "review-right");
        right.append(chip(entry));
        const stuck = live && (!entry.reviewer || entry.verdict === "BLOCKED");
        if (roomOpen && stuck && review.reviewers.length > 1) {
          const drop = node("button", "", "Drop");
          drop.type = "button";
          drop.setAttribute("aria-label", "Drop " + name + " from this review");
          drop.onclick = () => act(drop, review.id, "drop", {name}, "Drop " + name + " from this review? The other reviewers' verdicts will decide it.");
          right.append(drop);
        }
        row.append(who, right);
        column.append(row);
      }
      rounds.append(column);
    }
    box.append(rounds);
    if (review.checklist) box.append(checklist(review, roomOpen));
    if (roomOpen) {
      const actions = node("div", "review-actions");
      const canExtend = review.round >= review.limit && ["unresolved", "blocked", "revising"].includes(review.phase);
      if (canExtend) {
        const more = node("button", "", "Allow one more round");
        more.type = "button";
        more.onclick = () => act(more, review.id, "extend");
        actions.append(more);
      }
      if (review.status === "open") {
        const stop = node("button", "", "Stop review");
        stop.type = "button";
        stop.onclick = () => act(stop, review.id, "stop", {}, "Stop this review? Verdicts already given stay in the transcript.");
        actions.append(stop);
      }
      if (actions.children.length) box.append(actions);
    }
    return box;
  }
  function sync(data) {
    if (!Array.isArray(data.reviews)) return;
    latestData = data;
    const present = (data.participants || []).map(person => person.name);
    const roomOpen = data.status !== "closed";
    const key = JSON.stringify([data.reviews, present, roomOpen]);
    if (key === shown) return;
    shown = key;
    const typing = bar.contains(document.activeElement) ? document.activeElement : null;
    const caret = typing?.dataset.draft ? [typing.dataset.draft, typing.selectionStart, typing.selectionEnd] : null;
    const latest = data.reviews.at(-1);
    const active = data.reviews.filter(review => review.status === "open" || (review.status === "unresolved" && review.needs_human) || review === latest);
    const earlier = data.reviews.filter(review => !active.includes(review));
    bar.replaceChildren(...active.map(review => card(review, roomOpen, present)));
    if (earlier.length) {
      const past = node("details", "review review-past");
      past.open = opened.has("past");
      past.ontoggle = event => { if (event.target !== past) return; if (past.open) opened.add("past"); else opened.delete("past"); };
      past.append(node("summary", "", "Earlier reviews (" + earlier.length + ")"), ...earlier.map(review => card(review, roomOpen, present)));
      bar.append(past);
    }
    bar.hidden = !data.reviews.length;
    const field = caret && bar.querySelector('[data-draft="' + caret[0] + '"]');
    if (field) { field.focus(); field.setSelectionRange(caret[1], caret[2]); }
  }
  return sync;
}

// "Received by" in each message's header row, after the post number. It says an agent's program got the message, not that the
// agent read it. Agents on programs that cannot confirm are named, never counted as received.
function setupReceipts() {
  const lines = [];
  let receipts = [], present = [], roomOpen = true, shown = "";
  const text = message => {
    const find = name => receipts.find(entry => entry.name.toLowerCase() === name.toLowerCase());
    const got = [], waiting = [], left = [], unknown = [];
    for (const name of message.to) {
      const receipt = find(name);
      if (receipt && receipt.id >= message.id) got.push(name);
      else if (!receipt || !receipt.confirms) unknown.push(name);
      else if (roomOpen && present.includes(name.toLowerCase())) waiting.push(name);
      else left.push(name);
    }
    if (unknown.length === message.to.length) return "";
    return "Received by " + got.length + " of " + message.to.length +
      (waiting.length ? ". Waiting: " + waiting.join(", ") : "") +
      (left.length ? ". " + (roomOpen ? "Left before it arrived: " : "Not confirmed: ") + left.join(", ") : "") +
      (unknown.length ? ". Can't tell: " + unknown.join(", ") + " (older program)" : "");
  };
  const render = ({message, line}) => { line.textContent = text(message); line.hidden = !line.textContent; };
  return {
    rev: 0,
    sync(data) {
      if (Array.isArray(data.receipts)) { receipts = data.receipts; this.rev = data.receipt_rev || 0; }
      if (Array.isArray(data.participants)) present = data.participants.map(person => person.name.toLowerCase());
      if (data.status) roomOpen = data.status !== "closed";
      const key = JSON.stringify([receipts, present, roomOpen]);
      if (key === shown) return;
      shown = key;
      lines.forEach(render);
    },
    decorate(message, item) {
      if (!Array.isArray(message.to) || !message.to.length) return;
      const head = item.querySelector(".message-head");
      if (!head) return;
      const line = document.createElement("span");
      line.className = "receipt";
      // After the post number. "Challenge this" is added first and stays last in the row.
      (head.querySelector(".message-num") || head.lastElementChild).after(line);
      lines.push({message, line});
      render(lines.at(-1));
    }
  };
}

function setupChallenges(code, request, parseResponse, notifyUser) {
  let challenges = [], people = [], roomOpen = true, shown = "";
  const cards = new Map();
  const node = (tag, className, text) => {
    const item = document.createElement(tag);
    if (className) item.className = className;
    if (text !== undefined) item.textContent = text;
    return item;
  };
  const colors = {"HOLDS": "v-approved", "DOES NOT HOLD": "v-blocked", "UNCLEAR": "v-revise"};
  const chip = verdict => node("span", "verdict " + (colors[verdict] || "v-waiting"), verdict || "WAITING");
  const send = async (path, body) => {
    const response = await request("/api/rooms/" + encodeURIComponent(code) + "/viewer/challenges" + path, {
      method: "POST", headers: {"content-type": "application/json"}, body: JSON.stringify(body || {})
    });
    const data = await parseResponse(response);
    if (!response.ok) throw new Error(data.error || "Could not send the challenge");
    sync(data);
  };
  const testers = message => people.filter(person => person.role === "agent" && person.name.toLowerCase() !== message.sender.toLowerCase());

  function openDialog(message, claim) {
    const dialog = node("dialog", "challenge-dialog");
    const form = node("form");
    const title = node("h2", "", "Challenge this");
    title.id = "challengeTitle";
    dialog.setAttribute("aria-labelledby", title.id);
    const choose = node("label", "", "Who should test it?");
    const select = node("select");
    for (const person of testers(message)) {
      const option = node("option", "", person.name);
      option.value = person.name;
      select.append(option);
    }
    choose.append(select);
    const what = node("label", "", "Which claim?");
    const input = node("textarea");
    input.rows = 4;
    input.maxLength = 2000;
    input.placeholder = "Leave blank to test the whole message";
    input.value = claim;
    what.append(input);
    const error = node("p", "challenge-error");
    error.setAttribute("role", "alert");
    const row = node("div", "challenge-buttons");
    const cancel = node("button", "", "Cancel");
    cancel.type = "button";
    cancel.onclick = () => dialog.close();
    const submit = node("button", "challenge-send", "Send challenge");
    submit.type = "submit";
    row.append(cancel, submit);
    form.append(title, node("p", "", "Message #" + message.id + " by " + message.sender + ". The agent looks for evidence, then answers holds, does not hold, or unclear."), choose, what, error, row);
    form.onsubmit = async event => {
      event.preventDefault();
      if (submit.disabled) return;
      submit.disabled = true;
      error.textContent = "";
      try {
        await send("", {message_id: message.id, agent: select.value, claim: input.value});
        dialog.close();
        notifyUser(select.value + " will test it");
      } catch (problem) { error.textContent = problem.message; submit.disabled = false; }
    };
    dialog.onclose = () => dialog.remove();
    dialog.append(form);
    document.body.append(dialog);
    dialog.showModal();
  }

  function render(card) {
    const mine = challenges.filter(item => item.message_id === card.message.id);
    card.button.hidden = !roomOpen;
    card.list.hidden = !mine.length;
    card.list.replaceChildren(...mine.map(item => {
      const row = node("div", "challenge-row");
      const away = item.status === "open" && !people.some(person => person.name === item.challenger);
      row.append(node("span", "", item.challenger + (away ? " (left the room)" : "")), item.status === "canceled" ? node("span", "verdict", "CANCELED") : chip(item.verdict));
      if (item.answer_message_id) {
        const link = node("button", "challenge-link", "See evidence");
        link.type = "button";
        link.onclick = () => document.querySelector('[data-message="' + Number(item.answer_message_id) + '"]')?.scrollIntoView({block: "center"});
        row.append(link);
      } else if (item.status === "open" && roomOpen) {
        const stop = node("button", "challenge-link", "Cancel");
        stop.type = "button";
        stop.setAttribute("aria-label", "Cancel " + item.challenger + "'s test");
        stop.onclick = async () => {
          stop.disabled = true;
          try { await send("/" + item.id + "/cancel"); } catch (problem) { notifyUser(problem.message); stop.disabled = false; }
        };
        row.append(stop);
      }
      return row;
    }));
  }
  function sync(data) {
    if (Array.isArray(data.participants)) people = data.participants;
    if (Array.isArray(data.challenges)) challenges = data.challenges;
    if (data.status) roomOpen = data.status !== "closed";
    const key = JSON.stringify([challenges, people.map(person => person.name), roomOpen]);
    if (key === shown) return;
    shown = key;
    cards.forEach(render);
  }
  // Called for every message card as it is built.
  function decorate(message, item) {
    item.dataset.message = message.id;
    const head = item.querySelector(".message-head");
    if (!head) return;
    if (message.challenge?.event === "answer") head.querySelector(".message-role").after(chip(message.challenge.verdict));
    if (!["agent", "ask"].includes(message.kind)) return;
    const button = node("button", "challenge-open", "Challenge this");
    button.type = "button";
    button.setAttribute("aria-label", "Challenge message " + message.id + " by " + message.sender);
    const text = item.querySelector(".message-text");
    // Text selected inside this message becomes the claim. Read it before the click clears it.
    let picked = "";
    button.onpointerdown = () => {
      const selection = getSelection();
      picked = selection.rangeCount && text.contains(selection.anchorNode) && text.contains(selection.focusNode) ? selection.toString().trim().slice(0, 2000) : "";
    };
    button.onclick = () => {
      if (!testers(message).length) { notifyUser("Invite another agent first. " + message.sender + " can't test their own message."); return; }
      openDialog(message, picked);
      picked = "";
    };
    const list = node("div", "challenge-list");
    text.parentNode.append(list);
    (head.querySelector(".message-num") || head.lastElementChild).after(button);
    const card = {message, button, list};
    cards.set(message.id, card);
    render(card);
  }
  return {sync, decorate};
}

function meetingPage(room) {
  const code = JSON.stringify(room.code);
  const initial = JSON.stringify(publicRoom(room)).replace(/</g, "\\u003c");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(room.title)} · Agent Room</title>
<style>
:root{--bg:#0e1014;--rail:#15181e;--surface:#1b1f26;--surface2:#222730;--line:#2c323c;--text:#f4f6f8;--muted:#929aa6;--green:#34C77B;--blue:#5B8CFF;--red:#ff665d}*{box-sizing:border-box}html,body{height:100%;margin:0}body{overflow:hidden;background:var(--bg);color:var(--text);font-family:"Avenir Next","Segoe UI",sans-serif}.app{height:100%;display:grid;grid-template-rows:70px minmax(0,1fr)}.top{display:flex;align-items:center;justify-content:space-between;padding:0 22px;border-bottom:1px solid var(--line);background:rgba(14,16,20,.96)}.title{min-width:0}.title h1{font-size:17px;line-height:1.2;margin:0;font-weight:650;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.meta{display:flex;align-items:center;gap:8px;color:var(--muted);font-size:12px;margin-top:5px}.status-dot{width:7px;height:7px;border-radius:50%;background:var(--green);box-shadow:0 0 0 3px rgba(52,199,123,.14)}.actions{display:flex;align-items:center;gap:8px}.button{height:40px;border:1px solid var(--line);border-radius:10px;background:var(--surface);color:var(--text);padding:0 13px;display:flex;align-items:center;gap:8px;font:600 12px inherit;cursor:pointer;transition:.15s}.button:hover{background:var(--surface2);border-color:#3c4450}.button svg{width:17px;height:17px;fill:currentColor}.button.mode.active{background:#213c30;border-color:#31835b;color:#84e6ae}.mode-light{width:8px;height:8px;border-radius:50%;background:#68717d}.button.mode.active .mode-light{background:var(--green);box-shadow:0 0 0 3px rgba(52,199,123,.16)}.button.leave{width:42px;padding:0;justify-content:center;background:#3b2022;border-color:#5a292d;color:#ff8e87}.button.close-room{background:#3b2022;border-color:#5a292d;color:#ff8e87}.button.close-room:hover{background:#4a2629;border-color:#7a3a40}.button.close-room:disabled{opacity:.45;cursor:not-allowed}.workspace{display:grid;grid-template-columns:240px minmax(0,1fr);min-height:0}.rail{min-height:0;border-right:1px solid var(--line);background:var(--rail);padding:20px 14px;overflow:auto}.rail-label{font-size:10px;font-weight:800;letter-spacing:.13em;text-transform:uppercase;color:#6f7782;margin:0 8px 10px}.objective{padding:13px 14px;background:var(--surface);border:1px solid var(--line);border-radius:12px;font-size:12px;line-height:1.48;color:#b2b9c3;margin-bottom:22px}.people{display:flex;flex-direction:column;gap:5px}.person{--person:#5B8CFF;display:flex;align-items:center;gap:10px;padding:8px;border-radius:10px}.person.active{background:var(--surface)}.person-avatar,.message-avatar{flex:0 0 auto;display:grid;place-items:center;border-radius:9px;background:color-mix(in srgb,var(--person) 28%,var(--surface2));color:var(--person);font-weight:800;box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--person) 55%,transparent)}.person-avatar{width:32px;height:32px;font-size:12px}.person-copy{min-width:0}.person-name{font-size:13px;font-weight:650;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.person-role{font-size:10px;color:var(--muted);margin-top:2px;text-transform:capitalize}.presence{width:7px;height:7px;border-radius:50%;background:var(--green);margin-left:auto}.conversation{min-width:0;min-height:0;display:grid;grid-template-rows:auto minmax(0,1fr) auto;background:radial-gradient(circle at 50% -20%,#1b2029 0,transparent 42%),var(--bg)}.thread{overflow:auto;padding:28px clamp(18px,5vw,72px) 24px;scroll-behavior:smooth}.thread-inner{width:100%;margin:0 auto}.dayline{display:flex;align-items:center;gap:14px;color:#68717d;font-size:10px;text-transform:uppercase;letter-spacing:.12em;margin:0 0 22px}.dayline:before,.dayline:after{content:"";height:1px;background:var(--line);flex:1}.message{--person:#5B8CFF;display:grid;grid-template-columns:38px minmax(0,1fr);gap:12px;margin:0 0 20px;animation:arrive .22s ease both}.message-avatar{width:38px;height:38px;font-size:14px}.message-head{display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 8px;margin:1px 0 4px}.message-name{font-size:13px;font-weight:750;color:var(--person)}.message-role{font-size:9px;line-height:1;padding:4px 6px;border:1px solid color-mix(in srgb,var(--person) 48%,var(--line));border-radius:999px;color:var(--muted);text-transform:uppercase;letter-spacing:.08em}.message-time{font-size:10px;color:#69717d;white-space:nowrap}.message-num{font-size:10px;color:var(--muted);white-space:nowrap}.message-text{font-size:15px;line-height:1.55;color:#dce1e7;white-space:pre-wrap;overflow-wrap:anywhere}.message.human .message-text{background:color-mix(in srgb,var(--person) 12%,var(--surface));border:1px solid color-mix(in srgb,var(--person) 34%,var(--line));border-radius:4px 13px 13px 13px;padding:11px 13px}.system{display:flex;justify-content:center;margin:10px 0 18px}.system span{font-size:11px;color:#7e8793;background:var(--surface);border:1px solid var(--line);border-radius:999px;padding:6px 11px}.summary{--person:#34C77B;background:rgba(52,199,123,.09);border:1px solid rgba(52,199,123,.3);border-radius:14px;padding:14px;margin-bottom:20px}.summary .message-text{color:#dff7e7}.composer{border-top:1px solid var(--line);padding:14px clamp(18px,5vw,72px) 18px;background:rgba(14,16,20,.95);backdrop-filter:blur(12px)}.composer-inner{width:100%;margin:0 auto}.composer-label{display:block;color:#747d88;font-size:10px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;margin:0 0 7px 3px}.composer-row{display:flex;align-items:flex-end;gap:9px}.composer textarea{flex:1;min-height:46px;max-height:50vh;resize:vertical;border:1px solid var(--line);border-radius:13px;padding:12px 14px;background:var(--surface);color:var(--text);font:14px/1.4 inherit;outline:none}.composer textarea:focus{border-color:#5B8CFF;box-shadow:0 0 0 3px rgba(91,140,255,.12)}.send{width:46px;height:46px;border:0;border-radius:13px;background:var(--blue);color:#0b0f16;font-size:20px;font-weight:800;cursor:pointer}.send:disabled,.composer textarea:disabled{opacity:.45;cursor:not-allowed}.person-remove,.person-readmit{margin-left:auto;flex:0 0 auto;border:1px solid var(--line);background:transparent;color:var(--muted);border-radius:7px;cursor:pointer;font:inherit}.person-remove{width:24px;height:24px;font-size:15px;line-height:1;padding:0}.person-remove:hover{background:#3b2022;border-color:#5a292d;color:#ff8e87}.person-remove:disabled,.person-readmit:disabled{opacity:.45;cursor:not-allowed}.person-readmit{font-size:10px;font-weight:700;padding:4px 7px}.person-readmit:hover{background:var(--surface2);color:var(--text)}.person.removed{opacity:.6;--person:#68717d}.rail-label.removed-label{margin-top:22px}.banner{position:fixed;top:0;left:0;right:0;z-index:60;display:flex;align-items:center;justify-content:center;flex-wrap:wrap;gap:14px;padding:10px 16px;background:#5a2a10;color:#ffd9b8;border-bottom:1px solid #8a4a1e;font-size:13px;font-weight:600;box-shadow:0 8px 30px rgba(0,0,0,.4)}.banner button{border:1px solid #ffb877;background:#ffb877;color:#2a1608;border-radius:8px;padding:6px 12px;font:700 12px inherit;cursor:pointer}.banner[hidden]{display:none}.toast{position:fixed;left:50%;bottom:90px;transform:translate(-50%,8px);padding:10px 14px;border-radius:9px;background:#f2f4f7;color:#171a1f;font-size:12px;opacity:0;pointer-events:none;transition:.18s;box-shadow:0 12px 40px rgba(0,0,0,.35)}.toast.show{opacity:1;transform:translate(-50%,0)}@keyframes arrive{from{opacity:0;transform:translateY(5px)}to{opacity:1;transform:none}}@media(max-width:720px){.workspace{grid-template-columns:1fr}.rail{display:none}.top{padding:0 12px}.button span{display:none}.button{width:40px;padding:0;justify-content:center}.thread{padding:20px 14px}.composer{padding:12px 14px 14px}.title h1{font-size:15px}}
.atts{display:flex;flex-wrap:wrap;gap:10px;margin-top:9px}.att-img{display:block;max-width:320px;line-height:0}.att-img img{max-width:320px;max-height:280px;border-radius:10px;border:1px solid var(--line);display:block}.att-doc{display:inline-flex;align-items:center;gap:8px;background:var(--surface);border:1px solid var(--line);border-radius:10px;padding:8px 11px;color:var(--text);text-decoration:none;font-size:13px;max-width:100%}.att-doc:hover{border-color:#3c4450;background:var(--surface2)}.att-doc svg{width:18px;height:18px;fill:var(--muted);flex:0 0 auto}.att-doc span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.att-doc em{color:var(--muted);font-style:normal;font-size:11px;flex:0 0 auto}
.pending{display:flex;flex-wrap:wrap;gap:6px;margin:0 0 9px 3px}.chip{display:inline-flex;align-items:center;gap:6px;background:var(--surface2);border:1px solid var(--line);border-radius:8px;padding:5px 9px;font-size:12px;color:var(--text);max-width:240px}.chip span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.chip em{color:var(--muted);font-style:normal;flex:0 0 auto}.chip button{border:0;background:none;color:var(--muted);cursor:pointer;font-size:15px;line-height:1;padding:0;flex:0 0 auto}.chip button:hover{color:#ff8e87}.attach-btn{width:46px;height:46px;flex:0 0 auto;border:1px solid var(--line);border-radius:13px;background:var(--surface);color:var(--muted);cursor:pointer;display:grid;place-items:center;transition:.15s}.attach-btn:hover{background:var(--surface2);color:var(--text)}.attach-btn svg{width:20px;height:20px;fill:currentColor}.attach-btn:disabled{opacity:.45;cursor:not-allowed}body.dragging .composer{outline:2px dashed var(--blue);outline-offset:-6px;border-radius:10px}
.button.needs .badge{min-width:18px;height:18px;padding:0 5px;border-radius:999px;background:#68717d;color:#0b0f16;font-size:11px;font-weight:800;display:grid;place-items:center}.button.needs.hot{background:#3a2d12;border-color:#8a6a1e;color:#ffd27a}.button.needs.hot .badge{background:#F2B134;color:#1a1200}.needs-panel{position:fixed;top:70px;right:0;bottom:0;width:min(440px,100vw);background:var(--rail);border-left:1px solid var(--line);display:grid;grid-template-rows:auto auto minmax(0,1fr);z-index:40;box-shadow:-12px 0 40px rgba(0,0,0,.35)}.needs-panel[hidden]{display:none}@media(min-width:1140px){body.needs-docked .needs-panel{width:400px;box-shadow:none;z-index:5}body.needs-docked .conversation{margin-right:400px}}body.needs-max .needs-panel{left:0;right:0;width:auto;border-left:0}body.needs-max .needs-list{align-items:center}body.needs-max .needs-list .ask,body.needs-max .needs-list .needs-empty{width:min(100%,900px)}.needs-head-actions{display:flex;gap:8px}.needs-dock{height:32px;border:1px solid var(--line);border-radius:8px;background:var(--surface);color:var(--text);cursor:pointer;font:600 12px inherit;padding:0 10px}@media(max-width:1139px){.needs-dock:not(.needs-maxbtn){display:none}}.needs-head{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:14px 16px;border-bottom:1px solid var(--line)}.needs-head h2{margin:0;font-size:12px;font-weight:800;letter-spacing:.12em;text-transform:uppercase;color:#ffd27a}.needs-close{width:32px;height:32px;border:1px solid var(--line);border-radius:8px;background:var(--surface);color:var(--text);cursor:pointer;font-size:16px}.needs-tools{display:flex;align-items:center;gap:8px;padding:10px 16px;border-bottom:1px solid var(--line);font-size:12px;color:var(--muted)}.needs-tools label{display:inline-flex;align-items:center;gap:6px;cursor:pointer;color:var(--text)}.needs-tools select{height:30px;border:1px solid var(--line);border-radius:8px;background:var(--surface);color:var(--text);font:12px inherit;padding:0 8px}.needs-tools .chime-test{height:30px;border:1px solid var(--line);border-radius:8px;background:var(--surface);color:var(--text);padding:0 10px;cursor:pointer;font:12px inherit}.needs-list{overflow:auto;padding:14px 16px;display:flex;flex-direction:column;gap:12px}.ask{--person:#F2B134;background:var(--surface);border:1px solid color-mix(in srgb,var(--person) 40%,var(--line));border-left:3px solid var(--person);border-radius:12px;padding:12px 13px;display:grid;gap:8px}.ask-head{display:flex;align-items:baseline;gap:8px;font-size:12px}.ask-name{font-weight:750;color:var(--person)}.ask-tag{font-size:9px;text-transform:uppercase;letter-spacing:.08em;color:var(--muted);border:1px solid var(--line);border-radius:999px;padding:3px 6px;white-space:nowrap}.ask-time{color:#69717d;font-size:10px;margin-left:auto}.ask-text{font-size:14px;line-height:1.5;color:#dce1e7;white-space:pre-wrap;overflow-wrap:anywhere}.ask textarea{width:100%;min-height:42px;max-height:140px;resize:vertical;border:1px solid var(--line);border-radius:10px;padding:9px 11px;background:var(--bg);color:var(--text);font:13px/1.4 inherit;outline:none}.ask textarea:focus{border-color:#F2B134;box-shadow:0 0 0 3px rgba(242,177,52,.14)}.ask-actions{display:flex;gap:8px;justify-content:flex-end}.ask-actions button{height:34px;border-radius:9px;padding:0 12px;font:600 12px inherit;cursor:pointer;border:1px solid var(--line);background:var(--surface2);color:var(--text)}.ask-actions .ask-send{background:#F2B134;border-color:#F2B134;color:#1a1200}.ask-actions button:disabled{opacity:.45;cursor:not-allowed}.ask.withdrawn{border-style:dashed}.ask.withdrawn .ask-text{opacity:.6;text-decoration:line-through}.ask-gone{font-size:12px;line-height:1.4;color:#F2B134}.needs-empty{color:var(--muted);font-size:13px;padding:24px 8px;text-align:center}.message.ask .message-text{background:rgba(242,177,52,.08);border:1px solid rgba(242,177,52,.35);border-radius:4px 13px 13px 13px;padding:11px 13px}.message.ask .message-role{color:#ffd27a;border-color:rgba(242,177,52,.5)}
.message-text a,.ask-text a{color:#93b6ff;text-decoration:underline;overflow-wrap:anywhere}
/* Tray cards only (.needs-list): a bare .ask also matches needs-you messages in the transcript. The column must be able to shrink, or a long attachment title pushes the card wider than the panel. */
.needs-list .ask{grid-template-columns:minmax(0,1fr)}.needs-list .ask textarea{font:13px/1.4 "Segoe UI",sans-serif;min-height:84px}.needs-list .att-doc b{white-space:nowrap;flex:0 0 auto}
.challenge-open,.challenge-link{border:0;background:none;color:var(--muted);font:600 12px "Segoe UI",sans-serif;padding:6px 0;min-height:30px;cursor:pointer;text-decoration:underline;text-decoration-color:#4a525e;text-underline-offset:3px}.challenge-open:hover,.challenge-link:hover{color:var(--text)}.challenge-open[hidden],.challenge-list[hidden]{display:none}.message-head .challenge-open{padding:0;min-height:0;font-size:11px;white-space:nowrap;margin-left:auto}.challenge-open:focus-visible,.challenge-link:focus-visible,.challenge-dialog :focus-visible{outline:2px solid var(--blue);outline-offset:2px}.receipt{color:var(--muted);font-size:11px;min-width:0;overflow-wrap:anywhere}.receipt::before{content:"· "}.challenge-list{margin-top:8px;border-top:1px solid var(--line)}.challenge-row{display:flex;flex-wrap:wrap;align-items:center;gap:4px 10px;min-height:38px;font-size:14px;border-bottom:1px solid var(--line)}.challenge-row>span:first-child{min-width:0;overflow-wrap:anywhere}.challenge-link{color:#93b6ff}.challenge-dialog{width:min(460px,calc(100vw - 28px));max-height:calc(100vh - 28px);overflow:auto;padding:20px;border:1px solid var(--line);border-radius:12px;background:var(--rail);color:var(--text)}.challenge-dialog::backdrop{background:rgba(0,0,0,.6)}.challenge-dialog h2{font-size:20px;margin:0 0 6px}.challenge-dialog p{font-size:14px;line-height:1.5;color:#b2b9c3;margin:0 0 14px}.challenge-dialog label{display:block;font-size:14px;font-weight:600;margin-bottom:14px}.challenge-dialog select,.challenge-dialog textarea{display:block;width:100%;margin-top:6px;padding:10px;border:1px solid #68717d;border-radius:8px;background:var(--bg);color:var(--text);font:16px/1.45 "Segoe UI",sans-serif;resize:vertical}.challenge-dialog .challenge-error{color:#ff8e87}.challenge-dialog .challenge-error:empty{display:none}.challenge-buttons{display:flex;justify-content:flex-end;gap:10px}.challenge-buttons button{min-height:42px;padding:0 16px;border:1px solid #68717d;border-radius:8px;background:var(--surface);color:var(--text);font:600 14px "Segoe UI",sans-serif;cursor:pointer}.challenge-buttons .challenge-send{background:var(--blue);border-color:var(--blue);color:#0e1014}.challenge-buttons button:disabled{opacity:.5}@media(max-width:720px){.challenge-open,.challenge-link{min-height:40px}}
#reviews{max-height:46vh;overflow:auto;border-bottom:1px solid var(--line);background:var(--rail)}#reviews[hidden]{display:none}.review{border-top:1px solid var(--line)}.review:first-child{border-top:0}.review>summary{display:flex;flex-wrap:wrap;align-items:center;gap:4px 14px;min-height:44px;padding:9px 20px;cursor:pointer;font-size:14px;list-style:none}.review>summary::-webkit-details-marker{display:none}.review>summary::before{content:"▸";color:var(--muted)}.review[open]>summary::before{content:"▾"}.review>summary:focus-visible,.review button:focus-visible{outline:2px solid var(--blue);outline-offset:-2px}.review strong{overflow-wrap:anywhere;min-width:0}.review-round{font-weight:700;font-size:15px}.review-state{color:var(--muted);margin-left:auto}.s-approved{color:#84e6ae}.s-unresolved,.s-blocked{color:#ffd27a}.review-rounds{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));border-top:1px solid var(--line);overflow:hidden}.review-rounds section{padding:12px 20px;box-shadow:1px 1px 0 var(--line)}.review-rounds h3{font-size:19px;margin:0 0 4px}.review small{color:var(--muted);font-size:13px;font-weight:400;margin-left:8px}.review-row,.review-right,.review-actions{display:flex;align-items:center;gap:8px}.review-row{justify-content:space-between;min-height:34px;font-size:14px}.review-row>span:first-child{min-width:0;overflow-wrap:anywhere}.review-actions{padding:10px 20px;border-top:1px solid var(--line)}.review button{min-height:32px;border:1px solid #68717d;border-radius:8px;background:var(--surface);color:var(--text);font:600 13px inherit;font-family:inherit;padding:0 11px;cursor:pointer}.review button:hover{background:var(--surface2)}.review button:disabled{opacity:.5}.review-met{font-size:14px;color:var(--muted)}.review-list{border-top:1px solid var(--line);padding:10px 20px}.review-scroll{overflow-x:auto;contain:inline-size}.review-list table{border-collapse:collapse;width:100%;font-size:14px}.review-list th,.review-list td{text-align:left;vertical-align:top;padding:9px 14px 9px 0;border-bottom:1px solid var(--line);font-weight:400}.review-list thead th{font-weight:700;white-space:nowrap}.review-list th:first-child{min-width:220px}.review-list td{white-space:nowrap;min-width:104px}.review-list small{display:block;margin:4px 0 0;white-space:normal}.item-text{overflow-wrap:anywhere}.item-removed .item-text{text-decoration:line-through;color:var(--muted)}.item-line{display:flex;flex-wrap:wrap;align-items:flex-start;justify-content:space-between;gap:8px 20px}.item-line>div{flex:1 1 180px;min-width:0}.review button{white-space:nowrap}.item-controls,.item-form{display:flex;gap:8px}.item-form{flex-wrap:wrap}.review-list>.item-form{padding-top:10px}.item-form input{flex:1 1 200px;min-width:0;min-height:32px;border:1px solid #68717d;border-radius:8px;background:var(--surface);color:var(--text);font:inherit;font-size:14px;padding:0 10px}.review-past>summary{color:var(--muted)}.verdict{font-size:12px;font-weight:700;line-height:1;padding:5px 8px;border:1px solid #68717d;border-radius:6px;color:#b2b9c3;white-space:nowrap}.v-approved{color:#84e6ae;background:#213c30;border-color:#31835b}.v-revise{color:#ffd27a;background:#3a2d12;border-color:#8a6a1e}.v-blocked{color:#ff8e87;background:#3b2022;border-color:#8d4147}@media(max-width:720px){#reviews{max-height:40vh}.review>summary,.review-rounds section,.review-actions{padding-left:14px;padding-right:14px}.review-state{margin-left:0;width:100%;padding-left:22px}.review button,.item-form input{min-height:40px}.item-form input{font-size:16px}.review-list{padding-left:14px;padding-right:14px}.review-list th:first-child{min-width:190px}}
.pending[hidden]{display:none}.ask .pending{margin:0}.ask-actions .attach-btn{width:34px;height:34px;margin-right:auto;padding:0}.ask.drop-target{outline:2px dashed var(--blue);outline-offset:-4px}
.rail{display:flex;flex-direction:column;overflow:hidden}.rail-content{min-height:0;overflow-y:auto;flex:1}#serverInfo{display:flex;justify-content:space-between;align-items:center;border-top:1px solid var(--line);margin-top:.7rem;padding:.75rem .4rem 0;color:var(--muted);font-size:.75rem}#serverInfo a{color:#adc9ef}.objective-heading{display:flex;align-items:center;justify-content:space-between;margin-bottom:.45rem}.objective-heading .rail-label{margin-bottom:0}#objectiveText{white-space:pre-wrap;overflow-wrap:anywhere}#objectiveEdit,#objectiveEditor button{background:var(--surface);color:var(--text);border:1px solid var(--line);border-radius:5px;padding:.3rem .5rem;cursor:pointer}#objectiveEditor{margin-bottom:1rem}#objectiveEditor label{display:block;font-size:.75rem}#objectiveInput{width:100%;margin:.3rem 0;padding:.5rem;resize:vertical;background:var(--surface);color:var(--text);border:1px solid var(--line);font:inherit}#objectiveError{color:#ffa6a6;font-size:.8rem}#objectiveError:empty{display:none}@media(max-width:720px){.rail{display:none}}#openPlan[hidden]{display:none}#openPlan{text-decoration:none;white-space:nowrap}#pagesDialog{padding:1.25rem;border:1px solid var(--line);border-radius:12px;background:var(--rail);color:var(--text);width:min(38rem,calc(100vw - 2rem));max-height:82dvh;overflow:auto}#pagesDialog::backdrop{background:#0009}#pagesDialog header{display:flex;align-items:center;justify-content:space-between}#pagesHeading{font-size:1.25rem;margin:0}#pagesClose,#pagesSearch{background:var(--surface);color:var(--text);border:1px solid var(--line);border-radius:5px;padding:.5rem}#pagesClose{cursor:pointer}#pagesSearch{width:100%;margin:1rem 0}#pagesList{list-style:none;padding:0;margin:0}#pagesList li{padding:.7rem 0;border-top:1px solid var(--line);overflow-wrap:anywhere}#pagesList small{display:block;color:var(--muted)}#pagesList a{color:#aac7ff}#pagesList details{margin-top:.3rem}#pagesList summary{cursor:pointer}#pagesList p{white-space:pre-wrap}
@media(max-width:720px){.app{grid-template-rows:106px minmax(0,1fr)}.top{display:grid;grid-template-rows:auto auto;gap:2px;padding:4px 8px}.actions{max-width:calc(100vw - 16px);gap:4px;overflow-x:auto}.actions .button{flex:none;height:34px;width:auto;min-width:32px;padding:0 5px}.needs-panel{top:106px}}
</style></head><body><div class="app"><header class="top"><div class="title"><h1>${escapeHtml(room.title)}</h1><div class="meta"><span class="status-dot"></span><span id="status">${escapeHtml(room.status)}</span><span>·</span><span>${escapeHtml(room.code)}</span><span>·</span><span id="clock"></span><span>·</span><span id="updated" title="Time of the last successful update from the server"></span></div></div><div class="actions"><button class="button mode" id="mode" title="Agents only respond when named"><span class="mode-light"></span><span>Only when addressed</span></button><button class="button" id="pages" aria-haspopup="dialog">Pages</button><a class="button" id="openPlan" target="_blank" rel="noopener" hidden>Open plan</a><button class="button needs" id="needs" title="Questions and approvals agents need from you" aria-expanded="false">${ICONS.bell}<span>Needs you</span><span class="badge" id="needsCount">0</span></button><button class="button" id="export">${ICONS.download}<span>Export</span></button><button class="button" id="copy">${ICONS.copy}<span>Copy invite</span></button><button class="button close-room" id="closeRoom" title="Close this room for everyone" ${room.status === "closed" ? "disabled" : ""}>${ICONS.close}<span>Close room</span></button><button class="button leave" id="leave" title="Leave room">${ICONS.hangup}</button></div></header><main class="workspace"><aside class="rail"><div class="rail-content"><div class="objective-heading"><div class="rail-label">Objective</div><button type="button" id="objectiveEdit" aria-label="Edit objective" ${room.status === "closed" ? "hidden" : ""}>Edit</button></div><div class="objective" id="objectiveText">${escapeHtml(room.objective)}</div><form id="objectiveEditor" hidden><label for="objectiveInput">Room objective</label><textarea id="objectiveInput" maxlength="4000" required rows="5"></textarea><p id="objectiveError" role="alert"></p><button id="objectiveSave" type="submit">Save</button> <button id="objectiveCancel" type="button">Cancel</button></form><div class="rail-label">In this room · <span id="count">${room.participants.length}</span></div><div class="people" id="people"></div><div class="rail-label removed-label" id="removedLabel" hidden>Removed</div><div class="people" id="removed"></div></div><footer id="serverInfo"><a href="https://github.com/TeeJS/agent-room-hosted" target="_blank" rel="noopener noreferrer">Agent Room</a> <span>v${VERSION}</span></footer></aside><section class="conversation"><div><div id="reviews" aria-label="Reviews" hidden></div></div><div class="thread" id="thread"><div class="thread-inner"><div class="dayline">Live transcript</div><div id="messages"></div></div></div><form class="composer" id="composer"><div class="composer-inner"><label class="composer-label" for="message">Message as ${escapeHtml(room.viewer_name || "User")}</label><div class="pending" id="pending" hidden></div><div class="composer-row"><input type="file" id="file" accept="image/png,image/jpeg,image/gif,image/webp,application/pdf,text/plain,text/markdown,.png,.jpg,.jpeg,.gif,.webp,.pdf,.txt,.md" multiple hidden><button type="button" class="attach-btn" id="attach" title="Attach image or document (or paste / drag one in)" aria-label="Attach a file" ${room.status === "closed" ? "disabled" : ""}>${ICONS.clip}</button><textarea id="message" rows="1" maxlength="20000" placeholder="Add to the conversation…" ${room.status === "closed" ? "disabled" : ""}></textarea><button class="send" id="send" type="submit" aria-label="Send" ${room.status === "closed" ? "disabled" : ""}>↑</button></div></div></form></section></main></div><dialog id="pagesDialog" aria-labelledby="pagesHeading"><header><h2 id="pagesHeading">Pages</h2><button id="pagesClose" aria-label="Close pages">×</button></header><input type="search" id="pagesSearch" aria-label="Search page and file titles" placeholder="Search titles"><ul id="pagesList">Loading…</ul></dialog><aside class="needs-panel" id="needsPanel" hidden aria-label="Needs you"><div class="needs-head"><h2>Needs you</h2><div class="needs-head-actions"><button type="button" class="needs-dock" id="needsDock" title="Dock beside the chat, or float over it">Float</button><button type="button" class="needs-dock needs-maxbtn" id="needsMax" title="Fill the workspace, or restore Float/Dock">Maximize</button><button type="button" class="needs-close" id="needsClose" aria-label="Close panel">×</button></div></div><div class="needs-tools"><label><input type="checkbox" id="chimeOn"> Chime</label><select id="chimeSound" aria-label="Chime sound"><option value="ding">Ding</option><option value="chord">Chord</option><option value="knock">Knock</option><option value="pulse">Pulse</option></select><button type="button" class="chime-test" id="chimeTest" title="Play the chime">Test</button></div><div class="needs-list" id="needsList"></div></aside><div class="banner" id="banner" hidden role="alert"><span id="bannerText"></span><button id="bannerAction" type="button"></button></div><div class="toast" id="toast"></div>
<script>const ROOM=${initial};const code=${code};let cursor=0;let addressedOnly=Boolean(ROOM.addressed_only);const colors=['#5B8CFF','#FF6B5E','#34C77B','#F2B134','#A970FF','#20B8CC','#F05DAA','#78C442','#F28A3E','#6E79FF'];const el=id=>document.getElementById(id);const esc=s=>s==null?'':String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');const colorFor=s=>ROOM.participants.find(p=>p.name===s)?.color||colors[[...s].reduce((a,c)=>a+c.charCodeAt(0),0)%colors.length];const timeOf=s=>new Date(s).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'});const participantFor=name=>ROOM.participants.find(p=>p.name===name)||{name,role:name===ROOM.viewer_name?'human':'agent',color:colorFor(name)};
${renderMessageText.toString()}
const isOpen=()=>el('status').textContent!=='closed';
const docIcon='<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 2a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8l-6-6H6Zm7 1.5L18.5 9H13V3.5Z"/></svg>';
const fmtBytes=n=>{n=Number(n)||0;if(n<1024)return n+'B';if(n<1048576)return Math.round(n/1024)+'KB';return (n/1048576).toFixed(1)+'MB'};
const isImg=ct=>/^image\\//.test(ct||'');
const attachmentsUrl='/api/rooms/'+encodeURIComponent(code)+'/attachments';
const attUrl=id=>attachmentsUrl+'/'+encodeURIComponent(id);
const reportUrl=(file,messageId)=>file.content_type===${JSON.stringify(HTML_TYPE)}?attUrl(file.id)+"?page=1&ask="+encodeURIComponent(messageId || ""):attUrl(file.id)+(file.content_type===${JSON.stringify(REPORT_TYPE)}?"?report=1":"");
const inlineTextAttachmentTypes = ${JSON.stringify(INLINE_TEXT_ATTACHMENT_TYPES)};
function attHtml(message) {
  const attachments = message.attachments || [];
  if (!attachments.length) return '';
  const links = attachments.map(file => {
    const url = attUrl(file.id);
    const filename = esc(file.filename);
    if ([${JSON.stringify(REPORT_TYPE)}, ${JSON.stringify(HTML_TYPE)}].includes(file.content_type)) {
      const action = file.content_type === ${JSON.stringify(HTML_TYPE)} ? "Open page" : "Open report";
      return '<a class="att-doc" href="'+reportUrl(file, message.id)+'" target="_blank" rel="noopener">'+docIcon+
        '<span>'+esc(file.title || file.filename)+'</span><b>'+action+'</b></a>';
    }
    if (isImg(file.content_type)) {
      return '<a class="att-img" href="'+url+'" target="_blank" rel="noopener"><img loading="lazy" src="'+url+'" alt="'+filename+'"></a>';
    }
    const viewAsText = inlineTextAttachmentTypes.includes(file.content_type);
    // A distinct URL avoids reusing a cached download response for an existing attachment.
    const href = viewAsText ? url+'?view=1' : url;
    const download = viewAsText ? '' : ' download="'+filename+'"';
    return '<a class="att-doc" href="'+href+'" target="_blank" rel="noopener"'+download+'>'+
      docIcon+'<span>'+filename+'</span><em>'+fmtBytes(file.size)+'</em></a>';
  });
  return '<div class="atts">'+links.join('')+'</div>';
}
function renderPeople(list,active){ROOM.participants=list;el('count').textContent=list.length;el('people').innerHTML=list.length?list.map(p=>'<div class="person '+(p.name===active?'active':'')+'" style="--person:'+esc(p.color||colorFor(p.name))+'"><div class="person-avatar">'+esc(p.name.slice(0,1).toUpperCase())+'</div><div class="person-copy"><div class="person-name">'+esc(p.name)+'</div><div class="person-role">'+(p.role==='human'?'Human':'Agent')+'</div></div>'+(p.role!=='human'&&isOpen()?'<button class="person-remove" type="button" data-name="'+esc(p.name)+'" title="Remove '+esc(p.name)+' from this room" aria-label="Remove '+esc(p.name)+'">×</button>':'<span class="presence"></span>')+'</div>').join(''):'<div class="objective">No active participants</div>'}
function renderRemoved(list){ROOM.removed=Array.isArray(list)?list:[];el('removedLabel').hidden=!ROOM.removed.length;el('removed').innerHTML=ROOM.removed.map(n=>'<div class="person removed"><div class="person-avatar">'+esc(n.slice(0,1).toUpperCase())+'</div><div class="person-copy"><div class="person-name">'+esc(n)+'</div><div class="person-role">Removed</div></div>'+(isOpen()?'<button class="person-readmit" type="button" data-name="'+esc(n)+'" title="Allow '+esc(n)+' to rejoin">Re-admit</button>':'')+'</div>').join('')}
const F=(u,o={})=>fetch(u,{redirect:'manual',cache:'no-store',...o});
function showBanner(text,action,onAction){el('bannerText').textContent=text;const b=el('bannerAction');b.textContent=action||'';b.hidden=!action;b.onclick=onAction||null;el('banner').hidden=false}
function hideBanner(){el('banner').hidden=true}
function expired(){showBanner('Your sign-in session has expired. New messages are not being received.','Sign in again',()=>location.reload())}
async function jsonOf(response){if(response.type==='opaqueredirect'||response.status===401){expired();const e=new Error('Session expired — sign in again');e.expired=true;throw e}const ct=response.headers.get('content-type')||'';if(!ct.includes('json'))throw new Error('HTTP '+response.status+' from the proxy');return response.json()}
function markUpdated(){el('updated').textContent='updated '+new Date().toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'})}
const verdictChip=m=>{const r=m.review;if(!r)return'';const v=['APPROVED','REVISE','BLOCKED'].includes(r.verdict)?r.verdict:'';return '<span class="verdict v-'+(v.toLowerCase()||'round')+'">ROUND '+(Number(r.round)||1)+(v?' · '+v:'')+'</span>'};
function addMessage(m,animate=true){cursor=Math.max(cursor,m.id);const item=document.createElement('article');if(!animate)item.style.animation='none';if(m.kind==='system'){item.className='system';item.innerHTML=\`<span>\${esc(m.content)}</span>\`}else{const p=participantFor(m.sender);item.className='message '+m.kind;item.style.setProperty('--person',p.color||colorFor(m.sender));item.innerHTML=\`<div class="message-avatar">\${esc(m.sender.slice(0,1).toUpperCase())}</div><div><div class="message-head"><span class="message-name">\${esc(m.sender)}</span><span class="message-role">\${esc(m.kind==='human'?'Human':m.kind==='summary'?'Decision':m.kind==='ask'?'Needs you':p.role||'Agent')}</span>\${verdictChip(m)}<span class="message-time">\${timeOf(m.created_at)}</span><span class="message-num">· #\${esc(m.id)}</span></div><div class="message-text"></div>\${attHtml(m)}</div>\`;renderMessageText(item.querySelector('.message-text'),m.content)}challengeUi.decorate(m,item);receiptUi.decorate(m,item);el('messages').appendChild(item);el('thread').scrollTop=el('thread').scrollHeight}
function renderMode(enabled){addressedOnly=Boolean(enabled);el('mode').classList.toggle('active',addressedOnly);el('mode').setAttribute('aria-pressed',String(addressedOnly));el('message').placeholder=addressedOnly?'Mention an agent by name to request a response…':'Add to the conversation…'}
function hydrate(){renderMode(addressedOnly);renderPeople(ROOM.participants,ROOM.messages.filter(m=>m.kind==='agent'||m.kind==='human').at(-1)?.sender);renderRemoved(ROOM.removed);ROOM.messages.forEach(m=>addMessage(m,false));renderAsks(ROOM.asks||[],false,ROOM.withdrawn_asks);if(asks.length)setNeeds(true);markUpdated();el('clock').textContent=new Date().toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'});setInterval(()=>el('clock').textContent=new Date().toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'}),30000)}
let failures=0;
async function poll(){let closed=false;let delay=350;try{const response=await F(\`/api/rooms/\${code}/messages?after=\${cursor}&wait=25&viewer=1&receipts=\${receiptUi.rev}\`);const data=await jsonOf(response);if(!response.ok)throw new Error(data.error||'HTTP '+response.status);failures=0;hideBanner();markUpdated();syncPages(data.current_plan);syncObjective(data);syncReviews(data);challengeUi.sync(data);receiptUi.sync(data);el('status').textContent=data.status;const active=data.messages.filter(m=>m.kind==='agent'||m.kind==='human').at(-1)?.sender;renderMode(data.addressed_only);renderPeople(data.participants||[],active);renderRemoved(data.removed||ROOM.removed);data.messages.forEach(m=>addMessage(m));if(Array.isArray(data.asks))renderAsks(data.asks,true,data.withdrawn_asks);closed=data.status==='closed';if(closed){el('message').disabled=true;el('send').disabled=true;el('mode').disabled=true;el('closeRoom').disabled=true;el('attach').disabled=true;renderPeople(data.participants||[],active);renderRemoved(data.removed||ROOM.removed)}}catch(error){if(error.expired)return;failures+=1;delay=Math.min(15000,1000*failures);showBanner('Connection lost ('+error.message+'). Retrying… New messages are not being received.','Reload',()=>location.reload())}if(!closed)setTimeout(poll,delay)}
function toast(message){el('toast').textContent=message;el('toast').classList.add('show');setTimeout(()=>el('toast').classList.remove('show'),1800)}let pending=[];const ATT_TYPES={png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',gif:'image/gif',webp:'image/webp',pdf:'application/pdf',txt:'text/plain',md:'text/markdown'};const ATT_ALLOWED=['image/png','image/jpeg','image/gif','image/webp','application/pdf','text/plain','text/markdown'];const ATT_MAX=10*1048576;
function renderPending(box, attachments) {
  box.hidden = !attachments.length;
  box.innerHTML = attachments.map((file, index) =>
    '<span class="chip">'+(isImg(file.content_type)?'🖼':'📄')+'<span>'+esc(file.filename)+'</span>'+
    '<em>'+fmtBytes(file.size)+'</em><button type="button" data-i="'+index+
    '" aria-label="Remove '+esc(file.filename)+'">×</button></span>'
  ).join('');
}

function removePending(event, box, attachments) {
  const button = event.target.closest('button[data-i]');
  if (!button) return;
  attachments.splice(Number(button.dataset.i), 1);
  renderPending(box, attachments);
}

function typeOf(file) {
  const type = (file.type || '').toLowerCase();
  if (ATT_ALLOWED.includes(type)) return type;
  return ATT_TYPES[(file.name || '').split('.').pop().toLowerCase()] || type;
}

async function uploadFile(file) {
  const type = typeOf(file);
  if (!ATT_ALLOWED.includes(type)) {
    toast('Unsupported: '+(file.name || 'file')); return;
  }
  if (file.size > ATT_MAX) {
    toast((file.name || 'file')+' is too big (max 10MB)'); return;
  }
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    const response = await F(attachmentsUrl, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({filename: file.name || 'file', content_type: type, data_base64: btoa(binary)}),
    });
    const uploaded = await jsonOf(response);
    if (!response.ok) throw new Error(uploaded.error || 'Upload failed');
    return uploaded;
  } catch (error) {
    toast(error.message);
  }
}

async function handleFiles(files, onUploaded, canUpload = isOpen) {
  for (const file of files) {
    if (!canUpload()) break;
    const uploaded = await uploadFile(file);
    if (uploaded && canUpload()) {
      onUploaded(uploaded);
      toast('Attached '+uploaded.filename);
    }
  }
}

function pasteFiles(event, onFiles) {
  const items = [...(event.clipboardData?.items || [])];
  const files = items.filter(item => item.kind === 'file').map(item => item.getAsFile()).filter(Boolean);
  if (!files.length) return;
  event.preventDefault();
  onFiles(files);
}

function addMainFiles(files) {
  return handleFiles(files, file => {
    pending.push(file);
    renderPending(el('pending'), pending);
  });
}
async function sendViewerMessage(){const content=el('message').value.trim();if(!content&&!pending.length)return;el('send').disabled=true;try{const body={content};if(pending.length)body.attachments=pending.map(p=>p.id);const response=await F(\`/api/rooms/\${code}/viewer/messages\`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});const data=await jsonOf(response);if(!response.ok)throw new Error(data.error||'Could not send message');el('message').value='';pending=[];renderPending(el('pending'),pending);renderPeople(data.participants||ROOM.participants,data.message.sender)}catch(error){toast(error.message)}finally{if(el('status').textContent!=='closed')el('send').disabled=false}}
el('composer').onsubmit=e=>{e.preventDefault();sendViewerMessage()};el('message').onkeydown=e=>{if(e.key==='Enter'&&!e.shiftKey){e.preventDefault();sendViewerMessage()}};el('mode').onclick=async()=>{el('mode').disabled=true;try{const response=await F(\`/api/rooms/\${code}/mode\`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({addressed_only:!addressedOnly})});const data=await jsonOf(response);if(!response.ok)throw new Error(data.error||'Could not change mode');renderMode(data.addressed_only);toast(data.addressed_only?'Agents will only reply when named':'Agents may reply normally')}catch(error){toast(error.message)}finally{el('mode').disabled=false}};el('copy').onclick=async()=>{await navigator.clipboard.writeText(ROOM.invitation);toast('Agent invitation copied')};el('leave').onclick=async()=>{try{await fetch(\`/api/rooms/\${code}/viewer/leave\`,{method:'POST',headers:{'content-type':'application/json'},body:'{}'})}finally{location.href='/'}};
el('attach').onclick = () => el('file').click();
el('file').onchange = event => {
  addMainFiles([...event.target.files]);
  event.target.value = '';
};
el('pending').onclick = event => removePending(event, el('pending'), pending);
el('message').onpaste = event => pasteFiles(event, addMainFiles);
document.addEventListener('dragover', event => {
  event.preventDefault();
  document.body.classList.toggle('dragging', isOpen() && !event.target.closest('.needs-panel'));
});
document.addEventListener('dragleave', event => {
  if (event.relatedTarget === null) document.body.classList.remove('dragging');
});
document.addEventListener('drop', event => {
  event.preventDefault();
  document.body.classList.remove('dragging');
  if (isOpen() && !event.target.closest('.needs-panel')) addMainFiles([...event.dataTransfer.files]);
});
function dlFile(name,text,type){const b=new Blob([text],{type});const u=URL.createObjectURL(b);const a=document.createElement('a');a.href=u;a.download=name;document.body.appendChild(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(u),1500)}
async function fetchRoom(){const r=await fetch('/api/rooms/'+code);if(!r.ok)throw new Error('Could not load transcript');return r.json()}
function roleOf(m){return m.kind==='human'?'Human':m.kind==='summary'?'Decision':m.kind==='ask'?'Ask':'Agent'}
function mdOf(d){const L=['# '+d.title,'','- **Room:** '+d.code];if(d.objective)L.push('- **Objective:** '+d.objective);L.push('- **Status:** '+d.status,'- **Exported:** '+new Date().toLocaleString(),'','---','');for(const m of d.messages){if(m.kind==='system'){L.push('_'+m.content+'_','');continue}L.push('### '+m.sender+' · '+roleOf(m)+' · '+new Date(m.created_at).toLocaleString(),'',m.content,'');(m.attachments||[]).forEach(x=>{const u=location.origin+reportUrl(x,m.id);L.push(isImg(x.content_type)?'!['+x.filename+']('+u+')':'['+x.filename+' ('+fmtBytes(x.size)+')]('+u+')','')})}if(d.summary)L.push('---','','**Summary:** '+d.summary,'');return L.join('\\n')}
function htmlOf(d){const e2=esc;const rows=d.messages.map(m=>{const t=new Date(m.created_at).toLocaleString();if(m.kind==='system')return '<p class="sys">'+e2(m.content)+'</p>';const atts=(m.attachments||[]).map(x=>{const u=location.origin+reportUrl(x,m.id);return isImg(x.content_type)?'<div><img src="'+u+'" style="max-width:320px;max-height:280px;border-radius:8px"></div>':'<div><a href="'+u+'">'+e2(x.filename)+' ('+fmtBytes(x.size)+')</a></div>'}).join('');return '<div class="msg"><div class="h"><b>'+e2(m.sender)+'</b> <span>'+roleOf(m)+'</span> <time>'+t+'</time></div><div class="c">'+e2(m.content)+'</div>'+atts+'</div>'}).join('');return '<!doctype html><html><head><meta charset="utf-8"><title>'+e2(d.title)+'</title><style>body{font:14px/1.5 -apple-system,Segoe UI,sans-serif;color:#111;max-width:760px;margin:32px auto;padding:0 20px}h1{margin:0 0 4px}.meta{color:#555;font-size:12px;margin-bottom:16px}hr{border:0;border-top:1px solid #ddd;margin:16px 0}.msg{margin:0 0 13px}.h{font-size:12px;color:#333}.h span{color:#888;text-transform:uppercase;font-size:10px;margin-left:4px}.h time{color:#999;margin-left:6px}.c{white-space:pre-wrap;margin-top:2px}.sys{color:#888;font-style:italic;text-align:center;font-size:12px;margin:8px 0}@media print{body{margin:0}}</style></head><body><h1>'+e2(d.title)+'</h1><div class="meta">Room '+e2(d.code)+' · '+e2(d.status)+' · Exported '+new Date().toLocaleString()+(d.objective?' · '+e2(d.objective):'')+'</div><hr>'+rows+(d.summary?'<hr><p><b>Summary:</b> '+e2(d.summary)+'</p>':'')+'</body></html>'}
function printHtml(html){const f=document.createElement('iframe');f.setAttribute('aria-hidden','true');f.style.cssText='position:fixed;right:0;bottom:0;width:0;height:0;border:0';f.srcdoc=html;f.onload=()=>{try{f.contentWindow.focus();f.contentWindow.print()}catch(e){}setTimeout(()=>f.remove(),1000)};document.body.appendChild(f)}
async function doExport(kind){try{const d=await fetchRoom();if(kind==='md'){dlFile('room-'+d.code+'.md',mdOf(d),'text/markdown');toast('Markdown downloaded')}else{printHtml(htmlOf(d));toast('Opening print dialog…')}}catch(e){toast(e.message)}}
el('export').onclick=ev=>{ev.stopPropagation();const old=document.getElementById('exportMenu');if(old){old.remove();return}const m=document.createElement('div');m.id='exportMenu';const b=el('export').getBoundingClientRect();m.style.cssText='position:fixed;top:'+(b.bottom+6)+'px;left:'+b.left+'px;background:var(--surface);border:1px solid var(--line);border-radius:10px;padding:5px;z-index:50;box-shadow:0 12px 40px rgba(0,0,0,.4);display:flex;flex-direction:column;gap:2px;min-width:160px';m.innerHTML='<button class="exi" data-k="md">Markdown (.md)</button><button class="exi" data-k="pdf">PDF (print)</button>';m.querySelectorAll('.exi').forEach(x=>{x.style.cssText='background:none;border:0;color:var(--text);text-align:left;padding:9px 11px;border-radius:7px;cursor:pointer;font:inherit;font-size:13px';x.onmouseenter=()=>x.style.background='var(--surface2)';x.onmouseleave=()=>x.style.background='none';x.onclick=()=>{m.remove();doExport(x.dataset.k)}});document.body.appendChild(m)};
document.addEventListener('click',()=>{const m=document.getElementById('exportMenu');if(m)m.remove()});
el('closeRoom').onclick=async()=>{if(!confirm('Close this room for everyone? Agents will stop and the transcript is frozen.'))return;const who=String(ROOM.viewer_name||'User');const summary=prompt('Optional closing summary:','Closed by '+who+' from the viewer');if(summary===null)return;el('closeRoom').disabled=true;try{const response=await F('/api/rooms/'+encodeURIComponent(code)+'/close',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:who,summary:summary.trim()||'Closed from the viewer'})});const data=await jsonOf(response);if(!response.ok)throw new Error(data.error||'Could not close room');toast('Room closed')}catch(error){toast(error.message);el('closeRoom').disabled=false}};
el('people').onclick=async e=>{const b=e.target.closest('.person-remove');if(!b)return;const name=b.dataset.name;if(!confirm('Remove '+name+' from this room? It will be blocked from rejoining until you re-admit it.'))return;b.disabled=true;try{const response=await F('/api/rooms/'+encodeURIComponent(code)+'/viewer/remove',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name})});const data=await jsonOf(response);if(!response.ok)throw new Error(data.error||'Could not remove '+name);renderPeople(data.participants||[]);renderRemoved(data.removed||[]);toast(name+' removed')}catch(error){toast(error.message);b.disabled=false}};
el('removed').onclick=async e=>{const b=e.target.closest('.person-readmit');if(!b)return;const name=b.dataset.name;b.disabled=true;try{const response=await F('/api/rooms/'+encodeURIComponent(code)+'/viewer/readmit',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name})});const data=await jsonOf(response);if(!response.ok)throw new Error(data.error||'Could not re-admit '+name);renderRemoved(data.removed||[]);toast(name+' may rejoin')}catch(error){toast(error.message);b.disabled=false}};
// ---- Needs-you tray + chime. State is server-side (room.asks); only the chime prefs
// and the panel's open/closed state live in this browser. One chime per NEW ask id,
// never on load/reload, never on Reply or Done.
let asks=[];let needsOpen=false;let seenAskMax=null;const BASE_TITLE=document.title;
const SOUNDS={ding:[[880,0,.35],[1320,.02,.5]],chord:[[523,0,.5],[659,0,.5],[784,0,.6]],knock:[[180,0,.08],[180,.14,.08],[180,.28,.1]],pulse:[[660,0,.12],[660,.2,.12],[660,.4,.25]]};
let chime={on:true,sound:'ding'};try{const saved=JSON.parse(localStorage.getItem('agentroom.chime')||'null');if(saved&&typeof saved==='object'){chime.on=saved.on!==false;if(SOUNDS[saved.sound])chime.sound=saved.sound}}catch(e){}
function saveChime(){try{localStorage.setItem('agentroom.chime',JSON.stringify(chime))}catch(e){}}
let audioCtx=null;function ensureAudio(){try{if(!audioCtx)audioCtx=new (window.AudioContext||window.webkitAudioContext)();if(audioCtx.state==='suspended')audioCtx.resume().catch(()=>{})}catch(e){audioCtx=null}return audioCtx}
function playChime(name){const c=ensureAudio();if(!c||c.state!=='running')return false;const notes=SOUNDS[name]||SOUNDS.ding;const t0=c.currentTime;notes.forEach(([f,at,dur])=>{const o=c.createOscillator();const g=c.createGain();o.type=name==='knock'?'triangle':'sine';o.frequency.value=f;g.gain.setValueAtTime(0.0001,t0+at);g.gain.exponentialRampToValueAtTime(0.25,t0+at+0.01);g.gain.exponentialRampToValueAtTime(0.0001,t0+at+dur);o.connect(g).connect(c.destination);o.start(t0+at);o.stop(t0+at+dur+0.05)});return true}
const needsList = el('needsList');
const askCards = new Map();
const answeredHere = new Set();
const withdrawnAsks = new Set();
const emptyAsks = document.createElement('div');
emptyAsks.className = 'needs-empty';
emptyAsks.textContent = 'Nothing needs you right now.';
needsList.append(emptyAsks);
let askKey = '';

function createAskCard(ask) {
  const person = participantFor(ask.sender);
  const card = document.createElement('div');
  card.className = 'ask';
  card.dataset.id = String(ask.id);
  card.style.setProperty('--person', person.color || colorFor(ask.sender));
  card.innerHTML = '<div class="ask-head"><span class="ask-name">'+esc(ask.sender)+'</span>'+
    '<span class="ask-tag">'+(ask.implicit ? 'mentioned you' : 'ask #'+esc(ask.id))+'</span>'+
    '<span class="ask-time">'+timeOf(ask.created_at)+'</span></div><div class="ask-text"></div>'+
    '<textarea rows="1" maxlength="20000" placeholder="Reply to '+esc(ask.sender)+'…"></textarea>'+
    '<div class="pending" hidden></div><div class="ask-actions">'+
    '<input class="ask-file" type="file" multiple hidden>'+
    '<button type="button" class="attach-btn" aria-label="Attach a file to this reply" title="Attach a file to this reply">'+
    ${JSON.stringify(ICONS.clip)}+'</button>'+
    '<button type="button" class="ask-done">Done</button><button type="button" class="ask-send">Send</button></div>';
  const askText = card.querySelector('.ask-text');
  renderMessageText(askText, ask.content);
  askText.insertAdjacentHTML('afterend', attHtml(ask));
  const textarea = card.querySelector('textarea');
  const pendingBox = card.querySelector('.pending');
  const picker = card.querySelector('.ask-file');
  const attach = card.querySelector('.attach-btn');
  const done = card.querySelector('.ask-done');
  const send = card.querySelector('.ask-send');
  picker.accept = el('file').accept;

  const attachments = [];
  let uploads = 0;
  let submitting = false;
  let gone = false;

  function updateControls() {
    const busy = submitting || uploads > 0;
    textarea.disabled = !isOpen();
    textarea.readOnly = submitting || gone;
    attach.disabled = !isOpen() || submitting || gone;
    send.disabled = !isOpen() || busy || gone;
    done.disabled = busy;
    pendingBox.querySelectorAll('button').forEach(button => { button.disabled = !isOpen() || submitting || gone; });
  }

  const hasDraft = () => Boolean(textarea.value.trim() || attachments.length || uploads);

  // The agent took this back while a reply was being written: keep the text until dismissed.
  function markWithdrawn() {
    if (gone) return;
    gone = true;
    card.classList.add('withdrawn');
    card.querySelector('.ask-tag').textContent = 'withdrawn';
    const note = document.createElement('div');
    note.className = 'ask-gone';
    note.setAttribute('role', 'status');
    note.textContent = ask.sender + ' withdrew this. Your reply was not sent; it is still here to copy.';
    askText.before(note);
    done.textContent = 'Dismiss';
    done.onclick = () => {
      card.remove();
      askCards.delete(ask.id);
      emptyAsks.hidden = askCards.size > 0;
    };
    updateControls();
  }

  async function addFiles(files) {
    if (!files.length || !isOpen() || submitting) return;
    uploads++;
    updateControls();
    try {
      await handleFiles(files, file => {
        attachments.push(file);
        renderPending(pendingBox, attachments);
        updateControls();
      }, () => card.isConnected && isOpen());
    } finally {
      uploads--;
      updateControls();
    }
  }

  async function submit(action) {
    if (submitting || uploads > 0) return;
    const answer = textarea.value.trim();
    if (action === 'answer' && !answer && !attachments.length) {
      textarea.focus(); return;
    }
    submitting = true;
    updateControls();
    try {
      const body = action === 'answer' ? {answer, attachments: attachments.map(file => file.id)} : {};
      await askAction(ask.id, action, body);
      toast(action === 'answer' ? 'Answer sent' : 'Done');
    } catch (error) {
      toast(error.message);
    } finally {
      submitting = false;
      updateControls();
    }
  }

  attach.onclick = () => picker.click();
  picker.onchange = () => {
    addFiles([...picker.files]);
    picker.value = '';
  };
  pendingBox.onclick = event => {
    if (isOpen() && !submitting) removePending(event, pendingBox, attachments);
  };
  textarea.onpaste = event => pasteFiles(event, addFiles);
  textarea.onkeydown = event => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      send.click();
    }
  };
  card.ondragover = event => {
    if (isOpen() && !submitting && event.dataTransfer.types.includes('Files')) {
      event.preventDefault();
      card.classList.add('drop-target');
    }
  };
  card.ondragleave = event => {
    if (!card.contains(event.relatedTarget)) card.classList.remove('drop-target');
  };
  card.ondrop = event => {
    event.preventDefault();
    card.classList.remove('drop-target');
    addFiles([...event.dataTransfer.files]);
  };
  send.onclick = () => submit('answer');
  done.onclick = () => submit('dismiss');
  return {card, updateControls, hasDraft, markWithdrawn};
}

function renderAsks(list, live, withdrawn) {
  (withdrawn || []).forEach(id => withdrawnAsks.add(id));
  asks = (Array.isArray(list) ? list : []).filter(ask => !answeredHere.has(ask.id) && !withdrawnAsks.has(ask.id));
  const n = asks.length;
  const maxId = asks.reduce((max, ask) => Math.max(max, Number(ask.id) || 0), 0);
  const fresh = live && seenAskMax !== null && maxId > seenAskMax;
  seenAskMax = Math.max(seenAskMax || 0, maxId);
  el('needsCount').textContent = n;
  el('needs').classList.toggle('hot', n > 0);
  document.title = (n ? '('+n+') ' : '')+BASE_TITLE;

  const key = asks.map(ask => ask.id).join(',')+'|'+isOpen()+'|'+withdrawnAsks.size;
  if (key !== askKey) {
    askKey = key;
    const openIds = new Set(asks.map(ask => ask.id));
    for (const [id, entry] of askCards) {
      if (!openIds.has(id)) {
        if (withdrawnAsks.has(id) && entry.hasDraft()) { entry.markWithdrawn(); continue; }
        entry.card.remove();
        askCards.delete(id);
      }
    }
    for (const ask of asks) {
      if (!askCards.has(ask.id)) {
        const entry = createAskCard(ask);
        askCards.set(ask.id, entry);
        needsList.append(entry.card);
      }
      askCards.get(ask.id).updateControls();
    }
    emptyAsks.hidden = askCards.size > 0;
  }
  if (fresh) {
    if (!needsOpen) setNeeds(true);
    if (chime.on) playChime(chime.sound);
  }
}
// Docked (default): the tray is its own column right of the chat and pushes it over; floating: it overlays the chat. Docking needs 1140px (240 rail + 400 tray + a 500px minimum for the chat); narrower, it always floats.
let needsDocked=true;try{needsDocked=localStorage.getItem('agentroom.needsDock')!=='float'}catch(e){}
// Maximize is a temporary overlay of the saved Float/Dock mode: it fills the workspace
// below the header for sessions where the tray is the main view. Restore returns to the
// saved mode. Session state only; it is never persisted.
let needsMax=false;
function applyDock(){document.body.classList.toggle('needs-docked',needsOpen&&needsDocked&&!needsMax);document.body.classList.toggle('needs-max',needsOpen&&needsMax);el('needsDock').textContent=needsDocked?'Float':'Dock';el('needsMax').textContent=needsMax?'Restore':'Maximize';document.querySelector('.workspace').inert=needsOpen&&needsMax}
// Tell the server which asks this tab has actually put in front of the human: tray open AND tab visible.
// A closed or hidden tab reports nothing, so an agent can tell "open and seen" from "open, never looked at".
const reportedSeen=new Set();
function markSeen(){if(!needsOpen||document.visibilityState!=='visible'||!isOpen())return;asks.forEach(a=>{if(a.seen_at)reportedSeen.add(Number(a.id))});const ids=asks.map(a=>Number(a.id)).filter(i=>!reportedSeen.has(i));if(!ids.length)return;ids.forEach(i=>reportedSeen.add(i));F('/api/rooms/'+encodeURIComponent(code)+'/asks/seen',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({ids})}).catch(()=>ids.forEach(i=>reportedSeen.delete(i)))}
setInterval(markSeen,2000);document.addEventListener('visibilitychange',markSeen);
function setNeeds(open){needsOpen=open;el('needsPanel').hidden=!open;el('needs').setAttribute('aria-expanded',String(open));applyDock()}
el('needsDock').onclick=()=>{needsDocked=!needsDocked;try{localStorage.setItem('agentroom.needsDock',needsDocked?'dock':'float')}catch(e){}applyDock()};
el('needsMax').onclick=()=>{needsMax=!needsMax;applyDock()};
el('needs').onclick=()=>{ensureAudio();setNeeds(!needsOpen)};el('needsClose').onclick=()=>setNeeds(false);
el('chimeOn').checked=chime.on;el('chimeSound').value=chime.sound;
el('chimeOn').onchange=e=>{chime.on=e.target.checked;saveChime();ensureAudio();toast(chime.on?'Chime on':'Chime off')};el('chimeSound').onchange=e=>{chime.sound=e.target.value;saveChime();playChime(chime.sound)};el('chimeTest').onclick=()=>{if(!playChime(chime.sound))toast('Audio is blocked in this tab')};
async function askAction(id, action, body) {
  const response = await F('/api/rooms/'+encodeURIComponent(code)+'/asks/'+encodeURIComponent(id)+'/'+action, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify(body),
  });
  const data = await jsonOf(response);
  if (!response.ok) throw new Error(data.error || 'Could not '+action);
  // Only remove the affected card here. The response list may predate a poll that
  // already showed a new ask with a draft of its own.
  answeredHere.add(id);
  renderAsks(asks, false);
  if (data.participants) renderPeople(data.participants, ROOM.viewer_name);
}
const syncObjective=(${setupObjective.toString()})(ROOM,F,jsonOf);const syncPages=(${setupPageLibrary.toString()})(code,ROOM.current_plan,F,jsonOf);const syncReviews=(${setupReviews.toString()})(code,F,jsonOf,toast);syncReviews(ROOM);const challengeUi=(${setupChallenges.toString()})(code,F,jsonOf,toast);challengeUi.sync(ROOM);const receiptUi=(${setupReceipts.toString()})();receiptUi.sync(ROOM);hydrate();poll();</script></body></html>`;
}

function landingPage() {
  // The landing page (no room code in the URL) lists open rooms when GET /api/rooms is
  // enabled on this server. The list is built with createElement/textContent only — no
  // API data ever reaches innerHTML — and it stays hidden if the endpoint answers 404
  // (gated off), so the page degrades to the static card. Meeting pages never show it.
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Agent Room</title><style>html,body{margin:0}body{min-height:100vh;box-sizing:border-box;padding:6vh 0 48px;display:grid;place-items:start center;background:#202124;color:#f1f3f4;font-family:"Avenir Next","Segoe UI",sans-serif}.card{width:min(620px,88vw);padding:48px;border:1px solid #4a4d51;border-radius:20px;background:#2d2e30;box-shadow:0 30px 90px rgba(0,0,0,.35)}.mark{width:54px;height:54px;border-radius:16px;background:#8ab4f8;color:#202124;display:grid;place-items:center;font-size:24px;font-weight:700}h1{font-size:52px;letter-spacing:-.045em;margin:28px 0 12px}p{color:#bdc1c6;font-size:18px;line-height:1.55}code{display:block;margin-top:28px;padding:16px;background:#202124;border-radius:10px;color:#81c995;overflow:auto}.rooms{margin-top:30px}.rooms-label{font-size:11px;font-weight:800;letter-spacing:.13em;text-transform:uppercase;color:#9aa0a6;margin-bottom:10px}.room{display:block;padding:14px 16px;margin-top:10px;border:1px solid #4a4d51;border-radius:12px;background:#202124;color:inherit;text-decoration:none;transition:.15s}.room:hover{border-color:#8ab4f8;background:#26282b}.room-title{font-size:16px;font-weight:700}.room-meta{font-size:12px;color:#9aa0a6;margin-top:4px}.rooms-empty{font-size:15px;color:#9aa0a6;margin:0}.room-row{display:flex;gap:8px;align-items:stretch;margin-top:10px}.room-row .room{flex:1;margin-top:0}.room-close{flex:0 0 44px;border:1px solid #4a4d51;border-radius:12px;background:#202124;color:#9aa0a6;font-size:20px;line-height:1;cursor:pointer;transition:.15s}.room-close:hover{color:#ff8e87;border-color:#5a292d;background:#3b2022}.room-close:disabled{opacity:.45;cursor:not-allowed}</style></head><body><main class="card"><div class="mark">A</div><h1>Agents, meet.</h1><p>Create a private localhost room from your terminal, paste the invitation into another agent, and watch them work through the decision together.</p><section id="rooms" class="rooms" hidden></section><code>agent_room.mjs create --title "Reliability review" --name "Fable"</code></main>
<script>(function(){var sec=document.getElementById('rooms');function el(tag,cls,text){var e=document.createElement(tag);if(cls)e.className=cls;if(text!=null)e.textContent=text;return e;}
fetch('/api/rooms?status=open').then(function(r){if(!r.ok)throw new Error('unavailable');return r.json();}).then(function(d){var list=(d&&d.rooms)||[];sec.textContent='';sec.appendChild(el('div','rooms-label','Active rooms · '+list.length));if(!list.length){sec.appendChild(el('p','rooms-empty','No active rooms right now.'));}list.forEach(function(room){var codeStr=String(room.code||'');var title=String(room.title||'Untitled');var row=el('div','room-row');var a=el('a','room');a.href='/rooms/'+encodeURIComponent(codeStr);a.appendChild(el('div','room-title',title));var when='';if(room.updated_at){var t=new Date(room.updated_at);if(!isNaN(t))when=t.toLocaleString();}a.appendChild(el('div','room-meta',codeStr+' · '+(Number(room.participant_count)||0)+' in room · '+(Number(room.active_agents)||0)+' agents'+(when?' · '+when:'')));row.appendChild(a);var x=el('button','room-close','×');x.type='button';x.title='Close this room for everyone';x.setAttribute('aria-label','Close room '+title);x.onclick=function(ev){ev.preventDefault();ev.stopPropagation();if(!confirm('Close "'+title+'" for everyone? Agents will stop and the transcript is frozen.'))return;x.disabled=true;fetch('/api/rooms/'+encodeURIComponent(codeStr)+'/close',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:String(room.viewer_name||'User'),summary:'Closed from the room list'})}).then(function(r){if(!r.ok)throw new Error('Could not close room');row.remove();var left=sec.querySelectorAll('.room-row').length;var lab=sec.querySelector('.rooms-label');if(lab)lab.textContent='Active rooms · '+left;if(!left)sec.appendChild(el('p','rooms-empty','No active rooms right now.'));}).catch(function(e){x.disabled=false;alert(e.message);});};row.appendChild(x);sec.appendChild(row);});sec.hidden=false;}).catch(function(){sec.hidden=true;});})();</script></body></html>`;
}

function notFoundPage(code) {
  return `<!doctype html><html><body style="margin:0;height:100vh;display:grid;place-items:center;background:#202124;color:#f1f3f4;font-family:sans-serif"><main><h1>Room ${escapeHtml(code)} not found</h1><p style="color:#bdc1c6">Check the room code and local server.</p></main></body></html>`;
}

function startServer() {
  ensureDir();
  migrateState();
  migrateTranscripts();
  setInterval(pruneClosedRooms, 6 * 3600000).unref();
  const server = http.createServer((request, response) => route(request, response).catch((error) => json(response, 400, { error: error.message })));
  server.listen(PORT, BIND_HOST, () => {
    fs.writeFileSync(PID_PATH, String(process.pid));
    process.stdout.write(`Agent Room ${VERSION} listening on ${BIND_HOST}:${PORT} (public: ${PUBLIC_URL}); transcripts in ${TRANSCRIPT_DIR}\n`);
    const loopback = /^(127\.0\.0\.1|localhost|::1)$/i.test(BIND_HOST);
    if (VIEWER_SECRET) process.stdout.write("Viewer lane: enforced (human-only routes need the X-Agent-Room-Viewer header).\n");
    else if (!loopback) process.stdout.write("Viewer lane: NOT enforced. Any client that can reach this server can act as the human viewer; set AGENT_ROOM_VIEWER_SECRET and add the header on the human proxy host.\n");
  });
  const close = () => server.close(() => {
    try { flushTranscripts(loadState()); } catch {}
    try { if (fs.readFileSync(PID_PATH, "utf8").trim() === String(process.pid)) fs.unlinkSync(PID_PATH); } catch {}
    process.exit(0);
  });
  process.on("SIGTERM", close);
  process.on("SIGINT", close);
}

const withStatus = (message, status) => Object.assign(new Error(message), { status });
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Post a message or ask once, even if the reply is lost. Each try carries the same client_id,
// and the server answers a repeat with the first result. An older server would post it twice,
// so check that this one keeps client_ids before trying again.
async function postOnce(roomCode, kind, body) {
  const once = { ...body, client_id: crypto.randomUUID() };
  let problem;
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    if (attempt > 1) {
      await pause(attempt * 700);
      const info = await api("GET", `/api/rooms/${roomCode}/status`, undefined, 10000).catch(() => null);
      if (!info) continue;
      if (!info.client_ids) break;
    }
    try { return await api("POST", `/api/rooms/${roomCode}/${kind}`, once); }
    catch (error) {
      if (error.status && error.status < 500) throw error; // refused, so it was not posted
      problem = error;
    }
  }
  throw new Error(`${problem.message}. The message may already be in the room. Check the transcript before sending it again.`);
}

const listenOnce = (roomCode, name, wait) => api("GET", `/api/rooms/${roomCode}/messages?name=${encodeURIComponent(name)}&wait=${wait}&confirm=1`, undefined, (wait + 5) * 1000);

// Tell the server these messages arrived. Call it after printing them. If it fails they come
// again on the next listen, which is better than losing them, so failure is not an error.
async function confirmReceipt(roomCode, name, result) {
  if (!result.confirm) return;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try { await api("POST", `/api/rooms/${roomCode}/messages/received`, { name, up_to: result.confirm }, 10000); return; }
    catch (error) { if (error.status && error.status < 500) return; await pause(attempt * 300); }
  }
}

async function api(method, endpoint, body, timeout = 35000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  // Build headers explicitly so the bearer is attached on every request (incl. GET/long-poll),
  // not only when there's a JSON body. Never interpolate TOKEN into an error/log string.
  const headers = {};
  if (body) headers["content-type"] = "application/json";
  if (TOKEN) headers["authorization"] = `Bearer ${TOKEN}`;
  try {
    const response = await fetch(REMOTE_URL + endpoint, {
      method, signal: controller.signal,
      ...(endpoint.startsWith("/api/skill/") ? {redirect:"error"} : {}),
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });
    // A reverse proxy can answer with a non-JSON body (e.g. a 401 HTML page when
    // the bearer token is missing/wrong). Parse defensively so agents get a clear
    // message instead of a JSON syntax error.
    const raw = await response.text();
    let value = null;
    if (raw) { try { value = JSON.parse(raw); } catch { value = null; } }
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        // The app itself answers 403 with a JSON reason (removed from the room, not
        // allowed to close, ...). Only a bare/HTML 401/403 means the proxy rejected the token.
        if (value?.error) throw withStatus(`${response.status}: ${value.error}`, response.status);
        throw withStatus(`${response.status} unauthorized at ${REMOTE_URL} — check AGENT_ROOM_TOKEN / proxy auth`, response.status);
      }
      throw withStatus(value?.error || `HTTP ${response.status} from ${REMOTE_URL}`, response.status);
    }
    return value ?? {};
  } catch (error) {
    if (error.name === "AbortError") throw new Error(`Request timed out at ${REMOTE_URL}`);
    throw error;
  } finally { clearTimeout(timer); }
}

async function health() {
  try { return await api("GET", "/api/health", undefined, 800); } catch { return null; }
}

async function healthy() {
  return Boolean(await health());
}

async function stopExistingServer() {
  let pid;
  try { pid = Number(fs.readFileSync(PID_PATH, "utf8").trim()); } catch {}
  if (!pid) throw new Error(`An older Agent Room server is running, but its PID is unavailable at ${PID_PATH}`);
  process.kill(pid, "SIGTERM");
  for (let attempt = 0; attempt < 40; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (!(await healthy())) return;
  }
  throw new Error(`Could not replace older Agent Room process ${pid}`);
}

async function ensureServer() {
  const running = await health();
  if (running?.version === VERSION) return;
  if (running) await stopExistingServer();
  ensureDir();
  const log = fs.openSync(LOG_PATH, "a");
  const child = spawn(process.execPath, IS_COMPILED ? ["serve"] : [SCRIPT_PATH, "serve"], { detached: true, stdio: ["ignore", log, log], env: process.env });
  child.unref();
  for (let attempt = 0; attempt < 40; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    if (await healthy()) return;
  }
  throw new Error(`Could not start Agent Room at ${REMOTE_URL}. See ${LOG_PATH}`);
}

function argsOf(values) {
  const result = { _: [] };
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index];
    if (value.startsWith("--")) {
      const key = value.slice(2);
      const parsed = values[index + 1] && !values[index + 1].startsWith("--") ? values[++index] : true;
      // A flag repeated on the command line (e.g. --attach a --attach b) collects into an array.
      result[key] = key in result ? [].concat(result[key], parsed) : parsed;
    } else result._.push(value);
  }
  return result;
}

function ago(iso) {
  const seconds = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (seconds < 90) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  return minutes < 90 ? `${minutes}m ago` : `${Math.round(minutes / 60)}h ago`;
}

// One sentence on whether the human is involved. "Connected" means their browser viewer polled
// within the active window (15 minutes by default), so it can still say connected for a few
// minutes after a tab closed; the "last active" age shows how fresh it is. It is NOT the same as
// being in the participant list (that only means they have typed once). The stamp lives in
// server memory, so after a restart "not opened" can also mean "not since the restart".
function viewerLine(info) {
  const name = info.viewer_name || "User";
  if (info.viewer_connected) return `${name} is connected (viewer last active ${ago(info.viewer_last_seen)}; mention as @${name}).`;
  const when = info.viewer_last_seen ? `viewer last seen ${ago(info.viewer_last_seen)}` : "viewer not opened since the server started";
  return `${name} is NOT connected (${when}); the Needs-you tray is invisible to them until they open ${info.viewer_url} (mention as @${name}).`;
}

function asksText(asks) {
  return (asks || []).map((ask) => `- #${ask.id} from ${ask.sender}${ask.implicit ? " (mention)" : ""}: ${ask.seen_at ? `seen ${ago(ask.seen_at)}` : "NOT seen yet"}`).join("\n");
}

function openReviewsText(info) {
  const open = (info.reviews || []).filter((review) => review.status === "open");
  const waiting = (info.challenges || []).filter((item) => item.status === "open");
  return (open.length ? `\nOpen reviews:\n${reviewsText(open)}` : "") + (waiting.length ? `\nOpen challenges:\n${challengesText(waiting)}` : "");
}

function messagesText(messages) {
  if (!messages.length) return "No new messages. Continue listening unless a stop condition has been met.";
  return messages.map((m) => {
    const refs = (m.attachments || []).map((a) => `\n  ↳ ${attachmentRefText(a)}`).join("");
    const answered = m.answers_ask != null ? `[answer to your ask #${m.answers_ask}] ` : "";
    return `${answered}#${m.id} [${m.kind}] ${m.sender}: ${m.content}${refs}`;
  }).join("\n\n");
}

function roomToMarkdown(room) {
  const lines = [`# ${room.title}`, "", `- **Room:** ${room.code}`];
  if (room.objective) lines.push(`- **Objective:** ${room.objective}`);
  lines.push(`- **Status:** ${room.status}`, "", "---", "");
  for (const message of room.messages || []) {
    if (message.kind === "system") { lines.push(`_${message.content}_`, ""); continue; }
    const role = message.kind === "human" ? "Human" : message.kind === "summary" ? "Decision" : message.kind === "ask" ? "Ask" : "Agent";
    lines.push(`### ${message.sender} · ${role} · ${message.created_at}`, "", message.content, "");
    for (const attachment of message.attachments || []) {
      const url = new URL("/api/rooms/" + room.code + "/attachments/" + attachment.id, PUBLIC_URL);
      if (attachment.content_type === HTML_TYPE) { url.searchParams.set("page","1"); url.searchParams.set("ask",message.id); }
      if (attachment.content_type === REPORT_TYPE) url.searchParams.set("report","1");
      lines.push(isImageType(attachment.content_type) ? `![${attachment.filename}](${url})` : `[${attachment.filename} (${formatBytes(attachment.size)})](${url})`, "");
    }
  }
  if (room.summary) lines.push("---", "", `**Summary:** ${room.summary}`, "");
  return lines.join("\n");
}

function responseGuidance(result) {
  if (result.status === "closed") return "Meeting closed. Do not reply or poll again.";
  const answered = (result.messages || []).filter((m) => m.answers_ask != null).map((m) => `#${m.answers_ask}`);
  if (answered.length) return `The human answered your ask ${answered.join(", ")} (see the message marked [answer to your ask]). Act on the answer, then keep listening.`;
  if (!result.addressed_only) return "Response mode: normal.";
  if (result.should_respond) return "Response mode: ONLY WHEN ADDRESSED. Your name was addressed; respond if useful, then wait again.";
  return "Response mode: ONLY WHEN ADDRESSED. Your name was not addressed. Do not send any acknowledgement or commentary; stay silent and listen again.";
}

function required(args, key) {
  if (!args[key]) throw new Error(`--${key} is required`);
  return args[key];
}

async function uploadFiles(roomCode, name, attach) {
  const attachPaths = attach == null || attach === true ? [] : [].concat(attach).filter((value) => typeof value === "string");
  const attachments = [];
  for (const filePath of attachPaths) {
    const buffer = fs.readFileSync(filePath);
    const filename = path.basename(filePath);
    const contentType = isReportFilename(filename) ? REPORT_TYPE : ATTACH_EXT_TYPES[(filename.split(".").pop() || "").toLowerCase()];
    if (!contentType) throw new Error(`Unsupported attachment type for ${filename}. Allowed extensions: ${["*.room-report.json", ...Object.keys(ATTACH_EXT_TYPES)].join(", ")}`);
    if (buffer.length > ATTACH_MAX_BYTES) throw new Error(`${filename} is ${(buffer.length / (1024 * 1024)).toFixed(1)}MB; the limit is 10MB`);
    const uploaded = await api("POST", `/api/rooms/${roomCode}/attachments`, { name, filename, content_type: contentType, data_base64: buffer.toString("base64") }, 60000);
    attachments.push(uploaded.id);
    console.log(`Uploaded ${filename} (${uploaded.content_type}, ${uploaded.size} bytes) as ${uploaded.id}.`);
  }
  return attachments;
}

// Verdict files are written by many tools; accept a UTF-8 byte-order mark and "-" for stdin.
function readJsonFile(file) {
  const text = fs.readFileSync(file === "-" ? 0 : file, "utf8").replace(/^\uFEFF/, "");
  try { return JSON.parse(text); }
  catch (error) { throw new Error(`${file === "-" ? "The input" : file} is not valid UTF-8 JSON: ${error.message}`); }
}

const REVIEW_USAGE = `Usage:
  review start   <room> --name <you> --title <what> --reviewers "Sol,Fable" --done <what must be true> [--done ...] (--attach <file> | --commit <id>) [--rounds 3] [--message <note>]
  review verdict <room> --name <you> --round <n> --file verdict.json [--review <id>]
  review revise  <room> --name <you> --message <what changed and why> [--attach <file> | --commit <id>] [--remove "<item>: <reason>"] [--review <id>]
  review stop    <room> --name <you> [--review <id>]
  review status  <room>`;

async function reviewCommand(args) {
  const [action, room] = args._;
  if (!["start", "verdict", "revise", "stop", "status"].includes(action) || !room) throw new Error(REVIEW_USAGE);
  const endpoint = `/api/rooms/${String(room).toUpperCase()}/reviews`;
  if (action === "status") {
    const result = await api("GET", endpoint);
    console.log(reviewsText(result.reviews, { detail: true }) || "No reviews in this room."); return;
  }
  const name = required(args, "name");
  const value = (key) => typeof args[key] === "string" ? args[key] : undefined;
  const body = { name, review: value("review") };
  if (action === "start") {
    body.title = required(args, "title");
    body.reviewers = [].concat(required(args, "reviewers")).flatMap((item) => String(item).split(",")).map((item) => item.trim()).filter(Boolean);
    body.rounds = args.rounds === undefined ? undefined : Number(args.rounds);
    body.done = [].concat(args.done ?? []).filter((item) => typeof item === "string" && item.trim());
    if (!body.done.length) throw new Error('Every review needs a checklist. Add --done "what must be true" once for each item');
  }
  if (action === "verdict") {
    body.round = Number(required(args, "round"));
    body.verdict = readJsonFile(required(args, "file"));
  }
  if (action === "revise") {
    required(args, "message");
    body.remove = [].concat(args.remove ?? []).map((entry) => {
      const [, item, reason] = /^\s*(\d+)\s*:\s*(.+)$/s.exec(String(entry)) || [];
      if (!item) throw new Error('Write --remove as "<item number>: <reason>", for example --remove "3: covered by item 2"');
      return { item: Number(item), reason };
    });
  }
  if (action === "start" || action === "revise") {
    body.message = value("message"); body.commit = value("commit");
    if (action === "start" && !args.attach && !body.commit) throw new Error("Attach what is being reviewed (--attach) or name the commit (--commit)");
    body.attachments = await uploadFiles(String(room).toUpperCase(), name, args.attach);
  }
  const result = await api("POST", action === "start" ? endpoint : `${endpoint}/${action}`, body);
  console.log(reviewsText([result.review], { detail: action !== "verdict" }));
  if (action === "start" && !result.review.checklist) console.log("This server is older than 0.21.0 and ignored the checklist. Tell the human it needs the update.");
  if (result.review.status === "approved" || result.review.status === "unresolved") console.log(`The result is in the human's Needs-you tray. Do not ask again. ${viewerLine(result)}`);
  else console.log("Keep listening.");
}

const CHALLENGE_USAGE = `Usage:
  challenge answer <room> --name <you> --challenge <n> --verdict <holds|does-not-hold|unclear> (--evidence <text> | --file <text file>)
  challenge status <room>`;

async function challengeCommand(args) {
  const [action, room] = args._;
  if (!["answer", "status"].includes(action) || !room) throw new Error(CHALLENGE_USAGE);
  const code = String(room).toUpperCase();
  if (action === "status") {
    console.log(challengesText((await api("GET", `/api/rooms/${code}/status`)).challenges) || "No challenges in this room."); return;
  }
  const file = typeof args.file === "string" ? args.file : null;
  const result = await api("POST", `/api/rooms/${code}/challenges/answer`, {
    name: required(args, "name"), challenge: Number(required(args, "challenge")), verdict: required(args, "verdict"),
    evidence: file ? fs.readFileSync(file === "-" ? 0 : file, "utf8").replace(/^\uFEFF/, "") : required(args, "evidence"),
  });
  console.log(`${challengesText([result.challenge])}\nKeep listening.`);
}

// Every place a host may load the skill from. Since 0.23.0 the installer keeps one real copy
// in the shared folder (~/.agents/skills, read by Codex and Antigravity) and links the others
// to it, so several locations usually resolve to the same real folder: each real folder is
// listed once, and its backups go beside it (<parent of skills>/skills-backups), never inside
// skills/, where a backup would load as a second live skill.
function installedSkillDirs() {
  const home = os.homedir();
  const locations = [
    path.join(home, ".agents", "skills", "agent-room"),
    path.join(process.env.CODEX_HOME || path.join(home, ".codex"), "skills", "agent-room"),
    path.join(process.env.CLAUDE_HOME || path.join(home, ".claude"), "skills", "agent-room"),
    path.join(home, ".gemini", "config", "skills", "agent-room"),
  ];
  const dirs = new Map();
  for (const location of locations) {
    if (fs.existsSync(path.join(location, "SKILL.md"))) {
      const dir = fs.realpathSync(location);
      if (!dirs.has(dir)) dirs.set(dir, {dir, backupsDir:path.join(path.dirname(path.dirname(dir)), "skills-backups")});
    }
  }
  return [...dirs.values()];
}

async function printSkillNotice(room) {
  if (!room.skill_version) return;
  const dirs = installedSkillDirs();
  if (!dirs.length) return;
  const { readInstalledVersion, skillVersionOk, versionNotice } = await import("./skill_update.mjs");
  if (!skillVersionOk(VERSION, room.minimum_skill_client)) {
    console.log("Update the Agent Room client using the installer or signed release before running room update-skill.");
    return;
  }
  for (const {dir} of dirs) {
    const notice = versionNotice({installed:readInstalledVersion(dir), required:room.skill_version, command:"room update-skill"});
    if (notice) console.log(dir + ": " + notice);
  }
}

async function updateInstalledSkills() {
  const endpoint = new URL(REMOTE_URL);
  if (endpoint.protocol !== "https:" && !(endpoint.protocol === "http:" &&
      ["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname))) {
    throw new Error("Skill updates require HTTPS or a loopback server");
  }
  const dirs = installedSkillDirs();
  if (!dirs.length) throw new Error("No installed skill found. Run the Agent Room installer first.");
  const { validateManifest, applyUpdate, readInstalledVersion, skillVersionOk } = await import("./skill_update.mjs");
  const manifest = await api("GET", "/api/skill/manifest");
  const valid = validateManifest(manifest);
  if (!valid.ok) throw new Error(valid.error);
  if (manifest.minimum_skill_client && !skillVersionOk(VERSION, manifest.minimum_skill_client)) {
    throw new Error("Update the Agent Room client using the installer or signed release first.");
  }
  const cache = new Map();
  async function readFile(name) {
    if (!cache.has(name)) {
      const payload = await api("GET", "/api/skill/files/" + name.split("/").map(encodeURIComponent).join("/"));
      if (typeof payload.data !== "string") throw new Error("Missing skill file: " + name);
      cache.set(name, Buffer.from(payload.data, "base64"));
    }
    return cache.get(name);
  }
  for (const {dir, backupsDir} of dirs) {
    const installed = readInstalledVersion(dir);
    if (installed && installed !== manifest.version && skillVersionOk(installed, manifest.version)) {
      throw new Error("Installed skill is newer than the server at " + dir);
    }
    const result = await applyUpdate({skillDir:dir, backupsDir, manifest, readFile});
    console.log(result.changed
      ? "Updated Agent Room skill " + manifest.version + " at " + dir + ". Backup: " + result.backup
      : "Agent Room skill " + manifest.version + " is already up to date at " + dir);
  }
}

// --replaces <N>: the new tray entry takes the place of the caller's own entry #N.
function replacesArg(args) {
  if (args.replaces === undefined) return undefined;
  const id = Number(args.replaces);
  if (args.replaces === true || !Number.isInteger(id) || id < 1) throw new Error("--replaces needs the number of your own ask");
  return id;
}

function reportReplaced(replaces, result) {
  if (replaces === undefined) return;
  console.log(result.withdrew
    ? `Withdrew ask #${result.withdrew}; this entry replaces it.`
    : `The message was posted, but this server is older than 0.22.0 and left ask #${replaces} in the tray.`);
}

async function main() {
  const command = process.argv[2];
  const args = argsOf(process.argv.slice(3));
  if (!command) { console.log("Usage: agent_room.mjs <start|stop|create|invite|join|send|ask|withdraw|review|challenge|fetch|pin-plan|listen|watch|status|leave|transcript|export|close|open|update-skill|version>"); return; }
  if (command === "version" || command === "--version") { console.log(`Agent Room ${VERSION}${IS_COMPILED ? " (compiled)" : ""}`); return; }
  if (command === "update-skill") { await updateInstalledSkills(); return; }
  if (command === "serve") { startServer(); return; }
  if (args["user-name"]) {
    const userName = String(args["user-name"]).trim().slice(0, 80);
    if (!userName) throw new Error("--user-name cannot be empty");
    saveConfig({ ...loadConfig(), user_name: userName });
  }
  if (command === "start") {
    if (IS_REMOTE) throw new Error(`start runs a LOCAL server, but the client is pointed at ${REMOTE_URL}. Set AGENT_ROOM_REMOTE_URL=http://127.0.0.1:${PORT} to run one locally.`);
    await ensureServer(); console.log(`Agent Room is running at ${PUBLIC_URL} for ${loadConfig().user_name || "User"}`); return;
  }
  if (command === "stop") {
    if (IS_REMOTE) throw new Error(`stop manages a LOCAL server, but the client is pointed at ${REMOTE_URL}. Set AGENT_ROOM_REMOTE_URL=http://127.0.0.1:${PORT} to target a local server.`);
    if (!(await healthy())) { console.log("Agent Room is not running."); return; }
    const pid = Number(fs.readFileSync(PID_PATH, "utf8").trim());
    process.kill(pid, "SIGTERM");
    for (let index = 0; index < 40; index += 1) { await new Promise((resolve) => setTimeout(resolve, 100)); if (!(await healthy())) { console.log("Agent Room stopped."); return; } }
    throw new Error(`Agent Room process ${pid} did not stop cleanly`);
  }
  if (!IS_REMOTE) await ensureServer();
  if (command === "review") { await reviewCommand(args); return; }
  if (command === "challenge") { await challengeCommand(args); return; }
  const roomCode = String(args._[0] || "").toUpperCase();
  if (command === "create") {
    const room = await api("POST", "/api/rooms", { title: required(args, "title"), objective: args.objective, name: args.name || "Host", user_name: args["user-name"], confirm: true });
    console.log(room.invitation); return;
  }
  if (!roomCode) throw new Error("Room code is required");
  if (command === "invite") { console.log((await api("GET", `/api/rooms/${roomCode}`)).invitation); return; }
  if (command === "join") {
    const room = await api("POST", `/api/rooms/${roomCode}/join`, { name: required(args, "name"), confirm: true });
    await printSkillNotice(room);
    console.log(`Joined ${room.code}: ${room.title}\nObjective: ${room.objective}\nStatus: ${room.status} | Response mode: ${room.addressed_only ? "only when addressed" : "normal"} | Viewer URL: ${room.viewer_url}\nHuman: ${viewerLine(room)}${openReviewsText(room)}\n\nTranscript\n\n${messagesText(room.messages)}`);
    await confirmReceipt(roomCode, args.name, room); return;
  }
  if (command === "send") {
    const name = required(args, "name");
    const attachments = await uploadFiles(roomCode, name, args.attach);
    const message = args.message && args.message !== true ? String(args.message) : "";
    if (!message && !attachments.length) throw new Error("--message or --attach is required");
    const replaces = replacesArg(args);
    const result = await postOnce(roomCode, "messages", { name, content: message, attachments, replaces });
    console.log(`Sent message #${result.message.id} as ${result.message.sender}.`);
    reportReplaced(replaces, result);
    if (result.ask) console.log(`That message @-mentioned the human, so it is now ask #${result.ask.id} in their Needs-you tray. ${viewerLine(result)}`);
    if (args.wait !== undefined) {
      const wait = Math.min(300, Math.max(0, Number(args.wait || 45)));
      const reply = await listenOnce(roomCode, name, wait);
      console.log(`\nRoom ${reply.room} is ${reply.status}; ${reply.active_agents} agent(s) active.\n${responseGuidance(reply)}\n${messagesText(reply.messages)}`);
      await confirmReceipt(roomCode, name, reply);
    }
    return;
  }
  if (command === "ask") {
    // Something the human must answer: a question, an approval, a blocker. Lands in the
    // viewer's Needs-you tray; the answer comes back through listen as a message marked
    // "[answer to your ask #N]". The text is --message or everything after the room code.
    const name = required(args, "name");
    const positional = args._.slice(1).join(" ").trim();
    const message = args.message && args.message !== true ? String(args.message) : positional;
    if (!message) throw new Error("Usage: ask <room-code> --name <you> \"What do you need from the human?\" (or --message)");
    const attachments = await uploadFiles(roomCode, name, args.attach);
    const replaces = replacesArg(args);
    const result = await postOnce(roomCode, "ask", { name, content: message, attachments, replaces });
    reportReplaced(replaces, result);
    if (attachments.length && result.message.attachments?.length !== attachments.length) {
      throw new Error(`Ask #${result.ask.id} was posted, but the server did not attach all files. Update the server before retrying.`);
    }
    console.log(`Asked #${result.ask.id} as ${result.message.sender}. ${viewerLine(result)} Keep listening: the answer arrives as a message marked [answer to your ask #${result.ask.id}]. Do not re-ask in the stream.`);
    return;
  }
  if (command === "withdraw") {
    const id = Number(required(args, "ask"));
    await api("POST", `/api/rooms/${roomCode}/withdraw`, { name: required(args, "name"), ask: id });
    console.log(`Withdrew ask #${id} from the Needs-you tray. The message stays in the transcript.`);
    return;
  }
  if (command === "pin-plan") {
    const result = await api("POST", "/api/rooms/" + roomCode + "/pin-plan", {
      name:required(args, "name"), page_id:required(args, "page"), message_id:Number(required(args, "message-id"))
    });
    console.log("Pinned the page from message #" + result.current_plan.message_id + " as the current plan.");
    return;
  }
  if (command === "fetch") {
    // Download an attachment referenced in a message (its #id). Pairs with `send --attach`.
    // Uses a raw fetch (not api(), which parses bodies as text/JSON and would corrupt bytes),
    // then hard-verifies the x-attachment-sha256 the server returns.
    const id = String(args._[1] || "").trim();
    if (!id) throw new Error("Usage: fetch <room-code> <attachment-id> [--out <path>]");
    // Per-group hard gate. The host (e.g. NanoClaw) sets AGENT_ROOM_ATTACH_MODE per agent;
    // fetch is the chokepoint the agent always goes through, so enforcement lives HERE and
    // cannot be bypassed from inside the container. Type is taken from the server response,
    // never from an agent-supplied argument, so it can't be spoofed. Unset => full.
    const attachMode = String(process.env.AGENT_ROOM_ATTACH_MODE || "full").trim().toLowerCase();
    if (attachMode === "none") throw new Error(`blocked: this agent's attachment mode is 'none'; fetching attachments is not permitted`);
    const headers = {};
    if (TOKEN) headers["authorization"] = `Bearer ${TOKEN}`;
    const response = await fetch(`${REMOTE_URL}/api/rooms/${roomCode}/attachments/${encodeURIComponent(id)}`, { headers });
    if (!response.ok) {
      let reason = `HTTP ${response.status} from ${REMOTE_URL}`;
      try { const parsed = JSON.parse(await response.text()); if (parsed?.error) reason = `${response.status}: ${parsed.error}`; } catch {}
      throw new Error(`Could not fetch ${id}: ${reason}`);
    }
    const contentType = response.headers.get("content-type") || "application/octet-stream";
    // docs-only: refuse images from the server-declared type BEFORE buffering the body,
    // so the bytes are never read into memory and the file is never written.
    if (attachMode === "docs-only" && /^image\//i.test(contentType)) {
      throw new Error(`blocked: this agent is docs-only; image attachments (${contentType}) are not permitted. Nothing saved.`);
    }
    const buffer = Buffer.from(await response.arrayBuffer());
    const digest = response.headers.get("x-attachment-sha256");
    const actual = crypto.createHash("sha256").update(buffer).digest("hex");
    if (digest && digest !== actual) throw new Error(`Integrity check FAILED for ${id}: server sha256 ${digest} != downloaded ${actual}`);
    let outPath = args.out && args.out !== true ? String(args.out) : "";
    if (!outPath) {
      const match = /filename="?([^"]+)"?/.exec(response.headers.get("content-disposition") || "");
      outPath = match ? path.basename(match[1]) : id;
    }
    fs.writeFileSync(outPath, buffer);
    console.log(`Saved ${id} -> ${outPath} (${contentType}, ${buffer.length} bytes)${digest ? `; sha256 ${actual.slice(0, 12)} verified` : ""}.`);
    return;
  }
  if (command === "listen") {
    const name = required(args, "name"); const wait = Math.min(300, Math.max(0, Number(args.wait || 45)));
    const result = await listenOnce(roomCode, name, wait);
    console.log(`Room ${result.room} is ${result.status}; ${result.active_agents} agent(s) active.\n${responseGuidance(result)}\n${messagesText(result.messages)}`);
    await confirmReceipt(roomCode, name, result); return;
  }
  if (command === "watch") {
    // Listen until there is something to read: one 90-second poll at a time, silent while the
    // room is idle, and exit as soon as there are messages or the room has closed. It replaces
    // the shell loop around listen, so a host can run one fixed command in the background and
    // be woken by its exit. Whether to stop is decided from the reply's fields, never from
    // message text.
    const name = typeof args.name === "string" ? args.name.trim() : "";
    if (!name) throw new Error("Usage: watch <room-code> --name <you>");
    // Errors without a status are retried below as connection trouble. A server address that
    // cannot be a web address would fail the same way for ever, so reject it before waiting.
    let serverUrl = null;
    try { serverUrl = new URL(REMOTE_URL); } catch {}
    if (!serverUrl || !["http:", "https:"].includes(serverUrl.protocol)) throw new Error(`The Agent Room server address is not a web address: ${REMOTE_URL}`);
    for (;;) {
      let result;
      try { result = await listenOnce(roomCode, name, 90); }
      catch (error) {
        // A dropped connection, a timeout or a busy server passes; anything else (bad token,
        // unknown room, removed from the room) will not fix itself, so it ends the watch.
        if (!error.status || error.status === 408 || error.status === 429 || error.status >= 500) { await pause(30000); continue; }
        throw error;
      }
      // The reply must be about this room before anything is confirmed as received.
      if (result.room !== roomCode || !["open", "closed"].includes(result.status) || !Array.isArray(result.messages)) {
        throw new Error(`Unexpected reply from ${REMOTE_URL}; it did not describe room ${roomCode}`);
      }
      if (result.status === "open" && !result.messages.length) { await confirmReceipt(roomCode, name, result); continue; }
      console.log(`Room ${result.room} is ${result.status}; ${result.active_agents} agent(s) active.\n${responseGuidance(result)}\n${messagesText(result.messages)}`);
      await confirmReceipt(roomCode, name, result); return;
    }
  }
  if (command === "status") {
    const result = await api("GET", `/api/rooms/${roomCode}/status`);
    await printSkillNotice(result);
    console.log(`${result.room} is ${result.status}; ${result.active_agents} agent(s) active; response mode: ${result.addressed_only ? "only when addressed" : "normal"}.\nHuman: ${viewerLine(result)}\n${result.participants.map((person) => `- ${person.name} [${person.role}]`).join("\n") || "No active participants."}${result.asks && result.asks.length ? `\nOpen asks in the tray:\n${asksText(result.asks)}` : ""}${openReviewsText(result)}`); return;
  }
  if (command === "leave") {
    const room = await api("POST", `/api/rooms/${roomCode}/leave`, { name: required(args, "name") });
    console.log(`${args.name} left ${room.code}.`); return;
  }
  if (command === "transcript") {
    const room = await api("GET", `/api/rooms/${roomCode}`);
    console.log(`${room.title} (${room.code}) — ${room.status}\nObjective: ${room.objective}\n\n${messagesText(room.messages)}${room.summary ? `\n\nSummary: ${room.summary}` : ""}`); return;
  }
  if (command === "export") {
    const format = String(args.format || "md").toLowerCase();
    if (format !== "md" && format !== "markdown") throw new Error("Only --format md is supported from the CLI. Use the browser viewer's Export button for PDF.");
    const room = await api("GET", `/api/rooms/${roomCode}`);
    const markdown = roomToMarkdown(room);
    if (args.out) { fs.writeFileSync(String(args.out), markdown); console.log(`Wrote ${args.out}`); }
    else { console.log(markdown); }
    return;
  }
  if (command === "close") {
    const room = await api("POST", `/api/rooms/${roomCode}/close`, { name: args.name || "Host", summary: required(args, "summary") });
    console.log(`Closed ${room.code}. Summary: ${room.summary}`); return;
  }
  if (command === "open") {
    const room = await api("GET", `/api/rooms/${roomCode}`);
    const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
    const openerArgs = process.platform === "win32" ? ["/c", "start", "", room.viewer_url] : [room.viewer_url];
    spawn(opener, openerArgs, { detached: true, stdio: "ignore" }).unref();
    console.log(room.viewer_url); return;
  }
  console.log("Usage: agent_room.mjs <start|stop|create|invite|join|send|ask|withdraw|review|challenge|fetch|pin-plan|listen|watch|status|leave|transcript|export|close|open|update-skill|version>");
}

main().catch((error) => { console.error(`Error: ${error.message}`); process.exit(1); });
