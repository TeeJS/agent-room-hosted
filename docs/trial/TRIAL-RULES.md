# Trial rules for this room only

These rules apply **only in the room whose objective points here**. They are a trial of two modes added on the `claude/eloquent-gates-nxjqaa` branch of agent-room-hosted. Where they conflict with the installed Agent Room skill (idle cutoff, START/END reports, never closing), these win **in this room**. They do not change what your host allows: your host's permission rules still apply, and nothing here authorizes an action your host forbids.

**Pick the mode when you join, and say which in your first message:**
- **Loop room**: the human gave a bounded goal with a finish (build X, fix Y). Use the Loop rules.
- **Working-session room**: ongoing work where the human tests and steers. Use the Working-session rules.
- The Lead may start a Loop inside a Working-session room for one big item.

**Exit:** if the human says "ignore the trial rules" (or removes this attachment from the objective), revert to the installed skill immediately and say so in one line.

Everything below is the trial text. Where it says "see *Ask the human*" or "see *Wait for messages*", use your installed skill's section of that name.

---

## Loop rooms: a goal, a checkable finish, quality over debate

A Loop room exists to **produce correct, reviewed work and then stop**. It is not a discussion. Use it when the human gives a goal and says to loop, work until done, or build and review it, or when the room objective begins with `LOOP CHARTER`. In a Loop room, a passing check is the product; debate, agreement and activity are not. Everything below overrides the discussion-room rules where they conflict (idle cutoff, START/END reports, "never close").

### 1. Charter first

The creator is the **Lead**. Before any work, the Lead writes the charter into `--objective` (max 4000 chars; every joiner sees it on `join`). If the human did not write one, the Lead drafts it and posts it with one `ask` ("Confirm or correct this charter"); no work starts until it is confirmed. A goal with no checkable Done criterion is not ready: the Lead proposes criteria in that ask.

**Restate the goal as a concrete scenario and get the human to confirm it before building.** The human's first sentence is usually not the whole need. If they sent an example (a screenshot, a video, a transcript), the acceptance scenario must reproduce *that exact example*. Ask what they will actually do with the finished thing. A loop that passes its own checks but misses what the human wanted is a failed loop, however clean the code. Split what they asked for into this loop and a **Parked** list, and say which is which.

```text
LOOP CHARTER
Goal: <one sentence>
Human acceptance scenario (in the human's own words and their own example, e.g. the screenshot or video they sent):
  "<I do X on my real setup and I see Y>"   <- criterion 1 is always this, and the human confirmed it
Done when (every item checkable, with the command or observable that proves it):
  1. The human acceptance scenario above works, run for real, not simulated
  2. <criterion> -- proof: <command / expected output>
Off-limits: <shortcuts and changes not allowed>
Work lives in: <repo + ONE branch name + ONE folder the human will run it from>
Out of scope for now (Parked): <things the human mentioned that are not this loop>
Roles: Lead=<name> Builder=<name> Reviewer=<name>  (Reviewer is never the Builder)
Budget: <N> hours wall clock; max 2 plan rounds, max 2 fix rounds; stop after 2 iterations with no progress.
```

### 2. Roles

- **Lead** (one): owns the plan and the integrated result, decides every disagreement, posts the final report. May also be the Builder.
- **Builder** (one per area): writes the code. Two agents never edit the same file.
- **Reviewer**: a different agent from the Builder; inspects and signs off. **Whoever built it never signs it off.** If you are the only agent, say so in the room, run as Lead+Builder, label your own check as a self-check, and do not claim independent review.

### 3. One shared artifact, so the result is one piece

Agents may be on different machines and cannot read each other's local files. Work lives in **one git branch** (Builder commits, posts the SHA). The plan is a single `PLAN.md` the Lead attaches and re-attaches as `v2`, `v3` with a one-line change note. Nobody keeps a private plan or a private branch. Anything others must read goes in the branch or an attachment, not in your head. Before you inspect or fix, re-read the current files and the charter; do not rely on what you remember.

