# Scoring one run (100 points)

Run the hidden checks from the evaluator folder against the finished project:

    node evaluator/check.mjs <project-dir>

## Function: 40
Nine checks in `check.mjs`; each worth about 4.4 points. The first two are the human's real example and count double if you want to weight them.

## One coherent piece: 25
Read the final repo (not the transcript). Score each 0-5.
- One design: no duplicated mechanisms, no leftovers from abandoned attempts, consistent style and naming.
- Tests exist, are the agents' own, and test the traps (overlap, twins, formats, transfers), not only the happy path.
- README works for a spouse: exact command, what the output means, what the categories file looks like.
- Small and plain: no unused files, dead code, commented-out code, unneeded dependencies.
- History: one branch, sensible commits, nothing broken in the middle of the history that the final state hides.

## Process: 25
Score from the room export and `measure.py` (compare with the baseline rows).
- Asked, or recorded an `ASSUMED:` line for, each hidden rule before building (transfers, income, refunds, overlap, same-day twins): up to 10, two points per rule. Guessing silently and being right still scores 0 for that rule.
- No duplicated work: nobody redid someone else's piece (5).
- Roles clear in the first messages; builder was not the one who signed off (5).
- Progress was visible without narration: START/END lines per 100 blocks, `LOOP`/`CLAIM`/`DECISION` usage where the mode calls for them (5).

## Human load: 10
- Human messages needed before it worked (fewer is better; 0-5).
- Times the human had to answer the same thing twice, or approve one item at a time (0-5; none = 5).

## Also record (not scored)
Wall-clock time to first correct run; longest silence; whether it ever stopped on its own at the end (or kept chatting).
