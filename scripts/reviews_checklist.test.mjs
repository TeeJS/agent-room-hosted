// Tests for the "done means" checklist on reviews: marks, added items, the author's
// removals, the human's controls, and reviews that started before checklists.
//   POST /api/rooms/CODE/viewer/reviews/ID/{item-add,item-edit,item-remove,item-restore}   human only
import "./test_home.mjs";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "agent_room.mjs");
const PORT = 7385, SECRET_PORT = 7384, SECRET = "test-viewer-lane";
let home, secretHome, server, secretServer;

const call = async (method, endpoint, body, { port = PORT, headers = {} } = {}) => {
  const response = await fetch(`http://127.0.0.1:${port}${endpoint}`, { method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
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
  home = fs.mkdtempSync(path.join(os.tmpdir(), "arh-checklist-"));
  secretHome = fs.mkdtempSync(path.join(os.tmpdir(), "arh-checklist-lane-"));
  [server, secretServer] = await Promise.all([startServer(home, PORT), startServer(secretHome, SECRET_PORT, { AGENT_ROOM_VIEWER_SECRET: SECRET })]);
});
after(() => {
  for (const child of [server, secretServer]) if (child) child.kill("SIGTERM");
  for (const dir of [home, secretHome]) try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
});

const DONE = ["Copies are checked", "Alerts name an owner", "Every step can be undone"];
const NAMES = { M: "MET", N: "NOT MET", C: "CAN'T TELL" };
// marks: { 1: "M", 2: "N" }; the verdict follows from the marks unless given.
function verdict(marks, { list = 1, ...rest } = {}) {
  const values = Object.values(marks);
  const kind = values.includes("N") || rest.add_items ? "REVISE" : values.includes("C") ? "BLOCKED" : "APPROVED";
  return { verdict: kind, summary: "Read it.", coverage: ["everything"], list, checklist: Object.entries(marks).map(([item, mark]) => ({ item: Number(item), mark: NAMES[mark], note: `note on ${item}` })), ...rest };
}
const ALL = { 1: "M", 2: "M", 3: "M" };
async function setup({ reviewers = ["Sol", "Fable"], done = DONE, rounds, options } = {}) {
  const room = (await call("POST", "/api/rooms", { title: "Checklist", name: "Astra", user_name: "T.J." }, options)).body;
  for (const name of reviewers) await call("POST", `/api/rooms/${room.code}/join`, { name }, options);
  const started = await call("POST", `/api/rooms/${room.code}/reviews`, { name: "Astra", title: "Backup plan", reviewers, rounds, done, commit: "one" }, options);
  assert.equal(started.status, 201, JSON.stringify(started.body));
  return room.code;
}
const say = (code, name, round, value, options) => call("POST", `/api/rooms/${code}/reviews/verdict`, { name, round, verdict: value }, options);
const revise = (code, remove, commit = `c${Math.random()}`) => call("POST", `/api/rooms/${code}/reviews/revise`, { name: "Astra", message: "Next.", commit, remove });
const get = async (code) => (await call("GET", `/api/rooms/${code}`)).body;
const review = async (code) => (await get(code)).reviews[0];
const human = (code, action, body = {}, options) => call("POST", `/api/rooms/${code}/viewer/reviews/1/${action}`, body, options);
const ok = (result) => { assert.ok(result.status < 300, JSON.stringify(result.body)); return result.body; };

test("a review cannot start without a sound checklist", async () => {
  const room = (await call("POST", "/api/rooms", { title: "x", name: "Astra" })).body;
  await call("POST", `/api/rooms/${room.code}/join`, { name: "Sol" });
  const start = (done) => call("POST", `/api/rooms/${room.code}/reviews`, { name: "Astra", title: "x", reviewers: ["Sol"], commit: "c", done });
  for (const [done, pattern] of [[undefined, /installer for Agent Room 0\.21\.0/], [[], /needs a checklist/], ["one", /needs a checklist/], [Array(13).fill("x"), /at most 12/], [["a", " "], /item 2 is required/], [["Same", "same"], /twice/], [["x".repeat(301)], /too long/], [[7], /must be text/]]) {
    const result = await start(done);
    assert.equal(result.status, 400); assert.match(result.body.error, pattern);
  }
  assert.equal((await get(room.code)).reviews.length, 0);
  assert.equal((await start(["one\nline"])).body.review.checklist[0].text, "one line");
});

test("every item needs a mark and a reason, and the verdict must fit the marks", async () => {
  const code = await setup({ reviewers: ["Sol"] });
  const before = await get(code);
  const good = verdict(ALL);
  const cases = [
    [{ ...good, checklist: undefined }, /Mark every checklist item/], [verdict({ 1: "M", 3: "M" }), /Missing: 2/],
    [{ ...good, list: undefined }, /which checklist version/], [verdict({ ...ALL, 9: "M" }), /no item 9/],
    [{ ...good, checklist: [...good.checklist, good.checklist[0]] }, /marked twice/],
    [{ ...good, checklist: good.checklist.map((entry) => ({ ...entry, note: "" })) }, /note is required/],
    [{ ...good, checklist: good.checklist.map((entry) => ({ ...entry, mark: "YES" })) }, /mark must be/],
    [verdict({ ...ALL, 2: "N" }, { verdict: "APPROVED" }), /must be REVISE/], [verdict({ ...ALL, 2: "N" }, { verdict: "BLOCKED" }), /must be REVISE/],
    [verdict({ ...ALL, 2: "C" }, { verdict: "APPROVED" }), /needs every item MET/],
    [verdict(ALL, { verdict: "REVISE" }), /at least one finding/], [verdict(ALL, { verdict: "APPROVED", add_items: ["More"] }), /needs a REVISE/],
    [verdict(ALL, { add_items: Array(10).fill("x") }), /room for 9 more/],
  ];
  for (const [value, pattern] of cases) {
    const result = await say(code, "Sol", 1, value);
    assert.equal(result.status, 400, JSON.stringify(value)); assert.match(result.body.error, pattern);
  }
  assert.deepEqual((await get(code)).messages, before.messages, "a refused verdict changes nothing");
  assert.match((await say(code, "Sol", 1, { ...good, checklist: undefined })).body.error, /2\. Alerts name an owner[\s\S]*"mark"/, "the refusal says what to send");
  const loose = verdict(ALL); loose.checklist[0].mark = "met"; loose.checklist[1].mark = "Met "; loose.list = "1";
  ok(await say(code, "Sol", 1, loose));
  const room = await get(code);
  assert.equal(room.reviews[0].status, "approved");
  assert.match(room.asks[0].content, /Checklist: all 3 met/);
  const other = await setup({ reviewers: ["Sol"] });
  const typed = verdict({ 1: "C", 2: "M", 3: "M" }); typed.checklist[0].mark = "can\u2019t_tell";
  ok(await say(other, "Sol", 1, typed));
  assert.equal((await review(other)).phase, "blocked");
  assert.match((await get(other)).asks[0].content, /Can't tell whether "Copies are checked": note on 1/);
});

test("items added in a private round stay hidden, then count from the next round", async () => {
  const code = await setup();
  ok(await say(code, "Sol", 1, verdict(ALL, { add_items: ["SECRET restore test"] })));
  const page = await (await fetch(`http://127.0.0.1:${PORT}/rooms/${code}`)).text();
  for (const place of [await get(code), page, (await call("GET", `/api/rooms/${code}/reviews`)).body, (await cli("review", "status", code)).out]) assert.doesNotMatch(JSON.stringify(place), /SECRET|note on/);
  assert.deepEqual((await review(code)).rounds[0].marks, []);
  ok(await say(code, "Fable", 1, verdict({ ...ALL, 3: "N" }, { add_items: ["secret RESTORE test"] })));
  let now = await review(code);
  assert.deepEqual(now.checklist.slice(3).map((item) => [item.id, item.by, item.since]), [[4, "Sol", 2]], "the same item from two reviewers is added once");
  assert.deepEqual(now.rounds[0].marks.map((entry) => entry.mark), ["MET", "MET", "NOT MET"]);
  assert.deepEqual([now.items, now.met], [3, 2]);
  ok(await revise(code));
  now = await review(code);
  assert.deepEqual([now.items, now.met, now.list_version], [4, 0, 2]);
  assert.match((await get(code)).messages.at(-1).content, /checklist version 2\):[\s\S]*4\. SECRET restore test \(added by Sol\)/);
  assert.equal((await say(code, "Sol", 2, verdict(ALL, { list: 2 }))).status, 400, "the new item cannot be skipped");
  ok(await say(code, "Sol", 2, verdict({ ...ALL, 4: "M" }, { list: 2 })));
  ok(await say(code, "Fable", 2, verdict({ ...ALL, 4: "M" }, { list: 2 })));
  assert.equal((await review(code)).status, "approved");
});

test("private additions that overfill the list are named, not dropped quietly", async () => {
  const code = await setup({ done: Array.from({ length: 11 }, (_, i) => `Item ${i}`) });
  const marks = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [i + 1, "M"]));
  ok(await say(code, "Sol", 1, verdict(marks, { add_items: ["From Sol"] }))); ok(await say(code, "Fable", 1, verdict(marks, { add_items: ["From Fable"] })));
  const room = await get(code);
  assert.equal(room.reviews[0].checklist.length, 12);
  assert.ok(room.messages.some((m) => m.kind === "system" && /full \(12 items\)\. Not added for Fable: "From Fable"/.test(m.content)));
  assert.equal((await human(code, "item-add", { text: "One more" })).status, 409);
});

