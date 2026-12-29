// Tests for "Challenge this": the human asks one agent to test another agent's claim.
//   POST /api/rooms/CODE/viewer/challenges            {message_id, agent, claim?}   human only
//   POST /api/rooms/CODE/viewer/challenges/ID/cancel                                human only
//   POST /api/rooms/CODE/challenges/answer            {name, challenge, verdict, evidence}
import "./test_home.mjs";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "agent_room.mjs");
const PORT = 7387;
const SECRET_PORT = 7386;
const SECRET = "test-viewer-lane";
let home, secretHome, servers = [];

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
  servers.push(child);
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    try { if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("server did not become healthy");
}
const cli = (...args) => new Promise((resolve) => {
  execFile(process.execPath, [SCRIPT, ...args], {
    env: { ...process.env, CODEX_HOME: path.join(home, "codex"), CLAUDE_HOME: path.join(home, "claude"), AGENT_ROOM_HOME: home, AGENT_ROOM_REMOTE_URL: `http://127.0.0.1:${PORT}`, AGENT_ROOM_PORT: String(PORT), AGENT_ROOM_TOKEN_FILE: path.join(home, "no-token") },
  }, (error, stdout, stderr) => resolve({ code: error ? error.code : 0, out: stdout + stderr }));
});

before(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "arh-challenge-"));
  secretHome = fs.mkdtempSync(path.join(os.tmpdir(), "arh-challenge-lane-"));
  await Promise.all([startServer(home, PORT), startServer(secretHome, SECRET_PORT, { AGENT_ROOM_VIEWER_SECRET: SECRET })]);
});
after(() => {
  for (const child of servers) child.kill("SIGTERM");
  for (const dir of [home, secretHome]) try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
});

async function setup(options) {
  const code = (await call("POST", "/api/rooms", { title: "Challenge", name: "Astra", user_name: "T.J." }, options)).body.code;
  for (const name of ["Sol", "Fable"]) await call("POST", `/api/rooms/${code}/join`, { name }, options);
  const sent = await call("POST", `/api/rooms/${code}/messages`, { name: "Astra", message: "The backup is verified before the old copy is deleted.", content: "The backup is verified before the old copy is deleted." }, options);
  assert.ok(sent.status < 300, JSON.stringify(sent.body));
  const room = await get(code, options);
  return { code, id: room.messages.findLast((m) => m.sender === "Astra" && m.kind === "agent").id };
}
const get = async (code, options) => (await call("GET", `/api/rooms/${code}`, undefined, options)).body;
const challenge = (code, body, options) => call("POST", `/api/rooms/${code}/viewer/challenges`, body, options);
const cancel = (code, id, options) => call("POST", `/api/rooms/${code}/viewer/challenges/${id}/cancel`, {}, options);
const answer = (code, body, options) => call("POST", `/api/rooms/${code}/challenges/answer`, { name: "Sol", challenge: 1, verdict: "HOLDS", evidence: "Line 51 checks it.", ...body }, options);

