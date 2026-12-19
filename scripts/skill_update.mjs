// Agent Room skill updates: the logic only. No network, no CLI, no server routes.
//
// The server publishes a manifest of the skill's TEXT files with SHA-256 fingerprints.
// A client that is behind fetches those files and calls applyUpdate(), which verifies every
// fingerprint, backs up the installed skill, and swaps the new files in, or changes nothing.
//
// Safety rules baked in here (callers cannot loosen them):
//   - Only text files under SKILL.md, agents/, skill/ and examples/ can be published or
//     written. Code never self-updates: scripts/, vendor/, .mjs/.js/.exe/.ps1/.sh/.py... are
//     not on the allowlist, so a manifest naming one is rejected, and an update never
//     touches the installed scripts.
//   - Paths are relative, forward-slash, with no "..", no drive letters, no empty parts.
//   - Staging happens under the backups folder (same drive, outside skills/), never in the
//     system temp folder, and never as a second folder with a SKILL.md inside skills/.
//   - Any failure rolls back; the installed skill is left exactly as it was.
//
// Public API
//   SKILL_VERSION_FILE                     ".skill-version"
//   compareVersions(a, b)                  -1 | 0 | 1, or null if either is not x.y.z
//   skillVersionOk(local, required)        true when local >= required (or either is unknown)
//   isAllowedSkillPath(p)                  the allowlist
//   buildManifest(rootDir, version)        -> { version, files: [{ path, sha256, size }] }
//   validateManifest(manifest)             -> { ok: true } | { ok: false, error }
//   planUpdate(skillDir, manifest)         -> { add, replace, remove, unchanged }
//   applyUpdate({ skillDir, backupsDir, manifest, readFile, stamp, fsImpl })
//   readInstalledVersion(skillDir)         -> "x.y.z" | null
//   skillDirCandidates({ scriptPath, env, home })
//   findInstalledSkill(candidates)         -> { dir, version } | null
//   versionNotice({ installed, required, command }) -> string | null

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

export const SKILL_VERSION_FILE = ".skill-version";

export const SKILL_LIMITS = {
  files: 500,
  fileBytes: 2 * 1024 * 1024,
  totalBytes: 20 * 1024 * 1024,
};

const MANAGED_ROOTS = ["agents", "skill", "examples"]; // folders the updater owns, plus SKILL.md itself
const TEXT_EXTENSIONS = new Set([".md", ".json", ".yaml", ".yml", ".html", ".txt"]);
const TEXT_BASENAMES = new Set(["UPSTREAM-LICENSE", ".upstream-sha", "LICENSE"]);

// ---- versions -------------------------------------------------------------------------

const VERSION_RE = /^\s*v?(\d+)\.(\d+)\.(\d+)(?:[-+][\w.-]*)?\s*$/;
function parseVersion(text) {
  const m = VERSION_RE.exec(String(text ?? ""));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

export function compareVersions(a, b) {
  const x = parseVersion(a), y = parseVersion(b);
  if (!x || !y) return null;
  for (let i = 0; i < 3; i += 1) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}

/** True when the installed skill is at least as new as the required one. Unknown versions never block. */
export function skillVersionOk(local, required) {
  const c = compareVersions(local, required);
  return c === null ? true : c >= 0;
}

// ---- paths ----------------------------------------------------------------------------

/** The allowlist: relative forward-slash paths to text files in the skill's managed areas. */
export function isAllowedSkillPath(p) {
  if (typeof p !== "string" || !p || p.length > 240) return false;
  if (p.includes("\\") || p.includes("\0") || p.startsWith("/") || /^[A-Za-z]:/.test(p)) return false;
  const parts = p.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) return false;
  if (/[\u0000-\u001f]/.test(p)) return false;
  if (p === "SKILL.md") return true;
  if (!MANAGED_ROOTS.includes(parts[0]) || parts.length < 2) return false;
  const base = parts[parts.length - 1];
  if (TEXT_BASENAMES.has(base)) return true;
  const ext = path.posix.extname(base).toLowerCase();
  return TEXT_EXTENSIONS.has(ext) && !base.startsWith(".");
}

const isManaged = (p) => p === "SKILL.md" || MANAGED_ROOTS.includes(p.split("/")[0]);
const sha256 = (buffer) => crypto.createHash("sha256").update(buffer).digest("hex");

// ---- manifest -------------------------------------------------------------------------

function* walk(root, rel = "") {
  const dir = path.join(root, rel);
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    const relPath = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink()) continue; // never follow links out of the tree
    if (entry.isDirectory()) yield* walk(root, relPath);
    else if (entry.isFile()) yield relPath;
  }
}

