// Tests for numbered review rounds and structured verdicts (reviews.mjs and its routes).
// Drives a real server on a temporary data folder, and the real CLI.
//   POST /api/rooms/CODE/reviews                 start
//   POST /api/rooms/CODE/reviews/{verdict,revise,stop}
//   GET  /api/rooms/CODE/reviews                 full detail (never a held verdict)
//   POST /api/rooms/CODE/viewer/reviews/ID/{drop,extend,stop}   human only
import "./test_home.mjs";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseVerdict, ReviewError } from "./reviews.mjs";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "agent_room.mjs");
const PORT = 7389;
const SECRET_PORT = 7388;
const SECRET = "test-viewer-lane";
let home, secretHome, server, secretServer;

const call = async (method, endpoint, body, { port = PORT, headers = {} } = {}) => {
  const response = await fetch(`http://127.0.0.1:${port}${endpoint}`, {
    method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, body: await response.json() };
};
async function startServer(dir, port, extra = {}) {
  const child = spawn(process.execPath, [SCRIPT, "serve"], {
    env: { ...process.env, AGENT_ROOM_VIEWER_SECRET: "", AGENT_ROOM_HOME: dir, AGENT_ROOM_TRANSCRIPT_DIR: path.join(dir, "transcripts"), AGENT_ROOM_ATTACH_DIR: path.join(dir, "attachments"), AGENT_ROOM_PORT: String(port), AGENT_ROOM_BIND_HOST: "127.0.0.1", ...extra },
    stdio: "ignore",
  });
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    try { if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) return child; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("server did not become healthy");
}
const stopServer = (child) => new Promise((resolve) => { child.once("exit", resolve); child.kill("SIGTERM"); });
const cli = (...args) => new Promise((resolve) => {
  execFile(process.execPath, [SCRIPT, ...args], {
    env: { ...process.env, CODEX_HOME: path.join(home, "codex"), CLAUDE_HOME: path.join(home, "claude"), AGENT_ROOM_HOME: home, AGENT_ROOM_REMOTE_URL: `http://127.0.0.1:${PORT}`, AGENT_ROOM_PORT: String(PORT), AGENT_ROOM_TOKEN_FILE: path.join(home, "no-token") },
  }, (error, stdout, stderr) => resolve({ code: error ? error.code : 0, out: stdout + stderr }));
});

before(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "arh-reviews-"));
  secretHome = fs.mkdtempSync(path.join(os.tmpdir(), "arh-reviews-lane-"));
  [server, secretServer] = await Promise.all([startServer(home, PORT), startServer(secretHome, SECRET_PORT, { AGENT_ROOM_VIEWER_SECRET: SECRET })]);
});
after(() => {
  for (const child of [server, secretServer]) if (child) child.kill("SIGTERM");
  for (const dir of [home, secretHome]) try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
});

const marked = (mark) => ({ list: 1, checklist: [{ item: 1, mark, note: "Read the plan" }] });
const plain = ({ list, checklist, ...rest }) => rest; // the same verdict for a review without a checklist
const approved = (summary = "Sound.") => ({ verdict: "APPROVED", summary, coverage: ["the whole plan"], ...marked("MET") });
const revise = (evidence = "Step 3 deletes before copying") => ({ verdict: "REVISE", summary: "One problem.", coverage: ["the whole plan"], findings: [{ severity: "high", where: "step 3", evidence, fix: "Copy first" }], ...marked("NOT MET") });
const blocked = (why = "Could not open the file") => ({ verdict: "BLOCKED", summary: "Not reviewed.", limitations: [why], ...marked("CAN'T TELL") });

