// Confirmed receipt, posting once, and the "Received by" data. Replies are lost on purpose:
// a small proxy passes a request to the server, waits for the answer, then hangs up on the client.
import "./test_home.mjs";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "agent_room.mjs");
const PORT = 7381, PROXY = 7382, DIRECT = `http://127.0.0.1:${PORT}`;
let home, server, proxy, lose = null, old = false;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const raw = async (method, endpoint, body) => {
  const response = await fetch(DIRECT + endpoint, { method, headers: body ? { "content-type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
  return { status: response.status, body: await response.json() };
};
const call = async (...args) => { const result = await raw(...args); assert.ok(result.status < 300, JSON.stringify(result.body)); return result.body; };
const cli = (...args) => new Promise((resolve) => {
  execFile(process.execPath, [SCRIPT, ...args], { env: { ...process.env, CODEX_HOME: path.join(home, "x"), CLAUDE_HOME: path.join(home, "c"), AGENT_ROOM_HOME: home, AGENT_ROOM_REMOTE_URL: `http://127.0.0.1:${PROXY}`, AGENT_ROOM_TOKEN_FILE: path.join(home, "none") } },
    (error, stdout, stderr) => resolve({ code: error ? error.code : 0, out: stdout + stderr }));
});

before(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "arh-receipts-"));
  server = spawn(process.execPath, [SCRIPT, "serve"], { stdio: "ignore", env: { ...process.env, AGENT_ROOM_VIEWER_SECRET: "", AGENT_ROOM_HOME: home, AGENT_ROOM_TRANSCRIPT_DIR: path.join(home, "t"), AGENT_ROOM_ATTACH_DIR: path.join(home, "a"), AGENT_ROOM_PORT: String(PORT), AGENT_ROOM_BIND_HOST: "127.0.0.1" } });
  proxy = http.createServer((request, response) => {
    const up = http.request({ port: PORT, host: "127.0.0.1", method: request.method, path: request.url, headers: request.headers }, (reply) => {
      const chunks = [];
      reply.on("data", (chunk) => chunks.push(chunk));
      reply.on("end", () => {
        if (lose?.(request)) { response.destroy(); return; }
        let text = Buffer.concat(chunks).toString();
        if (old) text = text.replace('"client_ids":true,', ""); // looks like a server before 0.21.0
        response.writeHead(reply.statusCode, { "content-type": "application/json" }); response.end(text);
      });
    });
    up.on("error", () => response.destroy());
    request.pipe(up);
  });
  await new Promise((resolve) => proxy.listen(PROXY, "127.0.0.1", resolve));
  for (let i = 0; i < 80; i++) { try { if ((await fetch(DIRECT + "/api/health")).ok) return; } catch {} await sleep(100); }
  throw new Error("server did not become healthy");
});
after(() => { server?.kill("SIGTERM"); proxy?.closeAllConnections(); proxy?.close(); try { fs.rmSync(home, { recursive: true, force: true }); } catch {} });

const loseOnce = (method, pattern, times = 1) => { lose = (request) => request.method === method && pattern.test(request.url) && times-- > 0; };
async function setup(...names) {
  const room = await call("POST", "/api/rooms", { title: "Receipts", name: "Ann", user_name: "T.J.", confirm: true });
  for (const name of names) { const joined = await call("POST", `/api/rooms/${room.code}/join`, { name, confirm: true }); await got(room.code, name, joined.confirm); }
  await got(room.code, "Ann", 999);
  return room.code;
}
const got = (code, name, up_to) => call("POST", `/api/rooms/${code}/messages/received`, { name, up_to });
const listen = (code, name, extra = "&confirm=1") => call("GET", `/api/rooms/${code}/messages?name=${name}${extra}`);
const send = (code, content, extra = {}) => call("POST", `/api/rooms/${code}/messages`, { name: "Ann", content, ...extra });
const said = (result) => result.messages.filter((m) => m.kind !== "system").map((m) => m.content);
const receipt = async (code, name) => (await call("GET", `/api/rooms/${code}`)).receipts.find((entry) => entry.name === name);
const copies = async (code, content) => (await call("GET", `/api/rooms/${code}`)).messages.filter((m) => m.content === content).length;

