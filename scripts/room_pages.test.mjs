// Tests for the room's Pages list, the current-plan pin and saved answers.
// Interface under test (from Astra, #193):
//   GET  /api/rooms/CODE/pages      -> { pages: [...], current_plan: null | { id, message_id } }
//        page = { id, message_id, title, filename, content_type, sender, status, ask_id, answer, url }
//        status: shared | open | answered | delivered | dismissed
//   POST /api/rooms/CODE/pin-plan   { name, page_id, message_id }      CLI: pin-plan CODE --name N --page ID --message-id N
//   A new HTML upload must carry a <title>.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "agent_room.mjs");
const PORT = 7396;
const BASE = `http://127.0.0.1:${PORT}`;
let home;
let server;

const api = (method, endpoint, body) => fetch(BASE + endpoint, {
  method, headers: body ? { "content-type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined,
});
const json = async (response) => response.json();

async function waitForHealth(base) {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    try { if ((await fetch(`${base}/api/health`)).ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("server did not become healthy");
}

function startServer(dir, port) {
  return spawn(process.execPath, [SCRIPT, "serve"], {
    env: {
      ...process.env, AGENT_ROOM_HOME: dir, AGENT_ROOM_TRANSCRIPT_DIR: path.join(dir, "transcripts"),
      AGENT_ROOM_ATTACH_DIR: path.join(dir, "attachments"), AGENT_ROOM_PORT: String(port), AGENT_ROOM_BIND_HOST: "127.0.0.1",
    },
    stdio: "ignore",
  });
}

function cliAt(dir, base, port, ...args) {
  return new Promise((resolve) => {
    execFile(process.execPath, [SCRIPT, ...args], {
      env: { ...process.env, AGENT_ROOM_HOME: dir, AGENT_ROOM_REMOTE_URL: base, AGENT_ROOM_PORT: String(port), AGENT_ROOM_TOKEN_FILE: path.join(dir, "no-token") },
    }, (error, stdout, stderr) => resolve({ code: error ? error.code : 0, out: stdout + stderr }));
  });
}
const cli = (...args) => cliAt(home, BASE, PORT, ...args);

before(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "arh-pages-"));
  server = startServer(home, PORT);
  await waitForHealth(BASE);
});
after(() => { if (server) server.kill("SIGTERM"); try { fs.rmSync(home, { recursive: true, force: true }); } catch {} });

// ---- helpers --------------------------------------------------------------------------------------------

const newRoom = async (title = "Pages", extra = {}) => (await json(await api("POST", "/api/rooms", { title, name: "Chair", user_name: "T.J.", ...extra }))).code;

const decisionPage = (title, label = "Start now") =>
  `<title>${title}</title><form data-room-decisions><fieldset><legend>Timing?</legend>` +
  `<label><input type="radio" name="time" value="now">${label}</label></fieldset>` +
  `<textarea name="notes"></textarea><button type="submit">Review choices</button></form>`;
const plainPage = (title) => `<title>${title}</title><main><h1>${title}</h1><p>Read only.</p></main>`;

function writeFile(name, text) { const file = path.join(home, name); fs.writeFileSync(file, text); return file; }

async function upload(code, filename, contentType, bytes, name = "Writer") {
  return api("POST", `/api/rooms/${code}/attachments`, { name, filename, content_type: contentType, data_base64: Buffer.from(bytes).toString("base64") });
}