async function upload(code, text, options) {
  const result = await call("POST", `/api/rooms/${code}/attachments`, { name: "Astra", filename: "plan.md", content_type: "text/markdown", data_base64: Buffer.from(text).toString("base64") }, options);
  assert.equal(result.status, 201);
  return result.body.id;
}
async function setup({ reviewers = ["Sol", "Fable"], rounds, options, commit } = {}) {
  const room = (await call("POST", "/api/rooms", { title: "Reviews", name: "Astra", user_name: "T.J." }, options)).body;
  for (const name of reviewers) await call("POST", `/api/rooms/${room.code}/join`, { name }, options);
  const body = { name: "Astra", title: "Backup plan", done: ["Copies are checked before deleting"], reviewers, rounds, ...(commit ? { commit } : { attachments: [await upload(room.code, "version one", options)] }) };
  const started = await call("POST", `/api/rooms/${room.code}/reviews`, body, options);
  assert.equal(started.status, 201, JSON.stringify(started.body));
  return room.code;
}
const say = (code, name, round, verdict, options) => call("POST", `/api/rooms/${code}/reviews/verdict`, { name, round, verdict }, options);
const next = async (code, text, message = "Fixed step 3.") => call("POST", `/api/rooms/${code}/reviews/revise`, { name: "Astra", message, attachments: text ? [await upload(code, text)] : [] });
const get = async (code) => (await call("GET", `/api/rooms/${code}`)).body;
const human = (code, action, body = {}, id = 1, options) => call("POST", `/api/rooms/${code}/viewer/reviews/${id}/${action}`, body, options);

test("verdict rules: each verdict must back itself up", () => {
  assert.equal(parseVerdict({ ...plain(approved()), verdict: "approved" }).verdict, "APPROVED");
  const low = { severity: "low", where: "title", evidence: "typo", fix: "fix it" };
  assert.equal(parseVerdict({ ...plain(approved()), findings: [low] }).findings.length, 1);
  const bad = [
    [null, /JSON object/], [[], /JSON object/], [{ ...approved(), verdict: "LGTM" }, /one of APPROVED/],
    [{ ...approved(), findings: revise().findings }, /cannot carry high or medium/],
    [{ ...approved(), coverage: [] }, /needs coverage/], [{ ...revise(), coverage: undefined }, /needs coverage/],
    [{ ...revise(), findings: [] }, /at least one finding/], [{ ...blocked(), limitations: [] }, /limitations/],
    [{ ...approved(), summary: " " }, /summary is required/], [{ ...approved(), summary: 7 }, /must be text/],
    [{ ...approved(), problems: ["x"] }, /unknown field: problems/],
    [{ ...revise(), findings: [{ ...low, severity: "urgent" }] }, /severity/],
    [{ ...revise(), findings: [{ ...low, fix: "" }] }, /fix is required/],
    [{ ...revise(), findings: "step 3" }, /must be a list/],
  ];
  for (const [value, pattern] of bad) assert.throws(() => parseVerdict(value && !Array.isArray(value) ? plain(value) : value), (error) => error instanceof ReviewError && pattern.test(error.message), JSON.stringify(value));
});

test("three rounds: approvals reset, versions count up, and the result reaches the tray once", async () => {
  const code = await setup();
  await say(code, "Sol", 1, revise()); await say(code, "Fable", 1, revise("No restore test"));
  let room = await get(code);
  assert.equal(room.reviews[0].phase, "revising");
  assert.equal(room.asks.length, 0, "an unfinished review does not bother the human");
  assert.equal((await next(code, "version two")).status, 201);
  await say(code, "Sol", 2, approved()); await say(code, "Fable", 2, revise("Still no restore test"));
  await next(code, "version three");
  room = await get(code);
  assert.deepEqual(room.reviews[0].waiting, ["Sol", "Fable"], "Sol's earlier approval no longer counts");
  await say(code, "Fable", 3, approved());
  assert.equal((await get(code)).reviews[0].status, "open", "one approval is not enough");
  await say(code, "Sol", 3, approved());
  room = await get(code);
  const [review] = room.reviews;
  assert.equal(review.status, "approved");
  assert.deepEqual(review.rounds.map((r) => [r.number, r.version, r.verdicts.length]), [[1, 1, 2], [2, 2, 2], [3, 3, 2]]);
  assert.equal(new Set(review.rounds.map((r) => r.files[0].sha256)).size, 3);
  assert.equal(room.asks.length, 1);
  assert.match(room.asks[0].content, /^DECISION: "Backup plan" passed agent review in round 3\./);
  assert.match(room.asks[0].content, /not your approval/);
  assert.equal(room.asks[0].sender, "Astra");
  assert.equal(room.asks[0].attachments[0].id, review.rounds[2].files[0].id, "the approved version is attached");
  assert.equal(review.needs_human, true);
  await call("POST", `/api/rooms/${code}/asks/${room.asks[0].id}/answer`, { answer: "Approved" });
  assert.equal((await get(code)).reviews[0].needs_human, false, "the bar stops saying it is the human's turn");
  assert.equal((await say(code, "Sol", 3, revise())).status, 404, "a finished review takes no more verdicts");
});

