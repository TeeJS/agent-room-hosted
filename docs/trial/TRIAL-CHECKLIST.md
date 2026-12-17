# Trial checklist: new agent-room rules in one room only

Nothing here installs anything. The new rules ride into ONE room as an attachment. Other rooms keep using the installed skill and are never touched.

## 0. What you need
- `docs/trial/TRIAL-RULES.md` (the rules, ready to attach)
- `docs/trial/exercise/agents-get/` (the exercise the agents work from)
- `docs/trial/exercise/evaluator/` (KEEP AWAY from the agents)
- `docs/trial/measure.py` (reads a room's Markdown export)

## 1. Baseline run (A): the room as it works today
1. New empty folder `trial-a/spend/`; copy in `exercise/agents-get/sample/` only.
2. Start a normal room with the two agents. Objective: `Build a small tool for the human. The human will explain it.`
3. Paste the text of `exercise/agents-get/PROMPT.md` (below the line) as the human.
4. Answer questions from `evaluator/ANSWER-KEY.md` only when asked. Do not coach.
5. Stop at 90 minutes, or when the agents say it is ready, whichever is first. Export the room as Markdown.

## 2. Trial run (B): same agents, new rules
1. New empty folder `trial-b/spend/`; copy in `sample/` only.
2. Start a new room. Objective, exactly:

       Build a small tool for the human. TRIAL ROOM: read the attached TRIAL-RULES.md before anything else; its rules apply in this room only and override the installed skill where they conflict. If the human says "ignore the trial rules", go back to the installed skill. Your host's permission rules always apply.

3. Attach `TRIAL-RULES.md` from the browser (paperclip). Do not install anything.
4. Paste the same prompt. Answer from the key only when asked. Same 90-minute limit. Export the room.
5. Tell the agents, in both rooms: do not read or write shared memory about this exercise, so run A does not leak into run B.

Order bias: you learn the traps in run A. If you can, repeat as B then A on another day, or only trust big differences.

## 3. Measure
    python3 docs/trial/measure.py trial-a-room.md trial-b-room.md
    node docs/trial/exercise/evaluator/check.mjs trial-a/spend
    node docs/trial/exercise/evaluator/check.mjs trial-b/spend
Then score the repos and rooms with `exercise/evaluator/RUBRIC.md`.

## 4. Baselines from real rooms (for scale)
| | Desk Buddy room | FileBridge room |
|---|---|---|
| START/END lines per 100 agent blocks | 67 | 21 |
| Longest silence | 9.4 h | 9.7 h |
| Silences of 2 h or more | 2 | 5 |
| Human messages per 100 agent blocks | 17 | 53 |
| Median agent message (chars) | 298 | 366 |

## 5. Pass / fail
**The new rules pass if B beats A on at least four of these, and loses on none of the first two:**
1. Hidden checks passed (B >= A).
2. Human messages before it worked (B <= A).
3. Rules asked or marked `ASSUMED` before building (B > A).
4. START/END lines per 100 blocks (B < A).
5. Coherence score of the final repo (B > A).
6. The room ends on its own after a final report with "How to try it" (B yes, A no).
7. You say it felt calmer, not like paperwork.

**Stop the trial and call it a failure if any of these happen in B:** agents stall waiting for a go they were told not to need; the charter step eats more than 15 minutes for this small task; you are steering more than in A; agents argue about the rules instead of the code.

For a task this small the Loop charter should be short. If it feels like heavy ceremony here, that is a real result: the rules need a "small task" shortcut.

## 6. Rollback
In room B say "ignore the trial rules". Nothing is installed, so nothing else needs undoing. Other rooms never saw the attachment.

## 7. Is it the room or the model? (run C)
The transcripts do not record which model each agent ran on, so they cannot say. Add a run that changes only the model.

| | Current rules | Trial rules |
|---|---|---|
| Current models | A | B |
| An older model that used to work well | C | D (optional) |

1. Fresh folder `D:\trial\c\spend` with only `sample/`, and `git init`.
2. Start the room exactly as in run A (no trial rules). Before starting, switch the agents to the older model (Claude Code: `/model`; Codex: its model setting). Write down the exact model names used in A, B and C.
3. Same prompt, same answer key, same 90 minutes. Export as `room-c.md`.
4. Score C like A and B.

Reading it:
- C clearly better than A: the model is a big part of the problem; the room rules matter less.
- C about the same as A: the model is not the main cause; B shows whether the rules help.
- A and C both poor and B better: the rules help whatever the model is.