/** Share a page with a plain message; returns the cli result. */
async function shareHtml(code, filename, html, name = "Writer") {
  const file = writeFile(filename, html);
  return cli("send", code, "--name", name, "--message", `Sharing ${filename}`, "--attach", file);
}
/** Ask a question with a decision page attached; returns the ask id. */
async function askWithPage(code, filename, html, name = "Writer", question = "What timing?") {
  const file = writeFile(filename, html);
  const result = await cli("ask", code, "--name", name, "--message", question, "--attach", file);
  assert.equal(result.code, 0, result.out);
  return Number(/Asked #(\d+)/.exec(result.out)[1]);
}
const pagesOf = async (code) => json(await api("GET", `/api/rooms/${code}/pages`));
const byTitle = (list, title) => list.pages.find((page) => page.title === title);
const answer = (code, askId, pageId, choices = [["now"]], notes = "") =>
  api("POST", `/api/rooms/${code}/asks/${askId}/answer`, { page_id: pageId, choices, notes });

// ---- list --------------------------------------------------------------------------------------------------

test("a room with no pages returns an empty list and no current plan", async () => {
  const code = await newRoom();
  const response = await api("GET", `/api/rooms/${code}/pages`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /^application\/json/);
  assert.deepEqual(await response.json(), { pages: [], current_plan: null });
});

test("the list has every shared page, newest first, with title, sender, status and ask number", async () => {
  const code = await newRoom();
  assert.equal((await shareHtml(code, "first.html", plainPage("First notes"), "Astra")).code, 0);
  const askId = await askWithPage(code, "second.html", decisionPage("Second decision"), "Sonnet");
  assert.equal((await shareHtml(code, "third.html", plainPage("Third notes"), "Astra")).code, 0);

  const list = await pagesOf(code);
  assert.deepEqual(list.pages.map((p) => p.title), ["Third notes", "Second decision", "First notes"], "newest first");
  const [third, second, first] = list.pages;
  assert.equal(first.sender, "Astra");
  assert.equal(first.status, "shared");
  assert.equal(first.ask_id ?? null, null);
  assert.equal(first.filename, "first.html");
  assert.equal(first.content_type, "text/html");
  assert.equal(second.sender, "Sonnet");
  assert.equal(second.status, "open", "waiting for the human");
  assert.equal(second.ask_id, askId);
  assert.equal(third.status, "shared");
  for (const page of list.pages) {
    assert.ok(page.id && page.message_id && page.url, "each entry can be opened and pinned");
    assert.ok(page.url.includes(page.id), "the link points at that page");
  }
  assert.equal(list.current_plan, null);
});

test("an answered page stays in the list with the human's exact choices and notes, after it has left Needs you", async () => {
  const code = await newRoom();
  const askId = await askWithPage(code, "timing.html", decisionPage("Review timing", "Start now"));
  const before = byTitle(await pagesOf(code), "Review timing");
  assert.equal(before.status, "open");

  const note = "Next sprint, after the freeze. Don't forget <b>QA</b> & \"sign-off\".";
  const confirmed = await answer(code, askId, before.id, [["now"]], note);
  assert.equal(confirmed.status, 200, await confirmed.clone().text());

  const room = await json(await api("GET", `/api/rooms/${code}`));
  assert.equal(room.asks.length, 0, "Needs you is empty again");

  const after = byTitle(await pagesOf(code), "Review timing");
  assert.ok(after, "still listed");
  assert.ok(["answered", "delivered"].includes(after.status), `status was ${after.status}`);
  assert.equal(after.ask_id, askId);
  assert.match(String(after.answer), /Timing\?/);
  assert.match(String(after.answer), /Start now/, "the chosen option's wording");
  assert.ok(String(after.answer).includes(note), "his notes verbatim, characters and all");
});

test("a dismissed question shows as dismissed and keeps its page", async () => {
  const code = await newRoom();
  const askId = await askWithPage(code, "later.html", decisionPage("Maybe later"));
  const dismiss = await api("POST", `/api/rooms/${code}/asks/${askId}/dismiss`, {});
  assert.equal(dismiss.status, 200);
  const page = byTitle(await pagesOf(code), "Maybe later");
  assert.equal(page.status, "dismissed");
});

test("pages belong to their own room only", async () => {
  const [a, b] = [await newRoom("A"), await newRoom("B")];
  await shareHtml(a, "only-a.html", plainPage("Only in A"));
  assert.equal((await pagesOf(a)).pages.length, 1);
  assert.deepEqual((await pagesOf(b)).pages, []);
  assert.equal((await api("GET", `/api/rooms/AM-NOSUCHROOM0000000000000/pages`)).status, 404);
});

test("images and documents shared in the room are listed too, as shared files that cannot be pinned", async () => {
  const code = await newRoom();
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1EAAAAASUVORK5CYII=", "base64");
  const image = await json(await upload(code, "pic.png", "image/png", png));
  const notes = await upload(code, "notes.md", "text/markdown", "# Notes\n");
  assert.equal(notes.status, 201);
  // an upload alone is not shared in the room until a message carries it
  assert.deepEqual((await pagesOf(code)).pages, [], "uploaded but not yet sent in any message: not listed");
  const sent = await api("POST", `/api/rooms/${code}/messages`, { name: "Writer", content: "files", attachments: [image.id] });
  assert.equal(sent.status, 201, await sent.clone().text());
  await shareHtml(code, "real.html", plainPage("The real page"));

  const list = await pagesOf(code);
  assert.deepEqual(list.pages.map((p) => p.content_type), ["text/html", "image/png"], "newest first, the image is listed");
  const file = list.pages.find((p) => p.content_type === "image/png");
  assert.equal(file.status, "shared");
  assert.equal(file.filename, "pic.png");
  assert.ok(file.title && file.url, "a name to show and a link to open");
  const refused = await api("POST", `/api/rooms/${code}/pin-plan`, { name: "Writer", page_id: file.id, message_id: file.message_id });
  assert.ok([400, 404].includes(refused.status), "an image is not a plan");
  assert.equal((await pagesOf(code)).current_plan, null);
});

test("pages stay listed when the room is closed", async () => {
  const code = await newRoom();
  await shareHtml(code, "keep.html", plainPage("Keep me"));
  const closed = await cli("close", code, "--name", "Chair", "--summary", "done");
  assert.equal(closed.code, 0, closed.out);
  const response = await api("GET", `/api/rooms/${code}/pages`);
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).pages.map((p) => p.title), ["Keep me"]);
});