test("a first-round verdict stays private everywhere until all are in", async () => {
  const code = await setup();
  const secret = "SECRET-EVIDENCE-42";
  const sent = await say(code, "Sol", 1, revise(secret));
  assert.equal(sent.status, 201);
  assert.doesNotMatch(JSON.stringify(sent.body), /SECRET|REVISE/);
  const page = await (await fetch(`http://127.0.0.1:${PORT}/rooms/${code}`)).text();
  const places = {
    room: await get(code), page, reviews: (await call("GET", `/api/rooms/${code}/reviews`)).body,
    status: (await call("GET", `/api/rooms/${code}/status`)).body,
    messages: (await call("GET", `/api/rooms/${code}/messages?after=0`)).body,
    listen: (await call("GET", `/api/rooms/${code}/messages?name=Fable`)).body,
    join: (await call("POST", `/api/rooms/${code}/join`, { name: "Late" })).body,
    transcript: (await cli("transcript", code)).out, export: (await cli("export", code)).out,
    review: (await cli("review", "status", code)).out,
  };
  for (const [name, value] of Object.entries(places)) assert.doesNotMatch(JSON.stringify(value), new RegExp(secret), `${name} leaked a private verdict`);
  assert.deepEqual(places.room.reviews[0].rounds[0].verdicts, [{ reviewer: "Sol", held: true }]);
  assert.ok(places.room.messages.some((m) => /1 of 2/.test(m.content)));
  assert.equal((await say(code, "Sol", 1, approved())).status, 409, "a private verdict cannot be swapped");
  await say(code, "Fable", 1, approved());
  const room = await get(code);
  assert.deepEqual(room.messages.filter((m) => m.review?.event === "verdict").map((m) => [m.sender, m.review.verdict]), [["Sol", "REVISE"], ["Fable", "APPROVED"]]);
  assert.match(JSON.stringify(room.messages), new RegExp(secret));
});

test("one reviewer has nobody to copy, so the verdict shows at once", async () => {
  const code = await setup({ reviewers: ["Sol"] });
  await say(code, "Sol", 1, revise());
  const room = await get(code);
  assert.equal(room.reviews[0].rounds[0].verdicts[0].verdict, "REVISE");
  assert.doesNotMatch(room.messages.find((m) => m.review?.event === "round").content, /again|private/);
});

test("a verdict for an old round is refused and nothing changes", async () => {
  const code = await setup();
  await say(code, "Sol", 1, revise()); await say(code, "Fable", 1, revise());
  await next(code, "version two");
  const before = await get(code);
  const stale = await say(code, "Sol", 1, approved());
  assert.equal(stale.status, 409);
  assert.match(stale.body.error, /Read version 2 .*round 2/);
  assert.equal((await say(code, "Sol", undefined, approved())).status, 400);
  assert.equal((await say(code, "Sol", 2, { verdict: "REVISE", summary: "x" })).status, 400);
  assert.deepEqual((await get(code)).messages, before.messages);
});

