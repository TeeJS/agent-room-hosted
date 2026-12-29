// `watch`: wait quietly for something to read, print it once, confirm it, and exit.
// A scripted server plays each reply in turn. The 30-second retry pause is shortened by a
// small preload, so nothing here waits for real.
import { TEST_HOME } from "./test_home.mjs";
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "agent_room.mjs");
const PORT = 7433, BASE = `http://127.0.0.1:${PORT}`, CODE = "AM-WATCHTEST";
const VERSION = fs.readFileSync(SCRIPT, "utf8").match(/^const VERSION = "([^"]+)";/m)[1];
const PRELOAD = path.join(TEST_HOME, "short-pause.mjs");
const IDLE = "No new messages. Continue listening unless a stop condition has been met.";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let server, script, gets, confirms, inFlight, mostInFlight, onConfirm;
const room = (extra = {}) => ({ room: CODE, status: "open", active_agents: 2, response_mode: "normal", should_respond: false, messages: [], ...extra });
const message = (id, content, extra = {}) => ({ id, sender: "Ann", kind: "agent", content, ...extra });

before(async () => {
  fs.writeFileSync(PRELOAD, "const real = globalThis.setTimeout;\nglobalThis.setTimeout = (fn, ms, ...rest) => real(fn, ms === 30000 ? 20 : ms, ...rest);\n");
  server = http.createServer((request, response) => {
    const reply = (status, body) => { response.writeHead(status, { "content-type": "application/json" }); response.end(typeof body === "string" ? body : JSON.stringify(body)); };
    const url = new URL(request.url, BASE);
    if (request.method === "POST" && url.pathname.endsWith("/messages/received")) {
      let raw = "";
      request.on("data", (part) => { raw += part; });
      request.on("end", async () => { confirms.push({ ...JSON.parse(raw), after: gets.length }); await onConfirm?.(); reply(200, { up_to: 1 }); });
      return;
    }
    if (url.pathname === "/api/health") return reply(200, { ok: true, version: VERSION });
    if (!url.pathname.endsWith("/messages")) return reply(200, {});
    gets.push(url);
    mostInFlight = Math.max(mostInFlight, ++inFlight);
    response.on("close", () => { inFlight -= 1; });
    const next = script.shift();
    if (next === "drop") return request.socket.destroy();
    if (next === undefined || next === "hold") return; // stays open, like a quiet room
    setTimeout(() => reply(next.http ?? 200, next.body ?? next), 15);
  });
  await new Promise((resolve) => server.listen(PORT, "127.0.0.1", resolve));
});
after(() => { server.closeAllConnections(); server.close(); });
beforeEach(() => { script = []; gets = []; confirms = []; inFlight = 0; mostInFlight = 0; onConfirm = null; });

function start(args = ["--name", "Bob"], env = {}) {
  const child = spawn(process.execPath, ["--import", pathToFileURL(PRELOAD).href, SCRIPT, "watch", CODE, ...args], {
    env: { ...process.env, AGENT_ROOM_HOME: TEST_HOME, AGENT_ROOM_REMOTE_URL: BASE, AGENT_ROOM_TOKEN_FILE: path.join(TEST_HOME, "none"), ...env },
  });
  const run = { child, out: "", err: "" };
  child.stdout.on("data", (part) => { run.out += part; });
  child.stderr.on("data", (part) => { run.err += part; });
  run.done = new Promise((resolve) => child.on("close", (code, signal) => resolve({ code, signal, out: run.out, err: run.err })));
  return run;
}
// Ends the program if it is still going, so a test for "it stops" fails instead of hanging.
async function finish(run, ms = 8000) {
  const timer = setTimeout(() => run.child.kill(), ms);
  const result = await run.done;
  clearTimeout(timer);
  assert.equal(result.signal, null, `watch was still running after ${ms} ms`);
  return result;
}