test("the list stays complete and quick in a busy room (500 messages)", async () => {
  const code = await newRoom("Busy");
  await shareHtml(code, "early.html", plainPage("Early plan"));
  for (let start = 0; start < 500; start += 50) {
    const batch = await Promise.all(Array.from({ length: 50 }, (_, i) =>
      api("POST", `/api/rooms/${code}/messages`, { name: `Agent${(start + i) % 7}`, content: `chatter ${start + i}` })));
    assert.ok(batch.every((r) => r.status === 201));
  }
  await shareHtml(code, "late.html", plainPage("Late plan"));
  const started = Date.now();
  const list = await pagesOf(code);
  assert.ok(Date.now() - started < 2000, "listing does not scan slowly");
  assert.deepEqual(list.pages.map((p) => p.title), ["Late plan", "Early plan"]);
});

// ---- titles --------------------------------------------------------------------------------------------

test("a new HTML page without a title is refused with a plain message, and nothing is stored", async () => {
  const code = await newRoom();
  const untitled = "<main><h1>No title tag</h1><p>Hello</p></main>";
  const refused = await upload(code, "untitled.html", "text/html", untitled);
  assert.equal(refused.status, 400);
  assert.match((await refused.json()).error, /title/i);
  const blank = await upload(code, "blank.html", "text/html", "<title>   </title><main>x</main>");
  assert.equal(blank.status, 400);
  assert.match((await blank.json()).error, /title/i);

  const viaCli = await cli("send", code, "--name", "Writer", "--message", "here", "--attach", writeFile("untitled.html", untitled));
  assert.notEqual(viaCli.code, 0);
  assert.match(viaCli.out, /title/i);
  assert.deepEqual((await pagesOf(code)).pages, []);

  const fine = await upload(code, "titled.html", "text/html", "<title>Now titled</title><main>x</main>");
  assert.equal(fine.status, 201);
});

