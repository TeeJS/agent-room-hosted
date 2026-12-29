// Agents taking back their own Needs-you entries: `withdraw`, and `--replaces` on ask/send.
//
// Run: node --test scripts/withdraw.test.mjs

import "./test_home.mjs";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "agent_room.mjs");
const PORT = 7431;
const BASE = `http://127.0.0.1:${PORT}`;
let home;
let server;

async function api(method, endpoint, body) {
  const response = await fetch(BASE + endpoint, {
    method,
    headers: body ? { "content-type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, body: await response.json() };
}

function cli(...args) {
  return new Promise((resolve) => {
    execFile(process.execPath, [SCRIPT, ...args], {
      env: { ...process.env, CODEX_HOME: path.join(home, "codex"), CLAUDE_HOME: path.join(home, "claude"), AGENT_ROOM_HOME: home, AGENT_ROOM_REMOTE_URL: BASE, AGENT_ROOM_PORT: String(PORT), AGENT_ROOM_TOKEN_FILE: path.join(home, "no-token") },
    }, (error, stdout, stderr) => resolve({ code: error ? error.code : 0, out: stdout + stderr }));
  });
}

before(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "arh-withdraw-"));
  server = spawn(process.execPath, [SCRIPT, "serve"], {
    env: { ...process.env, AGENT_ROOM_HOME: home, AGENT_ROOM_TRANSCRIPT_DIR: path.join(home, "transcripts"), AGENT_ROOM_ATTACH_DIR: path.join(home, "attachments"), AGENT_ROOM_PORT: String(PORT), AGENT_ROOM_BIND_HOST: "127.0.0.1" },
    stdio: "ignore",
  });
  const deadline = Date.now() + 8000;
  for (;;) {
    try { if ((await fetch(`${BASE}/api/health`)).ok) break; } catch {}
    if (Date.now() > deadline) throw new Error("server did not become healthy");
    await new Promise((r) => setTimeout(r, 100));
  }
});

after(() => {
  if (server) server.kill("SIGTERM");
  try { fs.rmSync(home, { recursive: true, force: true }); } catch {}
});

async function newRoom() {
  const { body } = await api("POST", "/api/rooms", { title: "withdraw", name: "Chair", user_name: "T.J." });
  return body.code;
}
const askAs = async (code, name, content, extra = {}) => (await api("POST", `/api/rooms/${code}/ask`, { name, content, ...extra })).body;
const room = async (code) => (await api("GET", `/api/rooms/${code}`)).body;
const openIds = async (code) => (await room(code)).asks.map((ask) => ask.id);

test("an agent withdraws its own entry; the message stays in the transcript", async () => {
  const code = await newRoom();
  const { ask } = await askAs(code, "Sol", "Run step A");
  const result = await api("POST", `/api/rooms/${code}/withdraw`, { name: "sol", ask: ask.id });
  assert.equal(result.status, 200);
  const after = await room(code);
  assert.deepEqual(after.asks, []);
  assert.deepEqual(after.withdrawn_asks, [ask.id]);
  assert.ok(after.messages.some((m) => m.id === ask.id && m.content === "Run step A"));
  const again = await api("POST", `/api/rooms/${code}/withdraw`, { name: "Sol", ask: ask.id });
  assert.equal(again.status, 200, "withdrawing twice is harmless");
});

test("another agent's entry and unknown entries are refused", async () => {
  const code = await newRoom();
  const { ask } = await askAs(code, "Sol", "Run step A");
  assert.equal((await api("POST", `/api/rooms/${code}/withdraw`, { name: "Fable", ask: ask.id })).status, 403);
  assert.equal((await api("POST", `/api/rooms/${code}/withdraw`, { name: "Sol", ask: 9999 })).status, 404);
  assert.deepEqual(await openIds(code), [ask.id]);
});

test("an answered entry cannot be withdrawn or replaced, so the answer is not missed", async () => {
  const code = await newRoom();
  const { ask } = await askAs(code, "Sol", "Delete it?");
  await api("POST", `/api/rooms/${code}/asks/${ask.id}/answer`, { answer: "yes" });
  const result = await api("POST", `/api/rooms/${code}/withdraw`, { name: "Sol", ask: ask.id });
  assert.equal(result.status, 409);
  assert.match(result.body.error, /answered/);
  const replaced = await api("POST", `/api/rooms/${code}/ask`, { name: "Sol", content: "new", replaces: ask.id });
  assert.equal(replaced.status, 409);
  assert.ok(!(await room(code)).messages.some((m) => m.content === "new"), "nothing is posted when the replace is refused");
});

test("replying to a withdrawn entry fails loudly instead of dropping the reply", async () => {
  const code = await newRoom();
  const { ask } = await askAs(code, "Sol", "Run step A");
  await api("POST", `/api/rooms/${code}/withdraw`, { name: "Sol", ask: ask.id });
  const result = await api("POST", `/api/rooms/${code}/asks/${ask.id}/answer`, { answer: "done" });
  assert.equal(result.status, 409);
  assert.match(result.body.error, /withdrew/);
});

test("ask with replaces swaps the old entry for the new one", async () => {
  const code = await newRoom();
  const { ask } = await askAs(code, "Sol", "Run step A");
  const next = await askAs(code, "Sol", "Run step B instead", { replaces: ask.id });
  assert.equal(next.withdrew, ask.id);
  assert.deepEqual(await openIds(code), [next.ask.id]);
});

test("a send that mentions the human can replace; one without a mention is refused", async () => {
  const code = await newRoom();
  const { ask } = await askAs(code, "Sol", "Run step A");
  const refused = await api("POST", `/api/rooms/${code}/messages`, { name: "Sol", content: "no mention", replaces: ask.id });
  assert.equal(refused.status, 400);
  assert.deepEqual(await openIds(code), [ask.id]);
  const sent = await api("POST", `/api/rooms/${code}/messages`, { name: "Sol", content: "@T.J. run B instead", replaces: ask.id });
  assert.equal(sent.status, 201);
  assert.deepEqual(await openIds(code), [sent.body.ask.id]);
});

test("a retried replace posts once and still reports success", async () => {
  const code = await newRoom();
  const { ask } = await askAs(code, "Sol", "Run step A");
  const body = { name: "Sol", content: "Run step B", replaces: ask.id, client_id: "retry-withdraw-1" };
  const first = await api("POST", `/api/rooms/${code}/ask`, body);
  const second = await api("POST", `/api/rooms/${code}/ask`, body);
  assert.equal(second.status, 200);
  assert.equal(second.body.withdrew, ask.id);
  assert.equal(second.body.message.id, first.body.message.id);
});

test("CLI: withdraw and --replaces", async () => {
  const code = await newRoom();
  const first = await cli("ask", code, "--name", "Sol", "Run step A");
  const firstId = Number(first.out.match(/Asked #(\d+)/)[1]);
  const second = await cli("ask", code, "--name", "Sol", "--replaces", String(firstId), "Run step B");
  assert.equal(second.code, 0, second.out);
  assert.match(second.out, new RegExp(`Withdrew ask #${firstId}`));
  const secondId = Number(second.out.match(/Asked #(\d+)/)[1]);
  const gone = await cli("withdraw", code, "--name", "Sol", "--ask", String(secondId));
  assert.equal(gone.code, 0, gone.out);
  assert.match(gone.out, new RegExp(`Withdrew ask #${secondId}`));
  assert.deepEqual(await openIds(code), []);
});
