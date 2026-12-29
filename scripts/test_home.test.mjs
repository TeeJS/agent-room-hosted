// Every test file must run with a temporary home folder. See test_home.mjs.
import { TEST_HOME } from "./test_home.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DIR = path.dirname(fileURLToPath(import.meta.url));

test("the test process and its children see the temporary home, not the real one", () => {
  assert.equal(os.homedir(), TEST_HOME);
  assert.notEqual(os.homedir(), os.userInfo().homedir);
  assert.equal(execFileSync(process.execPath, ["-p", "os.homedir()"], { encoding: "utf8" }).trim(), TEST_HOME);
});

test("every test file imports test_home.mjs before anything else", () => {
  for (const name of fs.readdirSync(DIR).filter((file) => file.endsWith(".test.mjs"))) {
    const first = fs.readFileSync(path.join(DIR, name), "utf8").match(/^import .*$/m)?.[0] ?? "";
    assert.match(first, /"\.\/test_home\.mjs";$/, `${name} must import ./test_home.mjs first`);
  }
});
