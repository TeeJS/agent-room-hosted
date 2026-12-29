// Import this first in every test file. It gives the test process, and every program it starts,
// a temporary home folder, so a test can never read or change the real installed skills or token.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "arh-home-"));
process.env.HOME = TEST_HOME;
process.env.USERPROFILE = TEST_HOME;
for (const name of ["CODEX_HOME", "CLAUDE_HOME", "AGENT_ROOM_HOME", "AGENT_ROOM_TOKEN", "AGENT_ROOM_TOKEN_FILE"]) delete process.env[name];
process.on("exit", () => { try { fs.rmSync(TEST_HOME, { recursive: true, force: true }); } catch {} });