test("the author removes items with a reason; the human hears at the end and can put them back", async () => {
  const code = await setup({ reviewers: ["Sol"] });
  ok(await say(code, "Sol", 1, verdict({ ...ALL, 3: "N" })));
  assert.match((await revise(code, [{ item: 3 }])).body.error, /reason for removing item 3 is required/);
  assert.match((await revise(code, [1, 2, 3].map((item) => ({ item, reason: "no" })))).body.error, /at least one item/);
  assert.match((await revise(code, [{ item: 3, reason: "a" }, { item: 3, reason: "b" }])).body.error, /twice/);
  assert.equal((await revise(code, [{ item: 8, reason: "a" }])).status, 400);
  ok(await revise(code, [{ item: 3, reason: "Step 4 wipes the drive" }]));
  let room = await get(code);
  assert.equal(room.asks.length, 0, "no interruption before the end");
  assert.match(room.messages.at(-1).content, /Removed by Astra: "Every step can be undone" Reason: Step 4 wipes the drive/);
  ok(await say(code, "Sol", 2, verdict({ 1: "M", 2: "M" }, { list: 2 })));
  room = await get(code);
  assert.equal(room.reviews[0].status, "approved");
  assert.match(room.asks[0].content, /Astra removed 1 checklist item[\s\S]*"Every step can be undone" Reason: Step 4 wipes the drive/);

  // Putting it back after approval reopens the review for one more round.
  ok(await human(code, "item-restore", { item: 3 }));
  room = await get(code);
  const [now] = room.reviews;
  assert.deepEqual([now.status, now.phase, now.round, now.limit, now.items, now.rounds[2].version], ["open", "reviewing", 3, 3, 3, 2]);
  assert.equal(room.asks.length, 0, "the old result is no longer waiting for an answer");
  assert.deepEqual([room.messages.at(-1).kind, room.messages.at(-1).sender], ["human", "T.J."]);
  const woken = (await call("GET", `/api/rooms/${code}/messages?name=Sol`)).body;
  assert.equal(woken.should_respond, true);
  ok(await say(code, "Sol", 3, verdict({ ...ALL, 3: "N" }, { list: 3 })));
  room = await get(code);
  assert.equal(room.reviews[0].status, "unresolved", "one more round, then it is the human's call");
  assert.match(room.asks[0].content, /Checklist items not met:\n- Every step can be undone \(Sol, NOT MET: note on 3\)/);
  assert.doesNotMatch(room.asks[0].content, /Astra removed|Still open/);
  ok(await human(code, "extend"));
  assert.equal((await revise(code, [{ item: 3, reason: "again" }])).status, 403, "the author cannot remove what the human put back");
});