/** Fingerprint every allowed text file in a skill source tree. Disallowed files are skipped. */
export function buildManifest(rootDir, version) {
  const files = [];
  const candidates = [...(fs.existsSync(path.join(rootDir, "SKILL.md")) ? ["SKILL.md"] : [])];
  for (const top of MANAGED_ROOTS) for (const rel of walk(rootDir, top)) candidates.push(rel);
  for (const rel of candidates) {
    if (!isAllowedSkillPath(rel)) continue;
    const buffer = fs.readFileSync(path.join(rootDir, rel));
    if (buffer.length > SKILL_LIMITS.fileBytes) continue;
    files.push({ path: rel, sha256: sha256(buffer), size: buffer.length });
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { version, files };
}

export function validateManifest(manifest) {
  const fail = (error) => ({ ok: false, error });
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) return fail("Manifest must be an object");
  if (!parseVersion(manifest.version)) return fail("Manifest version must look like 1.2.3");
  if (!Array.isArray(manifest.files) || !manifest.files.length) return fail("Manifest lists no files");
  if (manifest.files.length > SKILL_LIMITS.files) return fail(`Manifest lists ${manifest.files.length} files; the limit is ${SKILL_LIMITS.files}`);
  const seen = new Set();
  let total = 0;
  for (const file of manifest.files) {
    if (!file || typeof file !== "object") return fail("Each file entry must be an object");
    if (!isAllowedSkillPath(file.path)) return fail(`Path not allowed in a skill update: ${JSON.stringify(file.path)}`);
    if (seen.has(file.path)) return fail(`Duplicate path: ${file.path}`);
    seen.add(file.path);
    if (typeof file.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(file.sha256)) return fail(`Bad sha256 for ${file.path}`);
    if (file.size !== undefined) {
      if (!Number.isInteger(file.size) || file.size < 0 || file.size > SKILL_LIMITS.fileBytes) return fail(`Bad size for ${file.path}`);
      total += file.size;
    }
  }
  if (total > SKILL_LIMITS.totalBytes) return fail("Manifest is larger than the update limit");
  if (!seen.has("SKILL.md")) return fail("Manifest must include SKILL.md");
  return { ok: true };
}

// ---- plan -----------------------------------------------------------------------------

function installedFiles(skillDir) {
  const out = new Map();
  const roots = ["SKILL.md", ...MANAGED_ROOTS];
  for (const top of roots) {
    const full = path.join(skillDir, top);
    if (!fs.existsSync(full)) continue;
    if (fs.statSync(full).isFile()) { out.set(top, sha256(fs.readFileSync(full))); continue; }
    for (const rel of walk(skillDir, top)) out.set(rel, sha256(fs.readFileSync(path.join(skillDir, rel))));
  }
  return out;
}

/** What an update would change. Only the managed text areas are ever listed for removal. */
export function planUpdate(skillDir, manifest) {
  const valid = validateManifest(manifest);
  if (!valid.ok) throw new Error(valid.error);
  const have = installedFiles(skillDir);
  const want = new Map(manifest.files.map((f) => [f.path, f.sha256]));
  const plan = { add: [], replace: [], remove: [], unchanged: [] };
  for (const [p, hash] of want) {
    if (!have.has(p)) plan.add.push(p);
    else if (have.get(p) !== hash) plan.replace.push(p);
    else plan.unchanged.push(p);
  }
  for (const p of have.keys()) if (!want.has(p) && isManaged(p) && isAllowedSkillPath(p)) plan.remove.push(p);
  for (const list of Object.values(plan)) list.sort();
  return plan;
}

// ---- apply ----------------------------------------------------------------------------

export function readInstalledVersion(skillDir) {
  try {
    const text = fs.readFileSync(path.join(skillDir, SKILL_VERSION_FILE), "utf8").trim();
    return parseVersion(text) ? text.replace(/^v/, "") : null;
  } catch { return null; }
}

const defaultStamp = () => new Date().toISOString().replace(/[-:T]/g, "").replace(/\..*/, "").replace(/^(\d{8})(\d{6})$/, "$1-$2");

/**
 * Verify, stage, back up and swap. Returns { version, backup, plan }.
 * readFile(path) must return the bytes (Buffer/Uint8Array) of that manifest path; it may be async.
 * Nothing is written to skillDir unless every file verified. On any error the original is restored.
 */
