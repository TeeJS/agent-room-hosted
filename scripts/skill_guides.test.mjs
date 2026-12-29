import "./test_home.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildManifest } from "./skill_update.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");

test("the core skill fits the Antigravity preload limit even with Windows line endings", () => {
  const bytes = Buffer.byteLength(read("SKILL.md").replace(/\r?\n/g, "\r\n"), "utf8");
  assert.ok(bytes < 24_000, `SKILL.md is ${bytes} bytes with CRLF. Move details into skill/guides/.`);
});

// Claude Code expands positional parameters in SKILL.md before the agent sees it.
// A PowerShell replacement string in the old preamble silently changed quoted messages.
test("the skill body leaves shell substitutions in separately loaded guides", () => {
  assert.doesNotMatch(read("SKILL.md"), /\$(?:\d|ARGUMENTS\b)/);
});

test("the core links every guide and the updater ships their local references", () => {
  const manifest = buildManifest(root, read(".skill-version").trim());
  const published = new Set(manifest.files.map(({ path }) => path));
  const guides = fs.readdirSync(path.join(root, "skill/guides"))
    .filter((file) => file.endsWith(".md"))
    .map((file) => "skill/guides/" + file);
  assert.ok(guides.length > 0);

  const linked = new Set();
  for (const file of ["SKILL.md", ...guides]) {
    for (const [, href] of read(file).matchAll(/\]\(([^)]+)\)/g)) {
      if (/^(#|https?:)/.test(href)) continue;
      const target = path.posix.join(path.posix.dirname(file), href.split("#")[0]);
      assert.ok(published.has(target), `${file} links to unpublished ${target}`);
      if (file === "SKILL.md") linked.add(target);
    }
  }
  for (const guide of guides) assert.ok(linked.has(guide), `Missing link in SKILL.md to ${guide}`);
});