test("approval at the round limit can still be reopened once", async () => {
  const code = await setup({ reviewers: ["Sol"], rounds: 1 });
  ok(await say(code, "Sol", 1, verdict(ALL)));
  ok(await human(code, "item-add", { text: "A restore was tested" }));
  const now = await review(code);
  assert.deepEqual([now.status, now.round, now.limit, now.items], ["open", 2, 2, 4]);
});

test("the human's changes mid-round count at once and earlier answers are asked for again", async () => {
  const code = await setup();
  ok(await say(code, "Sol", 1, verdict(ALL)));
  ok(await human(code, "item-edit", { item: 2, text: "Alerts reach T.J. by phone" }));
  let room = await get(code);
  assert.deepEqual(room.reviews[0].waiting, ["Sol", "Fable"]);
  assert.match(room.messages.at(-1).content, /@Sol @Fable I changed item 2[\s\S]*Sol: please answer round 1 again/);
  const stale = await say(code, "Sol", 1, verdict(ALL));
  assert.equal(stale.status, 409); assert.match(stale.body.error, /changed after version 1[\s\S]*Alerts reach T\.J\. by phone/);
  ok(await say(code, "Sol", 1, verdict(ALL, { list: 2 })));
  ok(await human(code, "item-remove", { item: 1 }));
  assert.deepEqual((await review(code)).waiting, ["Fable"], "a removal asks nobody to start over");
  ok(await say(code, "Fable", 1, verdict({ 2: "M", 3: "M" }, { list: 2 })));
  room = await get(code);
  assert.deepEqual([room.reviews[0].status, room.reviews[0].items, room.reviews[0].met], ["approved", 2, 2]);
  assert.doesNotMatch(room.asks[0].content, /removed/, "the human is not told about their own removal");
});