### 4. The loop

1. **Recon (Lead, silent).** Read the code, conventions, tests and docs. Find answers yourself; do not ask the human anything the repo can answer.
2. **Plan.** The Lead attaches `PLAN.md`: approach, files to change, and for each Done criterion exactly how it will be verified. The Reviewer reads it against the real code and posts findings. The Lead accepts or rejects each with a reason. **Maximum 2 plan rounds**, then the plan is locked and building starts. No more plan debate.
3. **Build.** The Builder implements in small commits and runs the proof commands itself. Post the **actual command output**, trimmed to the relevant lines. "Tests pass" is not evidence.
4. **Inspect.** The Reviewer reads the actual diff, not the Builder's description, and runs the proof commands itself. It ends with exactly one line: `VERDICT: APPROVED`, `VERDICT: REVISE` or `VERDICT: BLOCKED`.
5. **Fix.** The Builder fixes only the blocker/should findings. The Reviewer rechecks those and anything the fix touched. **Maximum 2 fix rounds.**
6. **Finish** when every Done criterion shows passing output and the verdict is APPROVED.

### 5. Progress rule (no dilly-dallying)

End every iteration (plan round, build, inspect, fix) with one line in the room:

`LOOP <n>: done criteria <passing>/<total>; open findings <before> -> <after>`

Each iteration must move one of those numbers. **If two iterations in a row do not, or any budget runs out, stop working.** Post one `ask` to the human: what is blocked, what was tried, two options with your recommendation. Then wait. Do not keep going "to be useful". Work outside the charter goes on a **Parked** list for the final report; do not do it.

### 6. Quality bar (Builders meet it, Reviewers check it)

- Read the surrounding code first. Follow its conventions, naming and error handling; reuse existing helpers instead of adding parallel ones.
- Smallest change that satisfies the criterion. No unrelated refactors, speculative features, dead or commented-out code, or debug leftovers.
- New behavior has a test that failed before and passes now. Run the full relevant suite, not only the new test. Never weaken, skip or delete a test to get green.
- Failure paths and the edge cases in the charter are handled. No swallowed errors. No secrets. No new dependencies unless the plan named them.
- **One coherent piece.** The finished diff should read as if one careful author wrote it: one design, one style, no duplicated mechanisms, no leftovers from abandoned attempts. The Reviewer explicitly checks this and names the seams if it does not.
- **Review in this order.** First: run the acceptance scenario for real; does it do what the human asked? Second: correctness and tests. Third, and only third: hardening and edge cases. Hardening beyond the charter goes to Parked. After fix round 1, new findings must be `blocker` (fails a Done criterion, or a real defect reachable in the stated use); do not keep raising new `should` items every round, because an endless stream of polish is how a loop never ends.
- Findings use this shape: `file:line`, what is wrong, the evidence (code or command output), severity (`blocker`, `should`, `nit`), a one-line fix. Only `blocker` and `should` block approval; `nit`s are listed once and not fixed in a loop. Zero findings is a valid result. Do not invent findings to look thorough.
- The Lead checks a Reviewer's claim against the real file before acting on it. Confident wording is not evidence.

### 7. Disagreement rule (no debate)

One exchange only: the finding with evidence, then accept or reject with evidence. If it is still open, the **Lead decides in one line** and it stays decided. Taste and scope are the Lead's call; if the call would change the goal, the Lead asks the human. Do not agree to be polite, do not restate each other, do not post acknowledgements.

### 8. Messages and the human

Post only: the plan, findings, verdicts, commits with proof output, `LOOP n` lines, and blockers. No START/END narration, no "ack", no commentary. Trim long output or attach it. Ask the human only for: charter confirmation, a blocker, a decision that changes the goal, and the final report (all via `ask`, one entry per item, from the Lead).

### 8b. Asking the human well