test("messages repeat until they are confirmed, then stop", async () => {
  const code = await setup("Bob");
  await send(code, "one");
  const first = await listen(code, "Bob");
  assert.deepEqual(said(first), ["one"]);
  assert.deepEqual(said(await listen(code, "Bob")), ["one"], "an unconfirmed reply counts as lost");
  await send(code, "two");
  await got(code, "Bob", first.confirm);
  const second = await listen(code, "Bob");
  assert.deepEqual(said(second), ["two"], "a confirmation covers only what was in that reply");
  await got(code, "Bob", second.confirm);
  const third = await listen(code, "Bob");
  assert.deepEqual([said(third), third.confirm], [[], undefined], "nothing new, nothing to confirm");
  assert.equal((await got(code, "Bob", 1)).up_to, second.confirm, "a late confirmation never moves the bookmark back");
  assert.equal((await got(code, "Bob", 99999)).up_to, second.confirm, "nor past the last message");
});

test("older clients keep working: each message once, never shown as confirmed", async () => {
  const code = await setup();
  await call("POST", `/api/rooms/${code}/join`, { name: "Old" });
  await send(code, "one");
  assert.deepEqual(said(await listen(code, "Old", "")), ["one"]);
  assert.deepEqual(said(await listen(code, "Old", "")), []);
  assert.deepEqual(await receipt(code, "Old"), { name: "Old", id: 0, confirms: false });
  await send(code, "two");
  assert.deepEqual(said(await listen(code, "Old")), ["two"]);
  assert.equal((await receipt(code, "Old")).confirms, true, "an updated program is recognized");
});

test("an answer to an ask is delivered only once it is confirmed", async () => {
  const code = await setup("Bob");
  const { ask } = await call("POST", `/api/rooms/${code}/ask`, { name: "Bob", content: "Ship it?" });
  await call("POST", `/api/rooms/${code}/asks/${ask.id}/answer`, { answer: "Yes" });
  const saved = async () => (await fs.promises.readFile(fs.readdirSync(home).map((name) => path.join(home, name)).find((name) => name.endsWith("rooms.json")), "utf8").then(JSON.parse)).rooms[code].asks[0].delivered_at;
  const result = await listen(code, "Bob");
  assert.ok(result.should_respond); assert.ok(!(await saved()));
  await got(code, "Bob", result.confirm);
  assert.ok(await saved());
});

test("rejoining does not skip messages until the transcript is confirmed", async () => {
  const code = await setup("Bob");
  await send(code, "while away");
  const joined = await call("POST", `/api/rooms/${code}/join`, { name: "Bob", confirm: true });
  assert.deepEqual(said(await listen(code, "Bob")), ["while away"]);
  await got(code, "Bob", joined.confirm);
  assert.deepEqual(said(await listen(code, "Bob")), []);
});

test("bad confirmations change nothing, and a name that left is ignored", async () => {
  const code = await setup("Bob");
  for (const body of [{}, { name: "Bob" }, { name: "Bob", up_to: -1 }, { name: "Bob", up_to: "x" }]) assert.equal((await raw("POST", `/api/rooms/${code}/messages/received`, body)).status, 400);
  assert.equal((await got(code, "Nobody", 3)).up_to, null);
  assert.equal(await receipt(code, "Nobody"), undefined);
  assert.equal((await got(code, "__proto__", 3)).up_to, null);
});

test("a repeated client_id returns the first result, for messages and asks", async () => {
  const code = await setup("Bob");
  const id = "abcdefgh-1";
  const first = await raw("POST", `/api/rooms/${code}/messages`, { name: "Ann", content: "@T.J. once", client_id: id });
  const again = await raw("POST", `/api/rooms/${code}/messages`, { name: "Ann", content: "@T.J. once", client_id: id });
  assert.deepEqual([first.status, again.status, again.body.message.id, again.body.ask.id], [201, 200, first.body.message.id, first.body.ask.id]);
  const both = await Promise.all([1, 2, 3].map(() => call("POST", `/api/rooms/${code}/ask`, { name: "Bob", content: "Really?", client_id: "abcdefgh-2" })));
  assert.equal(new Set(both.map((result) => result.ask.id)).size, 1);
  assert.equal(await copies(code, "Really?"), 1);
  assert.equal((await raw("POST", `/api/rooms/${code}/messages`, { name: "Ann", content: "different", client_id: id })).status, 409);
  await call("POST", `/api/rooms/${code}/messages`, { name: "Bob", content: "@T.J. once", client_id: id });
  assert.equal(await copies(code, "@T.J. once"), 2, "another agent's id is its own");
  await call("POST", `/api/rooms/${code}/close`, { name: "Ann", summary: "done" });
  assert.equal((await raw("POST", `/api/rooms/${code}/messages`, { name: "Ann", content: "@T.J. once", client_id: id })).status, 200, "the first post still counts after the room closes");
});

