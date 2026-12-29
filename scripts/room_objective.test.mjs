// Tests for the editable room objective and the viewer's server-info footer.
// Interface under test (from Astra, #217):
//   POST /api/rooms/CODE/viewer/objective   { objective, previous_objective }
//     200 saved; 400 blank or over 4000 characters; 409 closed room or stale previous_objective;
//     an identical save changes nothing and posts no event. Human lane only.
//   Saving posts one system line with the new text and wakes watchers.
//   Viewer elements: #serverInfo, #objectiveEdit, #objectiveText, #objectiveSave.
import "./test_home.mjs";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "agent_room.mjs");
const PORT = 7393, SECURE_PORT = 7392, RESTART_PORT = 7391;
const SECRET = "objective-test-secret";
const REPO = "https://github.com/TeeJS/agent-room-hosted";
let home, secureHome, server, secureServer;

function lane(base, headers = {}) {
  return (method, endpoint, body) => fetch(base + endpoint, {
    method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined,
  });
}
const api = lane(`http://127.0.0.1:${PORT}`);
const agentLane = lane(`http://127.0.0.1:${SECURE_PORT}`);
const humanLane = lane(`http://127.0.0.1:${SECURE_PORT}`, { "x-agent-room-viewer": SECRET });

async function waitForHealth(base) {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    try { if ((await fetch(`${base}/api/health`)).ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("server did not become healthy");
}

function startServer(dir, port, extraEnv = {}) {
  return spawn(process.execPath, [SCRIPT, "serve"], {
    env: {
      ...process.env, AGENT_ROOM_HOME: dir, AGENT_ROOM_TRANSCRIPT_DIR: path.join(dir, "transcripts"),
      AGENT_ROOM_ATTACH_DIR: path.join(dir, "attachments"), AGENT_ROOM_PORT: String(port), AGENT_ROOM_BIND_HOST: "127.0.0.1", ...extraEnv,
    },
    stdio: "ignore",
  });
}

function cli(...args) {
  return new Promise((resolve) => {
    execFile(process.execPath, [SCRIPT, ...args], {
      env: { ...process.env, AGENT_ROOM_HOME: home, AGENT_ROOM_REMOTE_URL: `http://127.0.0.1:${PORT}`, AGENT_ROOM_PORT: String(PORT), AGENT_ROOM_TOKEN_FILE: path.join(home, "no-token") },
    }, (error, stdout, stderr) => resolve({ code: error ? error.code : 0, out: stdout + stderr }));
  });
}

before(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "arh-objective-"));
  secureHome = fs.mkdtempSync(path.join(os.tmpdir(), "arh-objective-secure-"));
  server = startServer(home, PORT);
  secureServer = startServer(secureHome, SECURE_PORT, { AGENT_ROOM_VIEWER_SECRET: SECRET });
  await Promise.all([waitForHealth(`http://127.0.0.1:${PORT}`), waitForHealth(`http://127.0.0.1:${SECURE_PORT}`)]);
});
after(() => {
  for (const s of [server, secureServer]) if (s) s.kill("SIGTERM");
  for (const d of [home, secureHome]) try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
});

const newRoom = async (objective = "Original objective", call = api) =>
  (await (await call("POST", "/api/rooms", { title: "Objective", objective, name: "Chair", user_name: "T.J." })).json()).code;
const getRoom = async (code, call = api) => (await call("GET", `/api/rooms/${code}`)).json();
const save = (code, objective, previous, call = api) => call("POST", `/api/rooms/${code}/viewer/objective`, { objective, previous_objective: previous });
const systemLines = (room) => room.messages.filter((m) => m.kind === "system").map((m) => m.content);

// ---- saving ------------------------------------------------------------------------------------------------

test("saving changes the objective that agents read on join, in the transcript, and in the room", async () => {
  const code = await newRoom("Review the PR");
  const response = await save(code, "Decide the release plan", "Review the PR");
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal((await getRoom(code)).objective, "Decide the release plan");

  const joined = await cli("join", code, "--name", "Sol");
  assert.match(joined.out, /Objective: Decide the release plan/);
  assert.doesNotMatch(joined.out.split("Transcript")[0], /Objective: Review the PR/);
  const transcript = await cli("transcript", code);
  assert.match(transcript.out, /Objective: Decide the release plan/);
});