test("a hostile title is data: returned verbatim as JSON and never written into the viewer's HTML", async () => {
  const code = await newRoom();
  const hostile = `<img src=x onerror=alert(1)> "quoted" & 'single'`;
  const sent = await upload(code, "evil.html", "text/html", `<title>${hostile.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</title><main>x</main>`);
  assert.equal(sent.status, 201, await sent.clone().text());
  await cli("send", code, "--name", "Writer", "--message", "see page", "--attach", writeFile("evil2.html", `<title>${hostile.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</title><main>x</main>`));
  const list = await pagesOf(code);
  for (const page of list.pages) assert.equal(page.title, hostile, "title stored as data, not rewritten");
  const viewer = await (await api("GET", `/rooms/${code}`)).text();
  assert.ok(!viewer.includes("onerror=alert(1)"), "the served viewer never contains the raw title");
});

// ---- current plan ----------------------------------------------------------------------------------------

test("pin a page as the current plan; a newer pin replaces it and the old page stays in the list", async () => {
  const code = await newRoom();
  await shareHtml(code, "v1.html", plainPage("Plan v1"), "Astra");
  await shareHtml(code, "v2.html", plainPage("Plan v2"), "Astra");
  const list = await pagesOf(code);
  const v1 = byTitle(list, "Plan v1"), v2 = byTitle(list, "Plan v2");

  const pinned = await api("POST", `/api/rooms/${code}/pin-plan`, { name: "Astra", page_id: v1.id, message_id: v1.message_id });
  assert.equal(pinned.status, 200, await pinned.clone().text());
  assert.deepEqual((await pagesOf(code)).current_plan, { id: v1.id, message_id: v1.message_id });

  const replaced = await api("POST", `/api/rooms/${code}/pin-plan`, { name: "Astra", page_id: v2.id, message_id: v2.message_id });
  assert.equal(replaced.status, 200);
  const after = await pagesOf(code);
  assert.deepEqual(after.current_plan, { id: v2.id, message_id: v2.message_id }, "only one current plan");
  assert.deepEqual(after.pages.map((p) => p.title).sort(), ["Plan v1", "Plan v2"], "older version stays in the list");
});

test("the pin-plan command pins a page and says so plainly", async () => {
  const code = await newRoom();
  await shareHtml(code, "plan.html", plainPage("CLI plan"));
  const page = byTitle(await pagesOf(code), "CLI plan");
  const result = await cli("pin-plan", code, "--name", "Writer", "--page", page.id, "--message-id", String(page.message_id));
  assert.equal(result.code, 0, result.out);
  assert.deepEqual((await pagesOf(code)).current_plan, { id: page.id, message_id: page.message_id });
  const missing = await cli("pin-plan", code, "--name", "Writer");
  assert.notEqual(missing.code, 0);
  assert.ok(missing.out.trim().length > 0, "an error that says what is missing");
});

test("a pin must name a real HTML page in this room; anything else is refused and the old pin stays", async () => {
  const [code, other] = [await newRoom("Mine"), await newRoom("Other")];
  await shareHtml(code, "mine.html", plainPage("My plan"));
  await shareHtml(other, "theirs.html", plainPage("Their plan"));
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1EAAAAASUVORK5CYII=", "base64");
  const image = await json(await upload(code, "pic.png", "image/png", png));
  const mine = byTitle(await pagesOf(code), "My plan");
  const theirs = byTitle(await pagesOf(other), "Their plan");
  const pin = (body) => api("POST", `/api/rooms/${code}/pin-plan`, { name: "Writer", ...body });

  assert.equal((await pin({ page_id: mine.id, message_id: mine.message_id })).status, 200);
  const current = { id: mine.id, message_id: mine.message_id };

  assert.equal((await pin({ page_id: theirs.id, message_id: theirs.message_id })).status, 404, "another room's page");
  assert.equal((await pin({ page_id: "nope", message_id: mine.message_id })).status, 404, "unknown page");
  assert.equal((await pin({ page_id: mine.id, message_id: 99999 })).status, 404, "message that does not exist");
  assert.equal((await pin({ page_id: mine.id })).status, 400, "missing message_id");
  assert.equal((await pin({ message_id: mine.message_id })).status, 400, "missing page_id");
  const asImage = await pin({ page_id: image.id, message_id: mine.message_id });
  assert.ok([400, 404].includes(asImage.status), "an image is not a plan");

  assert.deepEqual((await pagesOf(code)).current_plan, current, "the refused pins changed nothing");
  assert.equal((await pagesOf(other)).current_plan, null);
});