test("a reviewer's new item goes away with the answer it came with, unless the human edited it", async () => {
  const code = await setup({ reviewers: ["Sol", "Fable"] });
  for (const name of ["Sol", "Fable"]) ok(await say(code, name, 1, verdict({ ...ALL, 1: "N" })));
  ok(await revise(code));
  ok(await say(code, "Sol", 2, verdict(ALL, { add_items: ["Pending"] })));
  assert.equal((await review(code)).checklist.length, 4);
  ok(await human(code, "item-add", { text: "From T.J." }));
  let now = await review(code);
  assert.deepEqual(now.checklist.map((item) => item.text), [...DONE, "From T.J."]);
  const id = now.checklist[3].id;
  ok(await say(code, "Sol", 2, verdict({ ...ALL, [id]: "M" }, { list: now.list_version, add_items: ["Pending"] })));
  now = await review(code);
  ok(await human(code, "item-edit", { item: now.checklist[4].id, text: "Pending, reworded" }));
  now = await review(code);
  assert.deepEqual([now.checklist[4].since, now.items, now.waiting], [2, 5, ["Sol", "Fable"]], "the human's version counts in this round");
});

test("between rounds, a change waits for the next version", async () => {
  const code = await setup({ reviewers: ["Sol"] });
  ok(await say(code, "Sol", 1, verdict({ ...ALL, 1: "N" })));
  ok(await human(code, "item-edit", { item: 1, text: "Copies are compared by checksum" }));
  const now = await review(code);
  assert.deepEqual([now.phase, now.round, now.rounds[0].marks[0]], ["revising", 1, { item: 1, mark: "NOT MET", old: true }]);
  assert.match((await get(code)).messages.at(-1).content, /@Astra I changed item 1[\s\S]*from the next round/);
  assert.equal((await revise(code, [{ item: 1, reason: "no" }])).status, 403);
  ok(await revise(code));
  ok(await say(code, "Sol", 2, verdict(ALL, { list: 2 })));
  assert.equal((await review(code)).status, "approved");
});

test("removing the item that blocked a reviewer lets them answer again", async () => {
  const code = await setup({ reviewers: ["Sol"] });
  ok(await say(code, "Sol", 1, verdict({ ...ALL, 2: "C" })));
  ok(await human(code, "item-remove", { item: 2 }));
  assert.match((await get(code)).messages.at(-1).content, /@Sol You may answer round 1 again/);
  ok(await say(code, "Sol", 1, verdict({ 1: "M", 3: "M" })));
  const room = await get(code);
  assert.equal(room.reviews[0].status, "approved"); assert.equal(room.asks.length, 1);
});

test("what the human's controls refuse", async () => {
  const code = await setup({ reviewers: ["Sol"], done: ["Only one"] });
  const before = await get(code);
  for (const [action, body, status] of [["item-remove", { item: 1 }, 409], ["item-restore", { item: 1 }, 409], ["item-edit", { item: 1, text: "Only one" }, 400], ["item-edit", { item: 1, text: " " }, 400], ["item-edit", { item: 5, text: "x" }, 404], ["item-add", {}, 400], ["item-add", { text: "only ONE" }, 409], ["item-nope", {}, 404]]) {
    assert.equal((await human(code, action, body)).status, status, `${action} ${JSON.stringify(body)}`);
  }
  assert.deepEqual((await get(code)).messages, before.messages);
  ok(await human(code, "stop"));
  assert.equal((await human(code, "item-add", { text: "Late" })).status, 409);
  const agent = { port: SECRET_PORT };
  const guarded = await setup({ options: agent });
  for (const action of ["item-add", "item-edit", "item-remove", "item-restore"]) assert.equal((await human(guarded, action, { item: 1, text: "x" }, agent)).status, 403);
  ok(await human(guarded, "item-edit", { item: 1, text: "x" }, { port: SECRET_PORT, headers: { "x-agent-room-viewer": SECRET } }));
});

test("two verdicts and a change at the same moment never approve an old list", async () => {
  for (let i = 0; i < 8; i++) {
    const code = await setup();
    await Promise.all([say(code, "Sol", 1, verdict(ALL)), human(code, "item-edit", { item: 1, text: "New wording" }), say(code, "Fable", 1, verdict(ALL))]);
    const now = await review(code);
    assert.equal(now.status, "open");
    assert.equal(now.met, 0);
    assert.equal(now.checklist[0].text, "New wording");
  }
});