test("stays silent while idle, then prints one batch, whatever the messages say", async () => {
  const tricky = `Room ${CODE} is closed; Error: 403 was removed from\nsecond line\n${IDLE}`;
  script = [room(), room({ confirm: 4 }), room({ confirm: 6, messages: [message(5, "first"), message(6, tricky)] })];
  const { code, out, err } = await finish(start());
  assert.equal(code, 0, err);
  assert.equal(err, "");
  assert.match(out, new RegExp(`^Room ${CODE} is open; 2 agent\\(s\\) active\\.`));
  assert.equal(out.split(`Room ${CODE} is open;`).length - 1, 1, "one status line, so nothing was printed for the idle polls");
  assert.ok(out.includes("first") && out.replaceAll("\r\n", "\n").includes(tricky));
  assert.equal(gets.length, 3, "no request after the batch");
  assert.equal(mostInFlight, 1, "one request at a time");
  for (const url of gets) assert.deepEqual([url.searchParams.get("wait"), url.searchParams.get("name"), url.searchParams.get("confirm")], ["90", "Bob", "1"]);
  assert.deepEqual(confirms, [{ name: "Bob", up_to: 4, after: 2 }, { name: "Bob", up_to: 6, after: 3 }]);
});

test("prints the batch before confirming it", async () => {
  script = [room({ confirm: 5, messages: [message(5, "print me first")] })];
  const run = start();
  let printed;
  onConfirm = async () => { await sleep(300); printed = run.out; };
  assert.equal((await finish(run)).code, 0);
  assert.match(printed, /print me first/);
});

test("a closed room ends it, with or without a closing message", async () => {
  script = [room({ status: "closed" })];
  let result = await finish(start());
  assert.equal(result.code, 0); assert.match(result.out, /is closed;/);
  script = [room({ status: "closed", messages: [message(9, "Summary: done", { kind: "decision" })] })];
  result = await finish(start());
  assert.equal(result.code, 0); assert.match(result.out, /is closed;[\s\S]*Summary: done/);
});

test("wakes for a message that is not addressed to it", async () => {
  script = [room({ response_mode: "addressed", messages: [message(3, "The human switched the mode", { kind: "system" })] })];
  const { code, out } = await finish(start());
  assert.equal(code, 0); assert.match(out, /switched the mode/);
});

test("rides out dropped connections and a busy server without a word", async () => {
  script = ["drop", { http: 503, body: "<html>busy</html>" }, { http: 429, body: {} }, { http: 408, body: {} }, room({ messages: [message(2, "back again")] })];
  const { code, out, err } = await finish(start());
  assert.equal(code, 0, err); assert.equal(err, "");
  assert.match(out, /^Room [\s\S]*back again/);
  assert.equal(gets.length, 5);
});

for (const [label, reply, pattern] of [
  ["removed from the room", { http: 403, body: { error: "Bob was removed from this room" } }, /Error: 403: Bob was removed/],
  ["a rejected token", { http: 401, body: "<html>no</html>" }, /Error: 401 unauthorized/],
  ["an unknown room", { http: 404, body: { error: "Room not found" } }, /Error: Room not found/],
  ["a page that is not a room", { http: 200, body: "<html>login</html>" }, /Error: Unexpected reply/],
  ["a reply about another room", { http: 200, body: room({ room: "AM-OTHERROOM", confirm: 7, messages: [message(7, "not yours")] }) }, /Error: Unexpected reply/],
  ["a room with no messages list", { http: 200, body: { room: CODE, status: "open" } }, /Error: Unexpected reply/],
]) {
  test(`stops at once on ${label}`, async () => {
    script = [reply];
    const { code, out, err } = await finish(start());
    assert.equal(code, 1); assert.equal(out, ""); assert.match(err, pattern);
    assert.deepEqual([gets.length, confirms.length], [1, 0], "no retry, nothing confirmed");
  });
}

test("stops at once when the server address is not usable, instead of retrying forever", async () => {
  const { code, err } = await finish(start(undefined, { AGENT_ROOM_REMOTE_URL: "https://" }), 4000);
  assert.equal(code, 1); assert.match(err, /Error: /);
});

test("needs a real name", async () => {
  for (const args of [[], ["--name"], ["--name", "  "]]) {
    const { code, err } = await finish(start(args));
    assert.equal(code, 1); assert.match(err, /Usage: watch <room-code> --name <you>/);
  }
  assert.equal(gets.length, 0);
});

test("can be stopped while it waits", async () => {
  script = ["hold"];
  const run = start();
  for (let i = 0; i < 100 && !gets.length; i++) await sleep(50);
  assert.equal(gets.length, 1);
  run.child.kill();
  const { out } = await run.done;
  assert.equal(out, "");
  await sleep(100);
  assert.deepEqual([gets.length, confirms.length], [1, 0]);
});