test("pinning does not rewrite the transcript", async () => {
  const code = await newRoom();
  await shareHtml(code, "plan.html", plainPage("Quiet plan"));
  const page = byTitle(await pagesOf(code), "Quiet plan");
  const before = (await json(await api("GET", `/api/rooms/${code}`))).messages.length;
  await api("POST", `/api/rooms/${code}/pin-plan`, { name: "Writer", page_id: page.id, message_id: page.message_id });
  const after = (await json(await api("GET", `/api/rooms/${code}`))).messages.length;
  assert.equal(after, before, "no extra message appears");
});

test("the pin and the answers survive a server restart", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "arh-pages-restart-"));
  const port = 7395, base = `http://127.0.0.1:${port}`;
  let proc = startServer(dir, port);
  try {
    await waitForHealth(base);
    const call = (method, endpoint, body) => fetch(base + endpoint, { method, headers: body ? { "content-type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
    const code = (await (await call("POST", "/api/rooms", { title: "Restart", name: "Chair", user_name: "T.J." })).json()).code;
    const file = path.join(dir, "keep.html");
    fs.writeFileSync(file, decisionPage("Survivor"));
    const asked = await cliAt(dir, base, port, "ask", code, "--name", "Writer", "--message", "Pick", "--attach", file);
    assert.equal(asked.code, 0, asked.out);
    const askId = Number(/Asked #(\d+)/.exec(asked.out)[1]);
    let list = await (await call("GET", `/api/rooms/${code}/pages`)).json();
    const page = list.pages[0];
    assert.equal((await call("POST", `/api/rooms/${code}/asks/${askId}/answer`, { page_id: page.id, choices: [["now"]], notes: "kept" })).status, 200);
    assert.equal((await call("POST", `/api/rooms/${code}/pin-plan`, { name: "Writer", page_id: page.id, message_id: page.message_id })).status, 200);

    proc.kill("SIGTERM");
    await new Promise((resolve) => proc.once("exit", resolve));
    proc = startServer(dir, port);
    await waitForHealth(base);

    list = await (await call("GET", `/api/rooms/${code}/pages`)).json();
    assert.deepEqual(list.current_plan, { id: page.id, message_id: page.message_id });
    assert.equal(list.pages.length, 1);
    assert.ok(["answered", "delivered"].includes(list.pages[0].status));
    assert.ok(String(list.pages[0].answer).includes("kept"));
  } finally {
    proc.kill("SIGTERM");
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

// ---- viewer wiring (names from #193) ---------------------------------------------------------------------

test("the viewer has the header buttons and the dialog, and renders page text only through the escaper", async () => {
  const code = await newRoom();
  const html = await (await api("GET", `/rooms/${code}`)).text();
  for (const id of ["pages", "openPlan", "pagesDialog"]) assert.match(html, new RegExp(`id=["']${id}["']`), `#${id} is in the viewer`);
  // Whatever builds the list must not put raw page fields into markup: every title/sender/filename/answer goes through esc().
  const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join("\n");
  const template = /\$\{\s*(?:p|page|item|entry)\.(?:title|sender|filename|answer)\s*\}/;
  assert.ok(!template.test(scripts), "a page field is interpolated into a template without esc()");
});