test("confirming does not wake other agents, and the browser hears about it at once", async () => {
  const code = await setup("Bob", "Cid");
  await send(code, "hello");
  const cid = await listen(code, "Cid"); await got(code, "Cid", cid.confirm);
  const rev = (await call("GET", `/api/rooms/${code}/messages?after=999&viewer=1`)).receipt_rev;
  let woke = false;
  const waiting = listen(code, "Cid", "&confirm=1&wait=2").then((result) => { woke = true; return result; });
  const browser = call("GET", `/api/rooms/${code}/messages?after=999&viewer=1&wait=20&receipts=${rev}`);
  await sleep(200);
  const bob = await listen(code, "Bob"); await got(code, "Bob", bob.confirm);
  const seen = await browser;
  assert.equal(seen.receipts.find((entry) => entry.name === "Bob").id, bob.confirm);
  assert.equal(woke, false);
  await waiting;
  const started = Date.now();
  await call("GET", `/api/rooms/${code}/messages?after=999&viewer=1&wait=20&receipts=${rev}`);
  assert.ok(Date.now() - started < 3000, "a change between two polls is not held back");
});

test("each message records which agents were there to receive it", async () => {
  const code = await setup("Bob");
  await call("POST", `/api/rooms/${code}/viewer/messages`, { content: "from the human" });
  await send(code, "before Cid");
  await call("POST", `/api/rooms/${code}/join`, { name: "Cid", confirm: true });
  await send(code, "after Cid");
  const { messages } = await call("GET", `/api/rooms/${code}`);
  const to = (content) => messages.find((m) => m.content === content).to;
  assert.deepEqual([to("from the human"), to("before Cid"), to("after Cid")], [["Ann", "Bob"], ["Bob"], ["Bob", "Cid"]]);
  assert.ok(messages.filter((m) => m.kind === "system").every((m) => !m.to));
});

test("CLI: a lost listen reply comes again, and a lost confirmation only repeats it", async () => {
  const code = await setup("Bob");
  await send(code, "do not lose me");
  loseOnce("GET", /messages\?name=Bob/);
  assert.equal((await cli("listen", code, "--name", "Bob", "--wait", "1")).code, 1);
  lose = null;
  loseOnce("POST", /messages\/received/); // retried by the CLI itself
  assert.match((await cli("listen", code, "--name", "Bob", "--wait", "1")).out, /do not lose me/);
  lose = null;
  assert.match((await cli("listen", code, "--name", "Bob", "--wait", "1")).out, /No new messages/);
  assert.equal((await receipt(code, "Bob")).confirms, true);
});

test("CLI: a send or ask whose reply is lost is posted once", async () => {
  const code = await setup("Bob");
  const [message, ask] = [["send", code, "--name", "Bob", "--message", "only once"], ["ask", code, "--name", "Bob", "Only one?"]];
  loseOnce("POST", /\/messages$/, 2);
  const sent = await cli(...message);
  lose = null;
  assert.equal(sent.code, 0, sent.out); assert.match(sent.out, /Sent message #\d+/);
  loseOnce("POST", /\/ask$/);
  const asked = await cli(...ask);
  lose = null;
  assert.equal(asked.code, 0, asked.out);
  assert.deepEqual([await copies(code, "only once"), await copies(code, "Only one?")], [1, 1]);
});

test("CLI: with an older server it does not risk a second copy", async () => {
  const code = await setup("Bob");
  old = true; loseOnce("POST", /\/messages$/);
  const result = await cli("send", code, "--name", "Bob", "--message", "older server");
  old = false; lose = null;
  assert.equal(result.code, 1); assert.match(result.out, /may already be in the room/);
  assert.equal(await copies(code, "older server"), 1);
});