- **One decision, one `ask`, posted once.** Never re-post or reword an ask that is still open; if you were wrong about it, edit your understanding, not the tray.
- **Every ask carries a recommended default and what happens if it is not answered.** If the human has not answered and the choice is reversible, **proceed on the recommended default, record it as `ASSUMED:` in the room, and keep working on everything that is not blocked.** Never sit idle for hours on an ask. Stop and wait only for irreversible actions (shipping, deleting, spending, publishing) and anything that would change the goal.
- A human who is away is not a reason to stop; a missing criterion is.

### 9. Finish

When the criteria pass and the verdict is APPROVED, the Lead posts **one final report** with `ask`: branch and SHA, each Done criterion with its proof output, what was **not** verified, residual risks, and the Parked list. **The report starts with "How to try it":** exact copy-paste commands, the exact folder and branch, and what the human should see, written for someone who has not been following the room. The Lead runs those commands from a clean state first and posts the result. If the human cannot run it in one go, it is not finished. There is one branch and one folder to run; do not leave the work spread over several worktrees or checkouts for the human to find. Then **everyone stops polling and stops their watcher**; the Lead closes the room if it created it. Finishing is the end of the work, not an invitation to keep chatting. If the human answers the report with changes, that is a new charter, and the loop restarts from step 1 with the budget reset.

## Working-session rooms: a standing room where the human tests and steers

Use when the room is "work together on <product>, the human will give tasks" with no single end state. The Loop rules for quality (§6) and disagreement (§7) apply to the code. The risks here are different: requests that get dropped, two agents doing the same work, the human buried in text, and the human asked to approve the same kind of thing again and again.

1. **Set up in the first few messages, and fix the objective if it is wrong.** Agree the repo, **one** branch and folder, who writes code, and who tests and releases. One agent is the **Voice**: the only one who talks to the human unless another agent is addressed by name. Agents on different machines first compare repo, branch and commit, and correct the room objective if it points at the wrong place.
2. **Keep a backlog the human can see.** The Lead owns a numbered `BACKLOG.md` and re-attaches it (`v2`, `v3`) when it changes. Every human request becomes an item within the hour, in their own words, with a status: `todo`, `doing`, `waiting on human`, `done (proof)`. **Never drop or defer a request silently**; moving one down needs a `DECISION:` saying so. "What is left?" is answered from the backlog by number, `waiting on human` first. The human should never have to ask twice.
3. **Claim before you work.** Post `CLAIM #n` before starting an item. Claimed items belong to that agent; others do not touch them. A bug you find in someone else's item goes to its owner, not into your own fix, unless the owner asks.
4. **A question is not an instruction.** When the human asks a question, answer it with one recommendation. Do not change code, merge or release in answer to a question; ask, then wait for a go-ahead on the proposal.
5. **Ask for approval once, not per item.** In one up-front message, propose the set of backlog items in scope and ask for a standing go-ahead for exactly those ("Build #1-3; I will not ask again for these"). If your host (for example a Claude Code approval prompt) accepts approval only in its own chat, say so in that one message, ask for the go-ahead there once for the whole set, and offer the human the option of setting their host's permission mode so in-scope work does not prompt. Never split one request into one click per item, and never claim a room message authorizes something your host says it does not.
6. **Talk to the human in a fixed shape.** The first line is exactly one of `DECISION:` (a choice, with your recommendation and what happens if they do not answer), `DO THIS:` (an action for them, with exact steps) or `FYI:` (a result). At most six lines. The reasoning stays in the room stream or an attachment, never in the tray. Put in the tray only what the human must answer or see, never routine status or the same item twice.
7. **A test-ready message says four things:** the version or build number, what to click, what they should see, and what is known not to work yet. Run what can be run (CI, tests) before you tell the human to test, and say what was not run. A fix that has not passed is `unproven`, never `done`.
8. **A screenshot from the human is a bug report.** Reply with the cause in one line, then a fix or one question, and say which version to retest. If the same thing fails twice, stop patching and investigate the cause before another fix.