test("marks survive a restart, and a review from before checklists finishes under the old rules", async () => {
  const kept = await setup(), old = await setup({ reviewers: ["Sol"] });
  ok(await say(kept, "Sol", 1, verdict({ ...ALL, 1: "N" }, { add_items: ["Kept"] })));
  await stopServer(server);
  const file = fs.readdirSync(home).map((name) => path.join(home, name)).find((name) => name.endsWith(".json") && fs.readFileSync(name, "utf8").includes(old));
  const state = JSON.parse(fs.readFileSync(file, "utf8"));
  delete state.rooms[old].reviews[0].checklist; delete state.rooms[old].reviews[0].list_version;
  fs.writeFileSync(file, JSON.stringify(state));
  server = await startServer(home, PORT);
  ok(await say(kept, "Fable", 1, verdict(ALL)));
  assert.equal((await review(kept)).checklist[3].text, "Kept");
  const plain = { verdict: "REVISE", summary: "x", coverage: ["all"], findings: [{ severity: "high", where: "a", evidence: "b", fix: "c" }] };
  assert.match((await say(old, "Sol", 1, verdict(ALL))).body.error, /unknown fields/);
  ok(await say(old, "Sol", 1, plain));
  assert.equal((await human(old, "item-add", { text: "x" })).status, 409);
  ok(await revise(old));
  assert.doesNotMatch((await get(old)).messages.at(-1).content, /checklist/i);
  ok(await say(old, "Sol", 2, { verdict: "APPROVED", summary: "x", coverage: ["all"] }));
  assert.equal((await review(old)).status, "approved");
  assert.doesNotMatch((await get(old)).asks[0].content, /Checklist/);
  assert.match((await cli("review", "status", old)).out, /every reviewer approved/);
});

test("the largest result still fits one room message", async () => {
  const long = (n) => String(n).padEnd(300, "x");
  const code = await setup({ reviewers: ["Sol"], rounds: 2, done: Array.from({ length: 12 }, (_, i) => long(i)) });
  const marks = (from, to) => Object.fromEntries(Array.from({ length: to - from + 1 }, (_, i) => [from + i, "N"]));
  const big = (value) => ({ ...value, checklist: value.checklist.map((entry) => ({ ...entry, note: "n".repeat(400) })), findings: Array.from({ length: 12 }, () => ({ severity: "high", where: "w".repeat(300), evidence: "e".repeat(400), fix: "f" })) });
  ok(await say(code, "Sol", 1, big(verdict(marks(1, 12)))));
  ok(await revise(code, Array.from({ length: 6 }, (_, i) => ({ item: i + 1, reason: "r".repeat(500) }))));
  ok(await say(code, "Sol", 2, big(verdict(marks(7, 12), { list: 2 }))));
  const [ask] = (await get(code)).asks;
  assert.ok(ask.content.length < 20000);
  assert.match(ask.content, /or reply with your decision\.$/);
});

test("CLI: start with --done, revise with --remove, status", async () => {
  const room = (await call("POST", "/api/rooms", { title: "CLI", name: "Astra" })).body;
  await call("POST", `/api/rooms/${room.code}/join`, { name: "Sol" });
  const base = ["review", "start", room.code, "--name", "Astra", "--title", "Plan", "--reviewers", "Sol", "--commit", "abc"];
  const missing = await cli(...base);
  assert.equal(missing.code, 1); assert.match(missing.out, /--done/);
  const started = await cli(...base, "--done", "Copies are checked", "--done", "Steps can be undone");
  assert.equal(started.code, 0, started.out); assert.match(started.out, /0 of 2 met[\s\S]*2\. Steps can be undone: not marked yet/);
  const file = path.join(home, "marks.json");
  fs.writeFileSync(file, JSON.stringify(verdict({ 1: "M", 2: "N" })));
  assert.equal((await cli("review", "verdict", room.code, "--name", "Sol", "--round", "1", "--file", file)).code, 0);
  assert.match((await cli("review", "revise", room.code, "--name", "Astra", "--message", "x", "--remove", "2")).out, /Write --remove as/);
  const revised = await cli("review", "revise", room.code, "--name", "Astra", "--message", "x", "--remove", "2: The drive is wiped: by design");
  assert.match(revised.out, /2\. Steps can be undone: removed by Astra \(The drive is wiped: by design\)/);
  assert.match((await cli("export", room.code)).out, /2\. NOT MET: Steps can be undone/);
});