test("saving posts exactly one system line with the new text, and it wakes an agent that is listening", async () => {
  const code = await newRoom("Before");
  await api("POST", `/api/rooms/${code}/join`, { name: "Sol" });
  const before = await getRoom(code);
  const cursor = before.messages.at(-1).id;
  const waiting = api("GET", `/api/rooms/${code}/messages?after=${cursor}&wait=10&name=Sol`).then((r) => r.json());
  await new Promise((r) => setTimeout(r, 300));

  const started = Date.now();
  assert.equal((await save(code, "After: ship it", "Before")).status, 200);
  const woke = await waiting;
  assert.ok(Date.now() - started < 5000, "the listener was woken, not left to time out");
  const lines = woke.messages.filter((m) => m.kind === "system").map((m) => m.content);
  assert.equal(lines.length, 1, "one event");
  assert.match(lines[0], /objective/i);
  assert.ok(lines[0].includes("After: ship it"), "the new text is in the line");
  assert.ok(lines[0].includes("T.J."), "it says who changed it (the human viewer)");

  const after = await getRoom(code);
  assert.equal(after.messages.length, before.messages.length + 1, "nothing else was added");
});

test("saving the same text again posts no second event", async () => {
  const code = await newRoom("Same");
  const baseline = (await getRoom(code)).messages.length;
  const again = await save(code, "Same", "Same");
  assert.equal(again.status, 200);
  assert.equal((await getRoom(code)).messages.length, baseline, "an identical save is not an event");
  assert.equal((await save(code, "Changed", "Same")).status, 200);
  const once = (await getRoom(code)).messages.length;
  assert.equal(once, baseline + 1);
  assert.equal((await save(code, "Changed", "Changed")).status, 200);
  assert.equal((await getRoom(code)).messages.length, once, "still one event after a repeat");
});

// ---- limits -----------------------------------------------------------------------------------------------

test("blank, missing and over-long objectives are refused and change nothing", async () => {
  const code = await newRoom("Keep me");
  const baseline = await getRoom(code);
  for (const objective of ["", "   \n\t ", undefined, null]) {
    const response = await save(code, objective, "Keep me");
    assert.equal(response.status, 400, `objective ${JSON.stringify(objective)}`);
    assert.ok((await response.json()).error, "a plain message says why");
  }
  const tooLong = await save(code, "x".repeat(4001), "Keep me");
  assert.equal(tooLong.status, 400);
  const after = await getRoom(code);
  assert.equal(after.objective, "Keep me");
  assert.equal(after.messages.length, baseline.messages.length);

  const exact = await save(code, "y".repeat(4000), "Keep me");
  assert.equal(exact.status, 200, "4000 characters is allowed");
  assert.equal((await getRoom(code)).objective.length, 4000);
});

test("a stale previous objective is refused so two edits cannot overwrite each other", async () => {
  const code = await newRoom("v1");
  assert.equal((await save(code, "v2 from the first tab", "v1")).status, 200);
  const stale = await save(code, "v2 from the second tab", "v1");
  assert.equal(stale.status, 409);
  assert.ok((await stale.json()).error);
  assert.equal((await getRoom(code)).objective, "v2 from the first tab", "the first save stands");
  assert.equal((await save(code, "v3", "v2 from the first tab")).status, 200);
});

test("a closed room's objective cannot be edited", async () => {
  const code = await newRoom("Frozen");
  const closed = await cli("close", code, "--name", "Chair", "--summary", "done");
  assert.equal(closed.code, 0, closed.out);
  const response = await save(code, "Too late", "Frozen");
  assert.equal(response.status, 409);
  assert.equal((await getRoom(code)).objective, "Frozen");
});

test("a room that does not exist returns 404 (and the same route works on a real room)", async () => {
  const code = await newRoom("Real");
  assert.equal((await save(code, "Real, edited", "Real")).status, 200, "the route exists");
  assert.equal((await save("AM-NOSUCHROOM0000000000000", "x", "y")).status, 404);
});

// ---- safety --------------------------------------------------------------------------------------------------

test("the objective is data: stored verbatim, echoed verbatim in the system line, never live markup in the viewer", async () => {
  const hostile = `<img src=x onerror=alert(1)> "quoted" & 'single' </script><script>alert(2)</script>`;
  const code = await newRoom("Plain");
  assert.equal((await save(code, hostile, "Plain")).status, 200);
  const room = await getRoom(code);
  assert.equal(room.objective, hostile);
  assert.ok(systemLines(room).some((line) => line.includes(hostile)), "the system line carries it as text");
  const html = await (await api("GET", `/rooms/${code}`)).text();
  assert.ok(!html.includes("<img src=x"), "no live tag from the objective");
  assert.ok(!html.includes("<script>alert(2)"), "no live script from the objective");
  assert.ok(!/<img[^>]*onerror/i.test(html));
});

