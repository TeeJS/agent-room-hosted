// Runs install.sh for real, each time in its own temporary home folder. It needs symbolic links,
// so .github/workflows/install-sh.yml runs it on macOS and Linux. On macOS it uses /bin/bash
// (version 3.2), the oldest Bash the installer has to work with.
// On Windows it is skipped, because Git Bash is slow. To run it there anyway, set
// AGENT_ROOM_TEST_INSTALL_SH=1.
import "./test_home.mjs";
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const WINDOWS = process.platform === "win32";
const BASH = WINDOWS ? "C:\\Program Files\\Git\\bin\\bash.exe" : "/bin/bash";
const skip = WINDOWS && process.env.AGENT_ROOM_TEST_INSTALL_SH !== "1" && "runs on macOS and Linux";
const SHARED = ".agents", CLAUDE = ".claude", CODEX = ".codex", GEMINI = path.join(".gemini", "config");
const OLD = "an old copy";
let work, source, count = 0;

// A copy of the files the installer needs, so a test can also break one of them.
function makeSource(name) {
  const dir = path.join(work, name);
  for (const item of [".skill-version", "SKILL.md", "agents", "skill", "examples", "scripts"]) fs.cpSync(path.join(REPO, item), path.join(dir, item), { recursive: true });
  fs.writeFileSync(path.join(dir, "install.sh"), fs.readFileSync(path.join(REPO, "install.sh"), "utf8").replace(/\r\n/g, "\n"));
  return dir;
}

before(() => {
  if (skip) return;
  work = fs.mkdtempSync(path.join(os.tmpdir(), "arh-install-"));
  source = makeSource("source");
  console.log(spawnSync(BASH, ["--version"], { encoding: "utf8" }).stdout.split("\n")[0]);
});
after(() => { if (work) fs.rmSync(work, { recursive: true, force: true }); });

function makeHome(...hosts) {
  const home = path.join(work, `home-${++count}`);
  for (const host of ["", ...hosts]) fs.mkdirSync(path.join(home, host), { recursive: true });
  const at = (host) => path.join(home, host, "skills", "agent-room");
  const text = (host) => { try { return fs.readFileSync(path.join(at(host), "SKILL.md"), "utf8"); } catch { return null; } };
  const kept = (host) => { try { return fs.readdirSync(path.join(home, host, "skills-backups")).sort(); } catch { return []; } };
  return {
    home, at, kept,
    copy(host) { fs.mkdirSync(at(host), { recursive: true }); fs.writeFileSync(path.join(at(host), "SKILL.md"), OLD); },
    link(from, to) { fs.mkdirSync(path.dirname(from), { recursive: true }); fs.symlinkSync(to, from, "dir"); },
    // A file where Antigravity's config folder belongs makes the last step of the install fail.
    blockLastStep() { fs.mkdirSync(path.join(home, ".gemini"), { recursive: true }); fs.writeFileSync(path.join(home, GEMINI), "in the way"); },
    client(version) {
      const bin = path.join(home, ".agent-room", "bin");
      fs.mkdirSync(bin, { recursive: true });
      fs.writeFileSync(path.join(bin, "agent-room"), `#!/bin/sh\necho "Agent Room ${version} (compiled)"\n`, { mode: 0o755 });
    },
    state(host) {
      const info = fs.lstatSync(at(host), { throwIfNoEntry: false });
      if (!info) return "none";
      const content = text(host);
      const age = content === null ? "broken" : content === OLD ? "old" : content === fs.readFileSync(path.join(REPO, "SKILL.md"), "utf8") ? "new" : "other";
      return `${info.isSymbolicLink() ? "link" : "folder"}, ${age}`;
    },
    run({ from = source, env = {} } = {}) {
      const result = spawnSync(BASH, [path.join(from, "install.sh")], { encoding: "utf8", env: { ...process.env, HOME: home, MSYS: "winsymlinks:nativestrict", ...env } });
      const output = result.stdout + result.stderr;
      assert.doesNotMatch(output, /Could not undo/, output);
      // Whatever happened, nothing half-finished may stay behind.
      for (const host of [SHARED, CLAUDE, CODEX, GEMINI]) assert.deepEqual(kept(host).filter((name) => /staging|oldlink/.test(name)), [], output);
      return { status: result.status, output };
    },
  };
}
const succeeds = ({ status, output }) => assert.equal(status, 0, output);
const fails = ({ status, output }, reason) => { assert.equal(status, 1, output); assert.match(output, reason); };

test("a first install makes one real copy, and links only for the hosts that are installed", { skip }, () => {
  const all = makeHome(CLAUDE, CODEX, ".gemini");
  succeeds(all.run());
  assert.deepEqual([SHARED, CLAUDE, CODEX, GEMINI].map(all.state), ["folder, new", "link, new", "none", "link, new"]);
  const script = path.join(all.at(CLAUDE), "scripts", "agent_room.mjs");
  assert.match(spawnSync(process.execPath, [script, "version"], { encoding: "utf8" }).stdout, /^Agent Room \d+\.\d+\.\d+/, "the installed client runs through the link");

  const none = makeHome();
  succeeds(none.run());
  assert.deepEqual([SHARED, CLAUDE, CODEX, GEMINI].map(none.state), ["folder, new", "none", "none", "none"]);
});