export async function applyUpdate({ skillDir, backupsDir, manifest, readFile, stamp = defaultStamp(), fsImpl = fs }) {
  const valid = validateManifest(manifest);
  if (!valid.ok) throw new Error(valid.error);
  if (typeof readFile !== "function") throw new Error("applyUpdate needs a readFile function");
  if (!skillDir || !backupsDir) throw new Error("applyUpdate needs skillDir and backupsDir");

  const realSkill = fsImpl.realpathSync(skillDir); // a linked skill folder is updated where it really lives
  if (!fsImpl.existsSync(path.join(realSkill, "SKILL.md"))) throw new Error(`${realSkill} is not an installed skill (no SKILL.md)`);
  fsImpl.mkdirSync(backupsDir, { recursive: true });
  const stage = path.join(backupsDir, `.staging-${stamp}`);
  const backup = path.join(backupsDir, `agent-room.backup-${stamp}`);
  if (fsImpl.existsSync(stage) || fsImpl.existsSync(backup)) throw new Error(`Update ${stamp} already has a staging or backup folder`);

  // 1. Fetch and verify everything first. Nothing on disk has changed yet.
  const contents = new Map();
  for (const file of manifest.files) {
    const bytes = Buffer.from(await readFile(file.path));
    if (file.size !== undefined && bytes.length !== file.size) throw new Error(`${file.path}: expected ${file.size} bytes, got ${bytes.length}`);
    if (bytes.length > SKILL_LIMITS.fileBytes) throw new Error(`${file.path}: larger than the per-file limit`);
    if (sha256(bytes) !== file.sha256) throw new Error(`${file.path}: fingerprint mismatch, refusing the update`);
    contents.set(file.path, bytes);
  }

  const plan = planUpdate(realSkill, manifest);
  let swapped = false;
  try {
    // 2. Stage: a full copy of the current skill (keeps scripts/ and anything unmanaged), then apply the changes.
    fsImpl.cpSync(realSkill, stage, { recursive: true });
    for (const rel of plan.remove) fsImpl.rmSync(path.join(stage, ...rel.split("/")), { force: true });
    for (const rel of [...plan.add, ...plan.replace]) {
      const target = path.join(stage, ...rel.split("/"));
      fsImpl.mkdirSync(path.dirname(target), { recursive: true });
      fsImpl.writeFileSync(target, contents.get(rel));
    }
    fsImpl.writeFileSync(path.join(stage, SKILL_VERSION_FILE), `${manifest.version}\n`);

    // 3. Swap: old skill to the backups folder, staged copy into place.
    fsImpl.renameSync(realSkill, backup);
    swapped = true;
    fsImpl.renameSync(stage, realSkill);
    return { version: manifest.version, backup, plan };
  } catch (error) {
    if (swapped) {
      try { if (fsImpl.existsSync(realSkill)) fsImpl.rmSync(realSkill, { recursive: true, force: true }); } catch {}
      fsImpl.renameSync(backup, realSkill); // restore; if even this fails the backup folder still has the original
    }
    try { fsImpl.rmSync(stage, { recursive: true, force: true }); } catch {}
    throw error;
  }
}

// ---- finding the installed skill and telling a behind agent ---------------------------

/** Where a client's skill may live, most specific first: the skill this script belongs to, then the Claude and Codex homes. */
export function skillDirCandidates({ scriptPath, env = process.env, home = os.homedir() } = {}) {
  const dirs = [];
  if (scriptPath) dirs.push(path.resolve(path.dirname(scriptPath), ".."));
  dirs.push(path.join(env.CLAUDE_HOME || path.join(home, ".claude"), "skills", "agent-room"));
  dirs.push(path.join(env.CODEX_HOME || path.join(home, ".codex"), "skills", "agent-room"));
  return [...new Set(dirs)];
}

/** First candidate that really is an installed skill (has SKILL.md). */
export function findInstalledSkill(candidates) {
  for (const dir of candidates) {
    try {
      if (fs.statSync(path.join(dir, "SKILL.md")).isFile()) return { dir, version: readInstalledVersion(dir) };
    } catch {}
  }
  return null;
}

/**
 * The plain-words notice for an agent whose skill is behind the server's. Null when nothing to say:
 * old server (no required version), no skill installed, or already current.
 * installed: version string, or null when a skill exists but has no version record.
 */
export function versionNotice({ installed, required, command }) {
  if (!parseVersion(required)) return null;
  if (installed === undefined) return null; // no skill found at all: nothing here to update
  const behind = installed === null || compareVersions(installed, required) === -1;
  if (!behind) return null;
  const have = installed === null ? "an older one with no version record" : `version ${installed}`;
  return [
    `SKILL OUT OF DATE: this machine has ${have}; the room server has ${required}.`,
    `Before doing anything else in this room, run: ${command || "update-skill"}`,
    "Then restart the task from the updated SKILL.md. If the update fails, say so in the room and to the human; do not guess at the newer rules.",
  ].join("\n");
}