test("a challenge asks the chosen agent, and the verdict lands on the original message", async () => {
  const { code, id } = await setup();
  const started = await challenge(code, { message_id: id, agent: "sol" });
  assert.equal(started.status, 201, JSON.stringify(started.body));
  let room = await get(code);
  const request = room.messages.at(-1);
  assert.deepEqual([request.kind, request.sender, request.challenge], ["human", "T.J.", { id: 1, event: "request" }]);
  assert.match(request.content, /^@Sol Please test this claim by Astra/);
  assert.match(request.content, /> The backup is verified before/);
  const done = await answer(code, { verdict: "does-not-hold", evidence: "Line 42 deletes first." });
  assert.equal(done.status, 201);
  room = await get(code);
  const [item] = room.challenges;
  assert.deepEqual([item.status, item.verdict, item.message_id, item.answer_message_id], ["answered", "DOES NOT HOLD", id, room.messages.at(-1).id]);
  assert.match(room.messages.at(-1).content, /^DOES NOT HOLD: message #\d+ by Astra \(challenge 1\)\n\nLine 42 deletes first\.$/);
  assert.equal(room.asks.length, 0);
  assert.equal((await answer(code, {})).status, 409, "one answer per challenge");
});

test("the chosen agent and then the author are woken in addressed-only mode; bystanders are not", async () => {
  const { code, id } = await setup();
  await call("POST", `/api/rooms/${code}/mode`, { addressed_only: true });
  const listen = async (name) => (await call("GET", `/api/rooms/${code}/messages?name=${name}`)).body;
  for (const name of ["Astra", "Sol", "Fable"]) await listen(name);
  await challenge(code, { message_id: id, agent: "Sol" });
  assert.equal((await listen("Sol")).should_respond, true);
  assert.equal((await listen("Fable")).should_respond, false);
  await listen("Astra");
  await answer(code, {});
  assert.equal((await listen("Astra")).should_respond, true);
  assert.equal((await listen("Fable")).should_respond, false);
});

test("a selected claim is quoted instead of the whole message", async () => {
  const { code, id } = await setup();
  await challenge(code, { message_id: id, agent: "Sol", claim: "is verified\nbefore" });
  const request = (await get(code)).messages.at(-1).content;
  assert.match(request, /> is verified\n> before\n/);
  assert.doesNotMatch(request, /old copy/);
});

test("what is refused, and refusals change nothing", async () => {
  const { code, id } = await setup();
  assert.match((await challenge(code, { message_id: id, agent: "Astra" })).body.error, /wrote that message/);
  assert.match((await challenge(code, { message_id: id, agent: "Ghost" })).body.error, /not an agent/);
  assert.match((await challenge(code, { message_id: id, agent: "T.J." })).body.error, /not an agent/);
  assert.equal((await challenge(code, { message_id: 9999, agent: "Sol" })).status, 404);
  assert.equal((await challenge(code, { message_id: 1, agent: "Sol" })).status, 400, "system messages carry no claim");
  assert.equal((await challenge(code, { message_id: id, agent: "Sol", claim: "x".repeat(2001) })).status, 400);
  assert.equal((await get(code)).challenges.length, 0);
  await challenge(code, { message_id: id, agent: "Sol" });
  assert.equal((await challenge(code, { message_id: id, agent: "Sol" })).status, 409, "no duplicate");
  assert.equal((await challenge(code, { message_id: id, agent: "Fable" })).status, 201, "a second agent may test it too");
  const before = (await get(code)).messages.length;
  assert.equal((await answer(code, { name: "Fable" })).status, 403);
  assert.equal((await answer(code, { name: "Stranger" })).status, 403);
  assert.equal((await answer(code, { verdict: "maybe" })).status, 400);
  assert.equal((await answer(code, { evidence: "  " })).status, 400);
  assert.equal((await answer(code, { evidence: "x".repeat(8001) })).status, 400);
  assert.equal((await answer(code, { challenge: undefined })).status, 400);
  assert.equal((await answer(code, { challenge: 7 })).status, 404);
  assert.equal((await get(code)).messages.length, before);
});

test("cancel, closing the room and removal end a challenge", async () => {
  const first = await setup();
  await challenge(first.code, { message_id: first.id, agent: "Sol" });
  assert.equal((await cancel(first.code, 1)).status, 200);
  assert.equal((await cancel(first.code, 1)).status, 409);
  assert.equal((await answer(first.code, {})).status, 409);
  const second = await setup();
  await challenge(second.code, { message_id: second.id, agent: "Sol" });
  await call("POST", `/api/rooms/${second.code}/viewer/remove`, { name: "Sol" });
  assert.equal((await answer(second.code, {})).status, 403);
  await call("POST", `/api/rooms/${second.code}/close`, { name: "Astra", summary: "done" });
  assert.equal((await get(second.code)).challenges[0].status, "canceled");
});

test("simultaneous answers: one is kept", async () => {
  const { code, id } = await setup();
  await challenge(code, { message_id: id, agent: "Sol" });
  const results = await Promise.all(Array.from({ length: 6 }, () => answer(code, {})));
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 409, 409, 409, 409, 409]);
  assert.equal((await get(code)).messages.filter((m) => m.challenge?.event === "answer").length, 1);
});

test("with a viewer secret, agents cannot start or cancel a challenge", async () => {
  const agent = { port: SECRET_PORT };
  const person = { port: SECRET_PORT, headers: { "x-agent-room-viewer": SECRET } };
  const { code, id } = await setup(agent);
  assert.equal((await challenge(code, { message_id: id, agent: "Sol" }, agent)).status, 403);
  assert.equal((await challenge(code, { message_id: id, agent: "Sol" }, person)).status, 201);
  assert.equal((await cancel(code, 1, agent)).status, 403);
  assert.equal((await answer(code, { name: "T.J." }, agent)).status, 403);
  assert.equal((await answer(code, {}, agent)).status, 201);
});

test("CLI: status, join, and answers from text or a file", async () => {
  const { code, id } = await setup();
  assert.match((await cli("challenge", "status", code)).out, /No challenges/);
  await challenge(code, { message_id: id, agent: "Sol" });
  await challenge(code, { message_id: id, agent: "Fable" });
  assert.match((await cli("join", code, "--name", "Late")).out, /Open challenges:\nChallenge 1: Sol tests message #\d+ by Astra: waiting/);
  const said = await cli("challenge", "answer", code, "--name", "Sol", "--challenge", "1", "--verdict", "DOES NOT HOLD", "--evidence", "Line 42.");
  assert.equal(said.code, 0, said.out);
  assert.match(said.out, /DOES NOT HOLD \(message #\d+\)/);
  const file = path.join(home, "evidence.txt");
  fs.writeFileSync(file, "\uFEFFLong evidence");
  assert.equal((await cli("challenge", "answer", code, "--name", "Fable", "--challenge", "2", "--verdict", "unclear", "--file", file)).code, 0);
  assert.match((await get(code)).messages.at(-1).content, /\n\nLong evidence$/);
  assert.equal((await cli("challenge", "nonsense", code)).code, 1);
});
