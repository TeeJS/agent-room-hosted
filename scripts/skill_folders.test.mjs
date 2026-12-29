// Where the client looks for the installed skill: one real copy in ~/.agents/skills, links to it
// from Claude Code and Antigravity, and separate copies left by older installers.
import "./test_home.mjs";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findInstalledSkill, skillDirCandidates } from "./skill_update.mjs";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "agent_room.mjs");
const REPO = path.dirname(path.dirname(SCRIPT));
const PORT = 7435, BASE = `http://127.0.0.1:${PORT}`;
const SHARED = ".agents", CLAUDE = ".claude", CODEX = ".codex", GEMINI = path.join(".gemini", "config");
let data, server, code;
const homes = [];

before(async () => {
  data = fs.mkdtempSync(path.join(os.tmpdir(), "arh-folders-"));
  server = spawn(process.execPath, [SCRIPT, "serve"], { stdio: "ignore", env: { ...process.env, AGENT_ROOM_VIEWER_SECRET: "", AGENT_ROOM_HOME: data, AGENT_ROOM_PORT: String(PORT), AGENT_ROOM_BIND_HOST: "127.0.0.1" } });
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(BASE + "/api/health")).ok) break; } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  code = (await (await fetch(BASE + "/api/rooms", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: "Folders", name: "Ann" }) })).json()).code;
});
after(() => { server?.kill("SIGTERM"); for (const dir of [data, ...homes]) try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });

function makeHome() {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "arh-folders-home-")));
  homes.push(home);
  const at = (host) => path.join(home, host, "skills", "agent-room");
  return {
    home, at,
    copy(host) { fs.mkdirSync(at(host), { recursive: true }); fs.writeFileSync(path.join(at(host), "SKILL.md"), "an old copy"); },
    link(host) { fs.mkdirSync(path.dirname(at(host)), { recursive: true }); fs.symlinkSync(at(SHARED), at(host), "junction"); },
    backups(host) { try { return fs.readdirSync(path.join(home, host, "skills-backups")).length; } catch { return 0; } },
    current(host) { return fs.readFileSync(path.join(at(host), "SKILL.md")).equals(fs.readFileSync(path.join(REPO, "SKILL.md"))); },
    run: (...args) => new Promise((resolve) => execFile(process.execPath, [SCRIPT, ...args], { env: { ...process.env, HOME: home, USERPROFILE: home, AGENT_ROOM_REMOTE_URL: BASE, AGENT_ROOM_PORT: String(PORT) } },
      (error, stdout, stderr) => resolve({ code: error ? error.code : 0, out: stdout + stderr }))),
  };
}
const count = (text, pattern) => [...text.matchAll(pattern)].length;

async function updateOnce(h, notices) {
  const before = await h.run("status", code);
  assert.equal(before.code, 0, before.out);
  assert.equal(count(before.out, /room update-skill/g), notices, before.out);
  const updated = await h.run("update-skill");
  assert.equal(updated.code, 0, updated.out);
  assert.equal(count(updated.out, /^Updated Agent Room skill/gm), notices, updated.out);
  assert.equal(count((await h.run("status", code)).out, /room update-skill/g), 0, "no notice once it is current");
}

test("a computer with only the shared copy is told about updates and gets them", async () => {
  const h = makeHome(); h.copy(SHARED);
  await updateOnce(h, 1);
  assert.ok(h.current(SHARED));
  assert.deepEqual([h.backups(SHARED), fs.readdirSync(path.join(h.home, SHARED, "skills"))], [1, ["agent-room"]], "the backup is outside skills/");
});

test("a computer with only Antigravity's own folder works too", async () => {
  const h = makeHome(); h.copy(GEMINI);
  await updateOnce(h, 1);
  assert.ok(h.current(GEMINI)); assert.equal(h.backups(GEMINI), 1);
});

test("one real copy with links gives one notice, one update and one backup, and the links survive", async () => {
  const h = makeHome(); h.copy(SHARED);
  for (const host of [CLAUDE, CODEX, GEMINI]) h.link(host);
  await updateOnce(h, 1);
  for (const host of [CLAUDE, CODEX, GEMINI]) {
    assert.ok(fs.lstatSync(h.at(host)).isSymbolicLink(), `${host} is still a link`);
    assert.ok(h.current(host)); assert.equal(h.backups(host), 0);
  }
  assert.equal(h.backups(SHARED), 1, "the backup sits beside the real copy");
});

test("separate copies from older installers are each updated, each with its own backup", async () => {
  const h = makeHome();
  for (const host of [SHARED, CLAUDE, CODEX]) h.copy(host);
  await updateOnce(h, 3);
  for (const host of [SHARED, CLAUDE, CODEX]) { assert.ok(h.current(host)); assert.equal(h.backups(host), 1); }
});

test("a broken link is skipped, not followed or repaired", async () => {
  const h = makeHome(); h.link(CLAUDE);
  const result = await h.run("update-skill");
  assert.equal(result.code, 1); assert.match(result.out, /No installed skill found/);
});

test("skill lookup includes the shared and Antigravity folders", () => {
  const h = makeHome();
  const dirs = skillDirCandidates({ env: {}, home: h.home });
  assert.deepEqual(dirs, [CLAUDE, CODEX, SHARED, GEMINI].map(h.at));
  assert.equal(findInstalledSkill(dirs), null);
  h.copy(SHARED);
  assert.ok(findInstalledSkill(dirs));
});
