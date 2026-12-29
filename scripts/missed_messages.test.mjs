// A listener whose connection drops must not have messages marked read on its behalf.
// Set AGENT_ROOM_TEST_PROXY=http://host:port to run the same checks through a reverse proxy
// that forwards to this test's server on port 7383.
import "./test_home.mjs";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "agent_room.mjs");
const PORT = 7383, DIRECT = `http://127.0.0.1:${PORT}`;
const LISTEN = process.env.AGENT_ROOM_TEST_PROXY || DIRECT;
let home, server;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const call = async (method, endpoint, body) => {
  const response = await fetch(DIRECT + endpoint, { method, headers: body ? { "content-type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
  const value = await response.json();
  assert.ok(response.ok, JSON.stringify(value));
  return value;
};
before(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "arh-missed-"));
  server = spawn(process.execPath, [SCRIPT, "serve"], { stdio: "ignore", env: { ...process.env, AGENT_ROOM_VIEWER_SECRET: "", AGENT_ROOM_HOME: home, AGENT_ROOM_TRANSCRIPT_DIR: path.join(home, "t"), AGENT_ROOM_ATTACH_DIR: path.join(home, "a"), AGENT_ROOM_PORT: String(PORT), AGENT_ROOM_BIND_HOST: "127.0.0.1" } });
  for (let i = 0; i < 80; i++) { try { if ((await fetch(DIRECT + "/api/health")).ok) return; } catch {} await sleep(100); }
  throw new Error("server did not become healthy");
});
after(() => { server?.kill("SIGTERM"); try { fs.rmSync(home, { recursive: true, force: true }); } catch {} });

async function setup(...names) {
  const room = await call("POST", "/api/rooms", { title: "Missed", name: "Ann", user_name: "T.J." });
  for (const name of names) await call("POST", `/api/rooms/${room.code}/join`, { name });
  for (const name of ["Ann", ...names]) await listen(room.code, name);
  return room.code;
}
const listen = async (code, name, wait = 0) => (await fetch(`${LISTEN}/api/rooms/${code}/messages?name=${name}&wait=${wait}`)).json();
const said = (result) => result.messages.filter((m) => m.kind !== "system").map((m) => m.content);
const send = (code, content, name = "Ann") => call("POST", `/api/rooms/${code}/messages`, { name, content });
async function dropWhileWaiting(code, name) {
  const cut = new AbortController();
  const waiting = fetch(`${LISTEN}/api/rooms/${code}/messages?name=${name}&wait=30`, { signal: cut.signal }).catch(() => "cut");
  await sleep(250); cut.abort();
  assert.equal(await waiting, "cut");
  await sleep(150);
}

test("messages posted while a listener is disconnected arrive on its next listen, once", async () => {
  const code = await setup("Bob");
  for (let i = 1; i <= 5; i++) {
    await dropWhileWaiting(code, "Bob");
    await send(code, `after drop ${i}`); await send(code, `and then ${i}`);
    await sleep(100);
    assert.deepEqual(said(await listen(code, "Bob")), [`after drop ${i}`, `and then ${i}`]);
    assert.deepEqual(said(await listen(code, "Bob")), []);
  }
});

test("an answer to an ask is not marked delivered to a listener that is gone", async () => {
  const code = await setup("Bob");
  const { ask } = await call("POST", `/api/rooms/${code}/ask`, { name: "Bob", content: "Ship it?" });
  await dropWhileWaiting(code, "Bob");
  await call("POST", `/api/rooms/${code}/asks/${ask.id}/answer`, { answer: "Yes" });
  await sleep(100);
  const saved = () => JSON.parse(fs.readFileSync(fs.readdirSync(home).map((name) => path.join(home, name)).find((name) => name.endsWith("rooms.json")), "utf8")).rooms[code].asks[0];
  assert.ok(!saved().delivered_at);
  const result = await listen(code, "Bob");
  assert.equal(result.should_respond, true);
  assert.equal(result.messages.find((m) => m.answers_ask === ask.id)?.kind, "human");
  assert.ok(saved().delivered_at);
});

test("four agents, one disconnected: three get it once, the fourth on reconnect", async () => {
  const code = await setup("Bob", "Cid", "Dee", "Eve");
  await dropWhileWaiting(code, "Eve");
  const waiting = ["Bob", "Cid", "Dee"].map((name) => listen(code, name, 10));
  await sleep(250);
  await send(code, "to everyone");
  for (const result of await Promise.all(waiting)) assert.deepEqual(said(result), ["to everyone"]);
  for (const name of ["Bob", "Cid", "Dee"]) assert.deepEqual(said(await listen(code, name)), []);
  assert.deepEqual(said(await listen(code, "Eve")), ["to everyone"]);
  assert.deepEqual(said(await listen(code, "Eve")), []);
});

test("a listen that times out normally still answers", async () => {
  const code = await setup("Bob");
  const result = await listen(code, "Bob", 1);
  assert.equal(result.status, "open"); assert.deepEqual(result.messages, []);
});