test("only the human lane can change the objective when a viewer secret is set", async () => {
  const code = await newRoom("Human only", agentLane);
  const refused = await save(code, "Agent tries", "Human only", agentLane);
  assert.equal(refused.status, 403, "an agent cannot edit the human's objective");
  assert.equal((await getRoom(code, agentLane)).objective, "Human only");

  const wrongSecret = await lane(`http://127.0.0.1:${SECURE_PORT}`, { "x-agent-room-viewer": "wrong" })("POST", `/api/rooms/${code}/viewer/objective`, { objective: "x", previous_objective: "Human only" });
  assert.equal(wrongSecret.status, 403);

  const allowed = await save(code, "Human edit", "Human only", humanLane);
  assert.equal(allowed.status, 200, await allowed.clone().text());
  assert.equal((await getRoom(code, agentLane)).objective, "Human edit");
});

test("the edited objective survives a server restart", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "arh-objective-restart-"));
  const base = `http://127.0.0.1:${RESTART_PORT}`;
  const call = lane(base);
  let proc = startServer(dir, RESTART_PORT);
  try {
    await waitForHealth(base);
    const code = (await (await call("POST", "/api/rooms", { title: "Restart", objective: "Old", name: "Chair", user_name: "T.J." })).json()).code;
    assert.equal((await save(code, "Kept after restart", "Old", call)).status, 200);
    proc.kill("SIGTERM");
    await new Promise((resolve) => proc.once("exit", resolve));
    proc = startServer(dir, RESTART_PORT);
    await waitForHealth(base);
    assert.equal((await getRoom(code, call)).objective, "Kept after restart");
  } finally {
    proc.kill("SIGTERM");
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

// ---- viewer: objective editor and server-info footer ---------------------------------------------------------

test("the viewer has the objective editor controls and the server-info footer", async () => {
  const code = await newRoom("Shown");
  const html = await (await api("GET", `/rooms/${code}`)).text();
  for (const id of ["serverInfo", "objectiveEdit", "objectiveText", "objectiveSave"]) assert.match(html, new RegExp(`id=["']${id}["']`), `#${id} exists`);
  const serverInfo = /<[^>]*id=["']serverInfo["'][\s\S]*?(?=<\/aside>|<\/div>\s*<\/div>|$)/.exec(html)?.[0] || "";
  assert.ok(serverInfo.includes(REPO) || html.includes(REPO), "the software name links to the repo");
});

test("the footer's repo link opens safely and the version shown is the server's", async () => {
  const code = await newRoom("Footer");
  const html = await (await api("GET", `/rooms/${code}`)).text();
  const anchors = [...html.matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>/g)].filter((m) => m[1].startsWith(REPO));
  assert.ok(anchors.length >= 1, "a link to the repo");
  for (const [tag] of anchors) {
    assert.match(tag, /rel=["'][^"']*noopener/i, "noopener");
    assert.match(tag, /rel=["'][^"']*noreferrer/i, "the room code in the address bar is not sent to GitHub");
    assert.match(tag, /target=["']_blank["']/);
  }
  const version = (await (await api("GET", "/api/health")).json()).version;
  assert.match(version, /^\d+\.\d+\.\d+/);
  const inPage = html.includes(version);
  const fetchesIt = /\/api\/health/.test(html);
  assert.ok(inPage || fetchesIt, `the page shows version ${version} (in the HTML or loaded from /api/health)`);
});

test("the objective editor writes the objective as text, never as markup", async () => {
  const code = await newRoom("Safe");
  const html = await (await api("GET", `/rooms/${code}`)).text();
  const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join("\n");
  const lines = scripts.split("\n").filter((line) => /objectiveText|objectiveEdit|objectiveSave/.test(line));
  assert.ok(lines.length > 0, "the viewer script handles the objective editor");
  for (const line of lines) {
    for (const m of line.matchAll(/objectiveText\.innerHTML\s*=\s*([^;]*)/g)) {
      assert.match(m[1], /^\s*esc\(/, "innerHTML only ever receives escaped text: " + m[0].slice(0, 80));
    }
  }
  assert.ok(lines.some((line) => /objectiveText\.(textContent|innerText)|esc\(/.test(line)), "the objective is set with textContent or esc()");
});