test("an upgrade backs up the three separate copies, and a second run changes only the shared one", { skip }, () => {
  const h = makeHome(".gemini");
  for (const host of [SHARED, CLAUDE, CODEX]) h.copy(host);
  succeeds(h.run());
  const layout = ["folder, new", "link, new", "none", "link, new"];
  assert.deepEqual([SHARED, CLAUDE, CODEX, GEMINI].map(h.state), layout);
  assert.deepEqual([SHARED, CLAUDE, CODEX].map((host) => h.kept(host).length), [1, 1, 1]);
  assert.equal(fs.readFileSync(path.join(h.home, CODEX, "skills-backups", h.kept(CODEX)[0], "SKILL.md"), "utf8"), OLD);
  succeeds(h.run());
  assert.deepEqual([SHARED, CLAUDE, CODEX, GEMINI].map(h.state), layout);
  assert.deepEqual([SHARED, CLAUDE, CODEX].map((host) => h.kept(host).length), [2, 1, 1]);
});

test("the old layout, with Claude linked to the Codex copy, is upgraded", { skip }, () => {
  const h = makeHome(".gemini");
  h.copy(CODEX);
  h.link(h.at(CLAUDE), h.at(CODEX));
  succeeds(h.run());
  assert.deepEqual([SHARED, CLAUDE, CODEX, GEMINI].map(h.state), ["folder, new", "link, new", "none", "link, new"]);
});

test("a host whose skills folder is the shared folder keeps the new copy", { skip }, () => {
  for (const host of [CODEX, CLAUDE]) {
    const h = makeHome(host);
    h.copy(SHARED);
    h.link(path.join(h.home, host, "skills"), path.join(h.home, SHARED, "skills"));
    succeeds(h.run());
    assert.equal(h.state(SHARED), "folder, new");
    assert.equal(h.state(host), "folder, new", `${host} reads the shared folder itself`);
  }
  const h = makeHome();
  h.copy(SHARED);
  const shared = path.join(h.home, SHARED);
  succeeds(h.run({ env: { CODEX_HOME: shared, CLAUDE_HOME: shared } }));
  assert.equal(h.state(SHARED), "folder, new");
});

test("one folder reached by two names is recognized as the same folder", { skip }, () => {
  const h = makeHome();
  h.copy(SHARED);
  const alias = path.join(work, `alias-${count}`);
  fs.symlinkSync(h.home, alias, "dir");
  succeeds(h.run({ env: { HOME: alias, CODEX_HOME: path.join(h.home, SHARED) } }));
  assert.equal(h.state(SHARED), "folder, new");
});

test("an incomplete download changes nothing", { skip }, () => {
  const h = makeHome();
  for (const host of [SHARED, CLAUDE]) h.copy(host);
  const broken = makeSource("broken");
  fs.rmSync(path.join(broken, "SKILL.md"));
  fails(h.run({ from: broken }), /Could not build the new skill folder/);
  assert.deepEqual([SHARED, CLAUDE].map(h.state), ["folder, old", "folder, old"]);
});

test("a failure in the last step puts back every folder and link", { skip }, () => {
  const copies = makeHome();
  for (const host of [SHARED, CLAUDE, CODEX]) copies.copy(host);
  copies.blockLastStep();
  fails(copies.run(), /Putting the previous files back/);
  assert.deepEqual([SHARED, CLAUDE, CODEX].map(copies.state), ["folder, old", "folder, old", "folder, old"]);

  for (const target of [CODEX, SHARED]) {
    const h = makeHome();
    h.copy(target);
    h.link(h.at(CLAUDE), h.at(target));
    const before = fs.readlinkSync(h.at(CLAUDE));
    h.blockLastStep();
    fails(h.run(), /Putting the previous files back/);
    assert.equal(h.state(target), "folder, old");
    assert.equal(h.state(CLAUDE), "link, old");
    assert.equal(fs.readlinkSync(h.at(CLAUDE)), before);
  }
});

test("it refuses to run from inside the installed copy", { skip }, () => {
  const h = makeHome(CLAUDE);
  fs.cpSync(source, h.at(SHARED), { recursive: true });
  fails(h.run({ from: h.at(SHARED) }), /Run this installer from a clone/);
  assert.equal(h.state(SHARED), "folder, new");
  assert.deepEqual(h.kept(SHARED), []);
});

test("runs in the same second keep every backup", { skip }, () => {
  const h = makeHome();
  // Bash reads this file first, so the installer gets a clock that stands still.
  const clock = path.join(h.home, "clock.sh");
  fs.writeFileSync(clock, "date() { echo 20260101-000000; }\n");
  const env = { BASH_ENV: clock };
  for (let i = 0; i < 3; i++) succeeds(h.run({ env }));
  assert.deepEqual(h.kept(SHARED), ["agent-room.backup-20260101-000000", "agent-room.backup-20260101-000000-2"]);
});

test("an old signed client is refused, and one without watch gets a warning", { skip }, () => {
  const h = makeHome();
  h.client("0.14.9");
  fails(h.run(), /Install the signed Agent Room client 0\.15\.0 or newer/);
  assert.equal(h.state(SHARED), "none");
  h.client("0.22.1");
  const older = h.run();
  succeeds(older);
  assert.match(older.output, /older than 0\.23\.0/);
  h.client("0.23.0");
  const current = h.run();
  succeeds(current);
  assert.doesNotMatch(current.output, /older than/);
});
