// Tests for scripts/skill_update.mjs (the skill-update logic). No network, no server.
import "./test_home.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import {
  SKILL_VERSION_FILE, compareVersions, skillVersionOk, isAllowedSkillPath, buildManifest,
  validateManifest, planUpdate, applyUpdate, readInstalledVersion, skillDirCandidates,
  findInstalledSkill, versionNotice,
} from "./skill_update.mjs";

const sha = (text) => crypto.createHash("sha256").update(text).digest("hex");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "skill-update-"));
const write = (root, rel, text) => { const f = path.join(root, ...rel.split("/")); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
const read = (root, rel) => fs.readFileSync(path.join(root, ...rel.split("/")), "utf8");
const exists = (root, rel) => fs.existsSync(path.join(root, ...rel.split("/")));
const tree = (root, rel = "") => fs.readdirSync(path.join(root, rel), { withFileTypes: true })
  .flatMap((e) => (e.isDirectory() ? tree(root, rel ? `${rel}/${e.name}` : e.name) : [`${rel ? rel + "/" : ""}${e.name}`])).sort();

// A source tree like the repo root: skill text + code the updater must never publish.
function makeSource() {
  const src = tmp();
  write(src, "SKILL.md", "# Skill v2\n");
  write(src, "agents/openai.yaml", "name: agent-room\n");
  write(src, "skill/diagrams/AUTHORING.md", "# Authoring v2\n");
  write(src, "skill/diagrams/templates/decision-page.html", "<!doctype html><title>t</title>");
  write(src, "skill/diagrams/UPSTREAM-LICENSE", "MIT\n");
  write(src, "skill/diagrams/.upstream-sha", "abc123\n");
  write(src, "examples/speed-charter.room-report.json", "{}\n");
  write(src, "scripts/agent_room.mjs", "// code, never published\n");
  write(src, "scripts/vendor/parse5/index.js", "// vendor\n");
  write(src, "install.ps1", "# installer\n");
  return src;
}

// An installed skill from an older release, with its own code that must survive an update.
function makeInstalled(version = "0.14.0") {
  const root = tmp();
  const dir = path.join(root, "skills", "agent-room");
  write(dir, "SKILL.md", "# Skill v1\n");
  write(dir, "skill/diagrams/AUTHORING.md", "# Authoring v1\n");
  write(dir, "skill/diagrams/old-guide.md", "# removed upstream\n");
  write(dir, "scripts/agent_room.mjs", "// installed client, must not be touched\n");
  write(dir, "scripts/vendor/parse5/index.js", "// installed vendor\n");
  if (version) write(dir, SKILL_VERSION_FILE, `${version}\n`);
  return { root, dir, backups: path.join(root, "skills-backups") };
}

const readerFor = (src) => (p) => fs.readFileSync(path.join(src, ...p.split("/")));

test("versions compare numerically and unknown versions never block", () => {
  assert.equal(compareVersions("0.14.0", "0.15.0"), -1);
  assert.equal(compareVersions("0.15.0", "0.15.0"), 0);
  assert.equal(compareVersions("0.100.0", "0.15.0"), 1);
  assert.equal(compareVersions("v1.0.0", "0.99.99"), 1);
  assert.equal(compareVersions("junk", "0.15.0"), null);
  assert.equal(skillVersionOk("0.14.0", "0.15.0"), false);
  assert.equal(skillVersionOk("0.15.0", "0.15.0"), true);
  assert.equal(skillVersionOk("0.16.1", "0.15.0"), true);
  assert.equal(skillVersionOk(null, "0.15.0"), true);       // unknown: never block
  assert.equal(skillVersionOk("0.14.0", undefined), true);  // old server: never block
});

test("the allowlist takes skill text and refuses code, executables, and odd paths", () => {
  for (const ok of ["SKILL.md", "agents/openai.yaml", "skill/diagrams/AUTHORING.md", "skill/diagrams/templates/decision-page.html",
    "skill/diagrams/UPSTREAM-LICENSE", "skill/diagrams/.upstream-sha", "examples/x.room-report.json", "examples/notes.txt"]) {
    assert.equal(isAllowedSkillPath(ok), true, ok);
  }
  for (const bad of ["scripts/agent_room.mjs", "scripts/vendor/parse5/index.js", "install.ps1", "install.sh", "skill/run.sh", "skill/x.ps1",
    "skill/x.mjs", "skill/x.js", "skill/x.exe", "skill/x.bat", "skill/x.cmd", "skill/x.py", "skill/x.dll", "skill/x.png",
    "../SKILL.md", "skill/../../x.md", "/etc/passwd", "C:/x.md", "skill\\x.md", "skill//x.md", "skill/./x.md", "", "skill", "agents",
    "other/x.md", "skill/.hidden.md", "SKILL.md/x", "skill/x.md\0", "skill/x\n.md", "Skill.md/../../a"]) {
    assert.equal(isAllowedSkillPath(bad), false, JSON.stringify(bad));
  }
  assert.equal(isAllowedSkillPath(undefined), false);
  assert.equal(isAllowedSkillPath("skill/" + "a".repeat(300) + ".md"), false);
});

test("buildManifest fingerprints only the allowed text files, sorted, with sizes", () => {
  const src = makeSource();
  const m = buildManifest(src, "0.15.0");
  assert.equal(m.version, "0.15.0");
  assert.deepEqual(m.files.map((f) => f.path), [
    "SKILL.md", "agents/openai.yaml", "examples/speed-charter.room-report.json",
    "skill/diagrams/.upstream-sha", "skill/diagrams/AUTHORING.md", "skill/diagrams/UPSTREAM-LICENSE", "skill/diagrams/templates/decision-page.html",
  ]);
  const skill = m.files.find((f) => f.path === "SKILL.md");
  assert.equal(skill.sha256, sha("# Skill v2\n"));
  assert.equal(skill.size, 11);
  assert.deepEqual(validateManifest(m), { ok: true });
});

test("buildManifest never follows links out of the tree and skips oversized files", (t) => {
  const src = makeSource();
  const outside = tmp();
  write(outside, "secret.md", "SECRET\n");
  try { fs.symlinkSync(outside, path.join(src, "skill", "escape"), "junction"); } catch { t.diagnostic("links unavailable here; link half skipped"); }
  write(src, "skill/diagrams/huge.md", "x".repeat(2 * 1024 * 1024 + 1));
  const paths = buildManifest(src, "0.15.0").files.map((f) => f.path);
  assert.ok(!paths.some((p) => p.includes("escape") || p.includes("secret")), "must not list files reached through a link");
  assert.ok(!paths.includes("skill/diagrams/huge.md"), "oversized file is skipped");
});

test("validateManifest rejects bad manifests, with a reason", () => {
  const good = { version: "0.15.0", files: [{ path: "SKILL.md", sha256: sha("x"), size: 1 }] };
  assert.equal(validateManifest(good).ok, true);
  const cases = [
    [null, /object/], [[], /object/], [{ ...good, version: "latest" }, /version/], [{ ...good, files: [] }, /no files/],
    [{ ...good, files: "nope" }, /no files/],
    [{ ...good, files: [{ path: "scripts/agent_room.mjs", sha256: sha("x") }, ...good.files] }, /not allowed/],
    [{ ...good, files: [{ path: "../SKILL.md", sha256: sha("x") }] }, /not allowed/],
    [{ ...good, files: [...good.files, { path: "SKILL.md", sha256: sha("y") }] }, /Duplicate/],
    [{ ...good, files: [{ path: "SKILL.md", sha256: "ABC" }] }, /sha256/],
    [{ ...good, files: [{ path: "SKILL.md", sha256: sha("x"), size: -1 }] }, /size/],
    [{ ...good, files: [{ path: "agents/a.yaml", sha256: sha("x") }] }, /include SKILL\.md/],
    [{ ...good, files: [{ path: "SKILL.md", sha256: sha("x"), size: 1.5 }] }, /size/],
    [{ ...good, files: [null] }, /object/],
  ];
  for (const [manifest, pattern] of cases) {
    const r = validateManifest(manifest);
    assert.equal(r.ok, false, JSON.stringify(manifest));
    assert.match(r.error, pattern);
  }
  const many = { version: "0.15.0", files: Array.from({ length: 501 }, (_, i) => ({ path: `skill/f${i}.md`, sha256: sha("x") })) };
  assert.match(validateManifest(many).error, /limit/);
});

test("planUpdate lists adds, replaces, removes and unchanged, and never lists code for removal", () => {
  const src = makeSource();
  const { dir } = makeInstalled();
  write(dir, "agents/openai.yaml", "name: agent-room\n"); // identical to the new one
  const plan = planUpdate(dir, buildManifest(src, "0.15.0"));
  assert.deepEqual(plan.replace, ["SKILL.md", "skill/diagrams/AUTHORING.md"]);
  assert.deepEqual(plan.unchanged, ["agents/openai.yaml"]);
  assert.ok(plan.add.includes("skill/diagrams/templates/decision-page.html"));
  assert.deepEqual(plan.remove, ["skill/diagrams/old-guide.md"]);
  assert.ok(![...plan.add, ...plan.replace, ...plan.remove, ...plan.unchanged].some((p) => p.startsWith("scripts/")));
});

test("applyUpdate swaps the text in, keeps the installed code, backs up the old skill and writes the version", async () => {
  const src = makeSource();
  const { root, dir, backups } = makeInstalled();
  const result = await applyUpdate({ skillDir: dir, backupsDir: backups, manifest: buildManifest(src, "0.15.0"), readFile: readerFor(src), stamp: "20260101-000000" });

  assert.equal(result.version, "0.15.0");
  assert.equal(read(dir, "SKILL.md"), "# Skill v2\n");
  assert.equal(read(dir, "skill/diagrams/AUTHORING.md"), "# Authoring v2\n");
  assert.equal(read(dir, "skill/diagrams/templates/decision-page.html"), "<!doctype html><title>t</title>");
  assert.equal(exists(dir, "skill/diagrams/old-guide.md"), false, "a file dropped upstream is removed");
  assert.equal(read(dir, "scripts/agent_room.mjs"), "// installed client, must not be touched\n", "code is never replaced");
  assert.equal(read(dir, "scripts/vendor/parse5/index.js"), "// installed vendor\n");
  assert.equal(readInstalledVersion(dir), "0.15.0");

  // The backup is the complete old skill, outside skills/.
  assert.equal(result.backup, path.join(backups, "agent-room.backup-20260101-000000"));
  assert.equal(read(result.backup, "SKILL.md"), "# Skill v1\n");
  assert.equal(read(result.backup, "skill/diagrams/old-guide.md"), "# removed upstream\n");
  assert.equal(readInstalledVersion(result.backup), "0.14.0");
  assert.ok(!result.backup.startsWith(path.join(root, "skills", "agent-room")), "backup is not inside the live skill");
  assert.deepEqual(fs.readdirSync(path.join(root, "skills")), ["agent-room"], "no second skill folder appears under skills/");
  assert.ok(!fs.readdirSync(backups).some((n) => n.startsWith(".staging")), "staging folder is cleaned up");
});

test("applyUpdate accepts an async readFile and strings or Uint8Array bytes", async () => {
  const src = makeSource();
  const { dir, backups } = makeInstalled();
  const readFile = async (p) => { await new Promise((r) => setTimeout(r, 1)); return new Uint8Array(fs.readFileSync(path.join(src, ...p.split("/")))); };
  await applyUpdate({ skillDir: dir, backupsDir: backups, manifest: buildManifest(src, "0.15.0"), readFile, stamp: "s1" });
  assert.equal(read(dir, "SKILL.md"), "# Skill v2\n");
});

test("a fingerprint mismatch changes nothing: no backup, no staging, installed skill intact", async () => {
  const src = makeSource();
  const { dir, backups } = makeInstalled();
  const before = tree(dir);
  const manifest = buildManifest(src, "0.15.0");
  const tampered = (p) => (p === "skill/diagrams/AUTHORING.md" ? Buffer.from("# Authoring EVIL\n") : fs.readFileSync(path.join(src, ...p.split("/"))));
  await assert.rejects(applyUpdate({ skillDir: dir, backupsDir: backups, manifest, readFile: tampered, stamp: "s2" }), /AUTHORING\.md: (fingerprint mismatch|expected \d+ bytes)/);
  assert.deepEqual(tree(dir), before);
  assert.equal(read(dir, "SKILL.md"), "# Skill v1\n");
  assert.equal(readInstalledVersion(dir), "0.14.0");
  assert.deepEqual(fs.existsSync(backups) ? fs.readdirSync(backups) : [], []);
});

test("same-size tampering is caught by the fingerprint alone", async () => {
  const src = makeSource();
  const { dir, backups } = makeInstalled();
  const manifest = buildManifest(src, "0.15.0");
  const flipped = (p) => (p === "SKILL.md" ? Buffer.from("# Skill vX\n") : fs.readFileSync(path.join(src, ...p.split("/"))));
  await assert.rejects(applyUpdate({ skillDir: dir, backupsDir: backups, manifest, readFile: flipped }), /SKILL\.md: fingerprint mismatch/);
  assert.equal(read(dir, "SKILL.md"), "# Skill v1\n");
});

test("a failing download changes nothing", async () => {
  const src = makeSource();
  const { dir, backups } = makeInstalled();
  const before = tree(dir);
  const readFile = (p) => { if (p.startsWith("examples/")) throw new Error("HTTP 502"); return fs.readFileSync(path.join(src, ...p.split("/"))); };
  await assert.rejects(applyUpdate({ skillDir: dir, backupsDir: backups, manifest: buildManifest(src, "0.15.0"), readFile }), /HTTP 502/);
  assert.deepEqual(tree(dir), before);
  assert.deepEqual(fs.existsSync(backups) ? fs.readdirSync(backups) : [], []);
});

test("a manifest naming code is refused before anything is fetched", async () => {
  const src = makeSource();
  const { dir, backups } = makeInstalled();
  let fetched = 0;
  const manifest = buildManifest(src, "0.15.0");
  manifest.files.push({ path: "scripts/agent_room.mjs", sha256: sha("// evil\n"), size: 8 });
  await assert.rejects(applyUpdate({ skillDir: dir, backupsDir: backups, manifest, readFile: () => { fetched += 1; return Buffer.from(""); } }), /not allowed/);
  assert.equal(fetched, 0);
  assert.equal(read(dir, "scripts/agent_room.mjs"), "// installed client, must not be touched\n");
});

test("size and file-size limits are enforced on the bytes actually received", async () => {
  const src = makeSource();
  const { dir, backups } = makeInstalled();
  const manifest = buildManifest(src, "0.15.0");
  manifest.files.find((f) => f.path === "SKILL.md").size = 3; // lies about its size
  await assert.rejects(applyUpdate({ skillDir: dir, backupsDir: backups, manifest, readFile: readerFor(src) }), /expected 3 bytes/);
  assert.equal(read(dir, "SKILL.md"), "# Skill v1\n");
});

test("if the final swap fails, the original skill is restored and staging is removed", async () => {
  const src = makeSource();
  const { dir, backups } = makeInstalled();
  const before = tree(dir);
  let renames = 0;
  const flaky = { ...fs, renameSync: (a, b) => { renames += 1; if (renames === 2) throw new Error("disk says no"); return fs.renameSync(a, b); } };
  await assert.rejects(applyUpdate({ skillDir: dir, backupsDir: backups, manifest: buildManifest(src, "0.15.0"), readFile: readerFor(src), stamp: "s3", fsImpl: flaky }), /disk says no/);
  assert.deepEqual(tree(dir), before);
  assert.equal(read(dir, "SKILL.md"), "# Skill v1\n");
  assert.equal(readInstalledVersion(dir), "0.14.0");
  assert.ok(!fs.readdirSync(backups).some((n) => n.startsWith(".staging")), "staging removed");
});

test("applyUpdate refuses a folder that is not an installed skill, and a reused stamp", async () => {
  const src = makeSource();
  const empty = tmp();
  const manifest = buildManifest(src, "0.15.0");
  await assert.rejects(applyUpdate({ skillDir: empty, backupsDir: path.join(empty, "b"), manifest, readFile: readerFor(src) }), /not an installed skill/);
  const { dir, backups } = makeInstalled();
  fs.mkdirSync(path.join(backups, "agent-room.backup-dup"), { recursive: true });
  await assert.rejects(applyUpdate({ skillDir: dir, backupsDir: backups, manifest, readFile: readerFor(src), stamp: "dup" }), /already has/);
  assert.equal(read(dir, "SKILL.md"), "# Skill v1\n");
  await assert.rejects(applyUpdate({ skillDir: dir, backupsDir: backups, manifest, readFile: "nope" }), /readFile/);
});

test("a skill folder that is a link is updated where it really lives", async (t) => {
  const src = makeSource();
  const { root, dir: realDir, backups } = makeInstalled();
  const linkRoot = tmp();
  const link = path.join(linkRoot, "agent-room");
  try { fs.symlinkSync(realDir, link, "junction"); } catch { t.skip("links unavailable here"); return; }
  const result = await applyUpdate({ skillDir: link, backupsDir: backups, manifest: buildManifest(src, "0.15.0"), readFile: readerFor(src), stamp: "s4" });
  assert.equal(read(realDir, "SKILL.md"), "# Skill v2\n");
  assert.equal(read(link, "SKILL.md"), "# Skill v2\n", "the link still resolves");
  assert.equal(read(result.backup, "SKILL.md"), "# Skill v1\n");
  assert.ok(fs.lstatSync(link).isSymbolicLink(), "the link itself was not replaced");
  void root;
});

test("an update from a version-less install writes .skill-version, and rerunning changes nothing more", async () => {
  const src = makeSource();
  const { dir, backups } = makeInstalled(null);
  assert.equal(readInstalledVersion(dir), null);
  const manifest = buildManifest(src, "0.15.0");
  await applyUpdate({ skillDir: dir, backupsDir: backups, manifest, readFile: readerFor(src), stamp: "a" });
  assert.equal(readInstalledVersion(dir), "0.15.0");
  const plan = planUpdate(dir, manifest);
  assert.deepEqual([plan.add, plan.replace, plan.remove], [[], [], []]);
});

test("readInstalledVersion ignores junk", () => {
  const { dir } = makeInstalled(null);
  write(dir, SKILL_VERSION_FILE, "not a version\n");
  assert.equal(readInstalledVersion(dir), null);
  write(dir, SKILL_VERSION_FILE, "v0.15.2\n");
  assert.equal(readInstalledVersion(dir), "0.15.2");
  assert.equal(readInstalledVersion(path.join(dir, "missing")), null);
});

test("skillDirCandidates and findInstalledSkill locate the installed skill", () => {
  const home = tmp();
  const claude = path.join(home, ".claude", "skills", "agent-room");
  const codex = path.join(home, ".codex", "skills", "agent-room");
  write(claude, "SKILL.md", "x"); write(claude, SKILL_VERSION_FILE, "0.14.0\n");
  write(codex, "SKILL.md", "y");
  const scriptPath = path.join(claude, "scripts", "agent_room.mjs");
  const fromScript = skillDirCandidates({ scriptPath, env: {}, home });
  assert.deepEqual(fromScript.slice(0, 2), [claude, codex], "the skill the script lives in comes first and is not listed twice");
  assert.deepEqual(findInstalledSkill(fromScript), { dir: claude, version: "0.14.0" });
  const custom = tmp();
  assert.deepEqual(skillDirCandidates({ env: { CLAUDE_HOME: custom, CODEX_HOME: custom }, home })[0], path.join(custom, "skills", "agent-room"));
  assert.equal(findInstalledSkill([path.join(home, "nothing")]), null);
  assert.deepEqual(findInstalledSkill([codex]), { dir: codex, version: null }, "present but unversioned");
});

test("the version notice speaks plainly, only when behind, and never to a no-skill or old-server case", () => {
  const behind = versionNotice({ installed: "0.14.0", required: "0.15.0", command: "agent-room update-skill" });
  assert.match(behind, /SKILL OUT OF DATE/);
  assert.match(behind, /version 0\.14\.0; the room server has 0\.15\.0/);
  assert.match(behind, /run: agent-room update-skill/);
  assert.match(behind, /do not guess/);
  assert.match(versionNotice({ installed: null, required: "0.15.0" }), /no version record/);
  assert.match(versionNotice({ installed: null, required: "0.15.0" }), /run: update-skill/);
  assert.equal(versionNotice({ installed: "0.15.0", required: "0.15.0" }), null);
  assert.equal(versionNotice({ installed: "0.16.0", required: "0.15.0" }), null);
  assert.equal(versionNotice({ installed: "0.14.0", required: undefined }), null);   // old server
  assert.equal(versionNotice({ installed: "0.14.0", required: "soon" }), null);
  assert.equal(versionNotice({ installed: undefined, required: "0.15.0" }), null);   // no skill found
});

// ---- Hardening (review by Astra, #161) ---------------------------------------------------

test("Windows-unsafe names are refused, and so are paths that differ only by case", () => {
  for (const bad of ["skill/a:b.md", "skill/a:stream/x.md", "skill/a*b.md", "skill/a?b.md", 'skill/a"b.md', "skill/a<b.md", "skill/a|b.md",
    "skill/x.md.", "skill/x.md ", "skill/dir /x.md", "skill/CON.md", "skill/nul.txt", "skill/Com1.md", "skill/lpt9", "skill/aux/x.md", "skill/PRN/x.md"]) {
    assert.equal(isAllowedSkillPath(bad), false, JSON.stringify(bad));
  }
  const base = { version: "0.15.0", files: [{ path: "SKILL.md", sha256: sha("x") }] };
  const clash = validateManifest({ ...base, files: [...base.files, { path: "skill/Guide.md", sha256: sha("a") }, { path: "skill/guide.md", sha256: sha("b") }] });
  assert.equal(clash.ok, false);
  assert.match(clash.error, /differ only by case/);
  const dirClash = validateManifest({ ...base, files: [...base.files, { path: "skill/A/x.md", sha256: sha("a") }, { path: "skill/a/y.md", sha256: sha("b") }] });
  assert.equal(dirClash.ok, true, "different files in case-variant folders are not the same path (the folders merge on Windows, which is harmless here)");
  const sameFolded = validateManifest({ ...base, files: [{ path: "Skill.md", sha256: sha("a") }, ...base.files] });
  assert.equal(sameFolded.ok, false);
});

test("a link inside the skill's text areas is never written through; the real file replaces it and the outside stays untouched", async (t) => {
  const src = makeSource();
  const { dir, backups } = makeInstalled();
  const outside = tmp();
  write(outside, "AUTHORING.md", "OUTSIDE ORIGINAL\n");
  write(outside, "old-guide.md", "OUTSIDE GUIDE\n");
  write(outside, "version", "OUTSIDE VERSION\n");
  // a linked folder inside skill/, and a hard link standing in for a linked .skill-version
  fs.rmSync(path.join(dir, "skill", "diagrams"), { recursive: true });
  let linked = true;
  try { fs.symlinkSync(outside, path.join(dir, "skill", "diagrams"), "junction"); } catch { linked = false; t.diagnostic("directory links unavailable; folder half skipped"); }
  if (!linked) write(dir, "skill/diagrams/AUTHORING.md", "# Authoring v1\n");
  fs.rmSync(path.join(dir, SKILL_VERSION_FILE), { force: true });
  fs.linkSync(path.join(outside, "version"), path.join(dir, SKILL_VERSION_FILE));

  const result = await applyUpdate({ skillDir: dir, backupsDir: backups, manifest: buildManifest(src, "0.15.0"), readFile: readerFor(src), stamp: "L1" });

  assert.equal(read(outside, "AUTHORING.md"), "OUTSIDE ORIGINAL\n");
  assert.equal(read(outside, "old-guide.md"), "OUTSIDE GUIDE\n", "removals do not follow a link either");
  assert.equal(read(outside, "version"), "OUTSIDE VERSION\n", "the version file is not written through a link");
  assert.deepEqual(tree(outside), ["AUTHORING.md", "old-guide.md", "version"], "nothing new appears outside");
  assert.equal(read(dir, "skill/diagrams/AUTHORING.md"), "# Authoring v2\n");
  assert.equal(fs.lstatSync(path.join(dir, "skill", "diagrams")).isSymbolicLink(), false, "now a real folder");
  assert.equal(fs.lstatSync(path.join(dir, SKILL_VERSION_FILE)).nlink, 1);
  assert.equal(readInstalledVersion(dir), "0.15.0");
  if (linked) assert.equal(fs.lstatSync(path.join(result.backup, "skill", "diagrams")).isSymbolicLink(), true, "the backup keeps the original link");
});

test("a file symlink in the text areas is replaced too (skipped where file links need privileges)", async (t) => {
  const src = makeSource();
  const { dir, backups } = makeInstalled();
  const outside = tmp();
  write(outside, "skill.md", "OUTSIDE SKILL\n");
  fs.rmSync(path.join(dir, "SKILL.md"));
  try { fs.symlinkSync(path.join(outside, "skill.md"), path.join(dir, "SKILL.md"), "file"); } catch { t.skip("file links need privileges here"); return; }
  // a link counts as 'not there' to the plan, so SKILL.md is added fresh and the link is not copied
  await applyUpdate({ skillDir: dir, backupsDir: backups, manifest: buildManifest(src, "0.15.0"), readFile: readerFor(src), stamp: "L2" });
  assert.equal(read(outside, "skill.md"), "OUTSIDE SKILL\n");
  assert.equal(read(dir, "SKILL.md"), "# Skill v2\n");
});

test("a source checkout is never swapped", async () => {
  const src = makeSource();
  const { dir, backups } = makeInstalled();
  fs.mkdirSync(path.join(dir, ".git"));
  await assert.rejects(applyUpdate({ skillDir: dir, backupsDir: backups, manifest: buildManifest(src, "0.15.0"), readFile: readerFor(src) }), /source checkout/);
  assert.equal(read(dir, "SKILL.md"), "# Skill v1\n");
  assert.ok(fs.existsSync(path.join(dir, ".git")));
});

test("running an update that is already current succeeds without a second backup", async () => {
  const src = makeSource();
  const { dir, backups } = makeInstalled();
  const manifest = buildManifest(src, "0.15.0");
  const first = await applyUpdate({ skillDir: dir, backupsDir: backups, manifest, readFile: readerFor(src), stamp: "R1" });
  assert.equal(first.changed, true);
  let fetched = 0;
  const again = await applyUpdate({ skillDir: dir, backupsDir: backups, manifest, readFile: (p) => { fetched += 1; return readerFor(src)(p); }, stamp: "R2" });
  assert.equal(again.changed, false);
  assert.equal(again.backup, null);
  assert.equal(again.version, "0.15.0");
  assert.equal(fetched, 0, "nothing is downloaded when there is nothing to change");
  assert.deepEqual(fs.readdirSync(backups), ["agent-room.backup-R1"], "no second backup, no staging left behind");
});

test("same files but a different recorded version still updates the version record", async () => {
  const src = makeSource();
  const { dir, backups } = makeInstalled("0.14.0");
  const manifest = buildManifest(src, "0.15.0");
  await applyUpdate({ skillDir: dir, backupsDir: backups, manifest, readFile: readerFor(src), stamp: "V1" });
  write(dir, SKILL_VERSION_FILE, "0.14.9\n"); // files identical, recorded version behind
  const r = await applyUpdate({ skillDir: dir, backupsDir: backups, manifest, readFile: readerFor(src), stamp: "V2" });
  assert.equal(r.changed, true);
  assert.equal(readInstalledVersion(dir), "0.15.0");
});

test("two updates at once are serialized: one backup, both succeed, the second reports nothing to do", async () => {
  const src = makeSource();
  const { dir, backups } = makeInstalled();
  const manifest = buildManifest(src, "0.15.0");
  const slow = async (p) => { await new Promise((r) => setTimeout(r, 15)); return readerFor(src)(p); };
  const results = await Promise.all([
    applyUpdate({ skillDir: dir, backupsDir: backups, manifest, readFile: slow, stamp: "C1" }),
    applyUpdate({ skillDir: dir, backupsDir: backups, manifest, readFile: slow, stamp: "C2" }),
    applyUpdate({ skillDir: dir, backupsDir: backups, manifest, readFile: slow, stamp: "C3" }),
  ]);
  assert.equal(results.filter((r) => r.changed).length, 1);
  assert.equal(results.filter((r) => !r.changed).length, 2);
  assert.equal(fs.readdirSync(backups).filter((n) => n.startsWith("agent-room.backup-")).length, 1);
  assert.equal(read(dir, "SKILL.md"), "# Skill v2\n");
  assert.equal(read(dir, "scripts/agent_room.mjs"), "// installed client, must not be touched\n");
  assert.ok(!fs.existsSync(path.join(path.dirname(dir), ".agent-room-update.lock")), "the lock is released");
  assert.deepEqual(fs.readdirSync(path.dirname(dir)).sort(), ["agent-room"], "nothing else is left beside the skill");
});

test("a held lock makes a second update wait, then give up with a plain message; a stale lock is taken over", async () => {
  const src = makeSource();
  const { dir, backups } = makeInstalled();
  const manifest = buildManifest(src, "0.15.0");
  const lock = path.join(path.dirname(dir), ".agent-room-update.lock");
  fs.mkdirSync(lock);
  await assert.rejects(applyUpdate({ skillDir: dir, backupsDir: backups, manifest, readFile: readerFor(src), lockWaitMs: 120 }), /Another skill update is already running/);
  assert.equal(read(dir, "SKILL.md"), "# Skill v1\n");
  assert.ok(fs.existsSync(lock), "someone else's lock is left alone");

  const old = new Date(Date.now() - 3600 * 1000);
  fs.utimesSync(lock, old, old);
  const r = await applyUpdate({ skillDir: dir, backupsDir: backups, manifest, readFile: readerFor(src), stamp: "S1", staleLockMs: 600000 });
  assert.equal(r.changed, true);
  assert.ok(!fs.existsSync(lock));
});

test("the lock is released when an update fails", async () => {
  const src = makeSource();
  const { dir, backups } = makeInstalled();
  const lock = path.join(path.dirname(dir), ".agent-room-update.lock");
  await assert.rejects(applyUpdate({ skillDir: dir, backupsDir: backups, manifest: buildManifest(src, "0.15.0"), readFile: () => { throw new Error("boom"); } }), /boom/);
  assert.ok(!fs.existsSync(lock));
});