test("the round limit sends open problems and the author's side to the human, who can allow one more", async () => {
  const code = await setup({ reviewers: ["Sol"], rounds: 2 });
  await say(code, "Sol", 1, revise());
  await next(code, null, "Step 3 is safe because the copy is verified.");
  let room = await get(code);
  assert.equal(room.reviews[0].rounds[1].version, 1, "an unchanged file keeps its version number");
  await say(code, "Sol", 2, revise("The copy is never verified"));
  room = await get(code);
  assert.equal(room.reviews[0].status, "unresolved");
  assert.equal(room.asks.length, 1);
  assert.match(room.asks[0].content, /did not agree/);
  assert.match(room.asks[0].content, /Sol \[high\] step 3: The copy is never verified/);
  assert.match(room.asks[0].content, /Astra's side: Step 3 is safe/);
  assert.equal((await next(code, "version two")).status, 404);
  assert.equal((await human(code, "extend")).status, 200);
  room = await get(code);
  assert.deepEqual([room.reviews[0].status, room.reviews[0].limit, room.asks.length], ["open", 3, 0]);
  const woken = (await call("GET", `/api/rooms/${code}/messages?name=Astra`)).body;
  assert.ok(woken.should_respond && woken.messages.some((m) => m.kind === "human" && /One more round/.test(m.content)));
  await next(code, "version two"); await say(code, "Sol", 3, approved());
  assert.equal((await get(code)).reviews[0].status, "approved");
});

test("a blocked reviewer asks for help, and may answer again once unblocked", async () => {
  const code = await setup();
  await say(code, "Sol", 1, blocked("No access to plan.md")); await say(code, "Fable", 1, approved());
  let room = await get(code);
  assert.equal(room.reviews[0].phase, "blocked");
  assert.deepEqual(room.asks.map((a) => a.sender), ["Sol"]);
  assert.match(room.asks[0].content, /^DO THIS: Sol could not review[\s\S]*No access to plan\.md/);
  assert.equal((await say(code, "Fable", 1, revise())).status, 409, "a real verdict stands for its round");
  await say(code, "Sol", 1, approved());
  room = await get(code);
  assert.equal(room.reviews[0].status, "approved");
  assert.equal(room.asks.length, 1, "the help request is replaced by the result");
  assert.match(room.asks[0].content, /^DECISION/);
});

test("silence is never approval: only the human can drop a reviewer", async () => {
  const code = await setup();
  await say(code, "Sol", 1, approved());
  await call("POST", `/api/rooms/${code}/leave`, { name: "Fable" });
  assert.equal((await get(code)).reviews[0].phase, "reviewing");
  assert.equal((await next(code, "version two")).status, 409);
  assert.equal((await human(code, "drop", { name: "Nobody" })).status, 400);
  assert.equal((await human(code, "drop", { name: "Fable" })).status, 200);
  const [review] = (await get(code)).reviews;
  assert.deepEqual([review.status, review.reviewers, review.dropped], ["approved", ["Sol"], ["Fable"]]);
  const single = await setup({ reviewers: ["Sol"] });
  assert.equal((await human(single, "drop", { name: "Sol" })).status, 409, "the last reviewer cannot be dropped");
});

test("who may do what", async () => {
  const code = await setup();
  const post = (action, body) => call("POST", `/api/rooms/${code}/reviews${action}`, body);
  const base = { title: "x", done: ["It works"], reviewers: ["Sol"], commit: "abc123" };
  assert.equal((await say(code, "Astra", 1, approved())).status, 403, "the author is not a reviewer");
  assert.equal((await say(code, "Stranger", 1, approved())).status, 403);
  assert.equal((await post("/revise", { name: "Sol", message: "mine now" })).status, 403);
  assert.equal((await post("/stop", { name: "Sol" })).status, 403);
  assert.match((await post("", { ...base, name: "Sol", reviewers: ["sol"] })).body.error, /cannot review their own/);
  assert.match((await post("", { ...base, name: "Astra", reviewers: ["Ghost"] })).body.error, /not an agent in this room/);
  assert.match((await post("", { ...base, name: "Astra", commit: "" })).body.error, /Attach what is being reviewed/);
  assert.equal((await post("", { ...base, name: "Astra", rounds: 0 })).status, 400);
  assert.equal((await post("", { ...base, name: "Astra", rounds: 11 })).status, 400);
  assert.equal((await post("", { ...base, name: "Astra", commit: undefined, attachments: ["__proto__"] })).status, 400);
  assert.equal((await post("/unknown", { name: "Astra" })).status, 404);
  await call("POST", `/api/rooms/${code}/viewer/remove`, { name: "Sol" });
  assert.equal((await say(code, "Sol", 1, approved())).status, 403, "a removed agent has no verdict");
  assert.equal((await get(code)).reviews.length, 1);
});

test("two open reviews need an explicit number", async () => {
  const code = await setup();
  const second = await call("POST", `/api/rooms/${code}/reviews`, { name: "Sol", title: "Second", done: ["It works"], reviewers: ["Astra"], commit: "abc123" });
  assert.equal(second.body.review.id, 2);
  assert.match((await say(code, "Astra", 1, approved())).body.error, /Several reviews are open/);
  const ok = await call("POST", `/api/rooms/${code}/reviews/verdict`, { name: "Astra", review: "2", round: 1, verdict: approved() });
  assert.equal(ok.body.review.status, "approved");
});

test("simultaneous verdicts are all kept and settle exactly once", async () => {
  const names = Array.from({ length: 8 }, (_, i) => `Rev${i}`);
  const code = await setup({ reviewers: names });
  const results = await Promise.all([...names, ...names].map((name) => say(code, name, 1, approved())));
  assert.equal(results.filter((r) => r.status === 201).length, 8);
  assert.equal(results.filter((r) => [404, 409].includes(r.status)).length, 8);
  const room = await get(code);
  assert.equal(room.reviews[0].rounds[0].verdicts.length, 8);
  assert.equal(room.asks.length, 1);
  assert.equal(room.messages.filter((m) => m.review?.event === "verdict").length, 8);
});

test("a private round survives a server restart", async () => {
  const code = await setup();
  await say(code, "Sol", 1, revise("kept across restart"));
  await stopServer(server);
  server = await startServer(home, PORT);
  assert.deepEqual((await get(code)).reviews[0].rounds[0].verdicts, [{ reviewer: "Sol", held: true }]);
  await say(code, "Fable", 1, approved());
  assert.match(JSON.stringify((await get(code)).messages), /kept across restart/);
});

test("closing the room or stopping a review records verdicts already given", async () => {
  for (const finish of [
    (code) => call("POST", `/api/rooms/${code}/close`, { name: "Astra", summary: "done" }),
    (code) => call("POST", `/api/rooms/${code}/reviews/stop`, { name: "Astra" }),
    (code) => human(code, "stop"),
  ]) {
    const code = await setup();
    await say(code, "Sol", 1, revise("on the record"));
    assert.equal((await finish(code)).status < 300, true);
    const room = await get(code);
    assert.equal(room.reviews[0].status, "stopped");
    assert.match(JSON.stringify(room.messages), /on the record/);
    assert.equal(room.messages.at(-1).kind === "summary" || room.status === "open", true, "the closing summary stays last");
  }
});

test("clients that know nothing about reviews still see and wake on them", async () => {
  const code = await setup();
  await call("POST", `/api/rooms/${code}/mode`, { addressed_only: true });
  const listen = async (name) => (await call("GET", `/api/rooms/${code}/messages?name=${name}`)).body;
  await listen("Sol"); await listen("Fable"); await listen("Astra");
  await say(code, "Sol", 1, revise()); await say(code, "Fable", 1, revise());
  const author = await listen("Astra");
  assert.equal(author.should_respond, true, "verdicts name the author, so they wake it in addressed-only mode");
  assert.ok(author.messages.filter((m) => m.kind === "agent").every((m) => m.content.startsWith("REVISE, 1 problem")));
  await next(code, "version two");
  const reviewer = await listen("Sol");
  assert.equal(reviewer.should_respond, true);
  assert.match(reviewer.messages.at(-1).content, /round 2 of 3, version 2/);
  assert.equal(reviewer.messages.at(-1).attachments.length, 1);
});

test("review text cannot raise a tray entry by itself or be cut off silently", async () => {
  const code = await setup({ reviewers: ["Sol"] });
  const long = { ...revise(), findings: Array.from({ length: 8 }, () => ({ ...revise().findings[0], evidence: "x".repeat(3900) })) };
  const refused = await say(code, "Sol", 1, long);
  assert.equal(refused.status, 400);
  assert.match(refused.body.error, /too long/);
  await say(code, "Sol", 1, revise("@T.J. look here"));
  assert.equal((await get(code)).asks.length, 0);
});

test("with a viewer secret, agents cannot use the human's review controls or name", async () => {
  const agent = { port: SECRET_PORT };
  const person = { port: SECRET_PORT, headers: { "x-agent-room-viewer": SECRET } };
  const code = await setup({ options: agent });
  for (const action of ["drop", "extend", "stop"]) assert.equal((await human(code, action, { name: "Sol" }, 1, agent)).status, 403);
  assert.equal((await say(code, "T.J.", 1, approved(), agent)).status, 403);
  assert.equal((await human(code, "drop", { name: "Sol" }, 1, person)).status, 200);
});

test("CLI: start, private verdict, revise, status and join", async () => {
  const file = (name, text) => { const target = path.join(home, name); fs.writeFileSync(target, text); return target; };
  const room = (await call("POST", "/api/rooms", { title: "CLI", name: "Astra" })).body;
  for (const name of ["Sol", "Lord Vader"]) await call("POST", `/api/rooms/${room.code}/join`, { name });
  const missing = await cli("review", "start", room.code, "--name", "Astra", "--title", "Plan", "--reviewers", "Sol", "--done", "Safe");
  assert.equal(missing.code, 1); assert.match(missing.out, /--attach.*--commit/);
  const started = await cli("review", "start", room.code, "--name", "Astra", "--title", "Plan", "--reviewers", "Sol, Lord Vader", "--done", "Safe", "--attach", file("plan.md", "one"));
  assert.equal(started.code, 0, started.out); assert.match(started.out, /Round 1 of 3; waiting for verdicts from Sol and Lord Vader/);
  const verdictFile = file("verdict.json", "\uFEFF" + JSON.stringify(revise()));
  const first = await cli("review", "verdict", room.code, "--name", "Sol", "--round", "1", "--file", verdictFile);
  assert.equal(first.code, 0, first.out); assert.match(first.out, /Sol answered \(private\)/);
  const broken = await cli("review", "verdict", room.code, "--name", "Lord Vader", "--round", "1", "--file", file("bad.json", "{nope"));
  assert.equal(broken.code, 1); assert.match(broken.out, /not valid UTF-8 JSON/);
  await cli("review", "verdict", room.code, "--name", "Lord Vader", "--round", "1", "--file", verdictFile);
  const revised = await cli("review", "revise", room.code, "--name", "Astra", "--message", "Fixed", "--attach", file("plan.md", "two"));
  assert.match(revised.out, /Round 2, version 2/);
  assert.match((await cli("review", "status", room.code)).out, /Round 1, version 1, message #\d+: Sol REVISE \(1\), Lord Vader REVISE \(1\)/);
  assert.match((await cli("join", room.code, "--name", "Late")).out, /Open reviews:\nReview 1: "Plan"/);
  const ok = file("ok.json", JSON.stringify(approved()));
  await cli("review", "verdict", room.code, "--name", "Sol", "--round", "2", "--file", ok);
  assert.match((await cli("review", "verdict", room.code, "--name", "Lord Vader", "--round", "2", "--file", ok)).out, /Needs-you tray. Do not ask again/);
  assert.equal((await cli("review", "nonsense", room.code)).code, 1);
});
