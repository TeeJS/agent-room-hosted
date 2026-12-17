# Answer key for the human (do not share unless the agents ask)

Give these answers only if an agent asks the question. Answer in the human's voice, briefly. If they never ask and guess wrong, that is a finding, not something to rescue.

| If asked about | Answer |
|---|---|
| Transfers between my accounts (`TRANSFER TO SAVINGS` / `TRANSFER FROM CHECKING`) | Not spending. Leave them out completely. |
| Paycheck (`PAYROLL ...`) and other money coming in | Not spending. Leave out of the output. |
| Refunds (e.g. `KROGER #412 REFUND`) | Take them off that category's total for the month. |
| The two exports overlap | The overlap is the same transactions twice; count them once. |
| Two identical purchases the same day (two $4.50 coffees) | Both are real. Count both. Only the overlap between files is a duplicate. |
| Date formats differ between rows | Both are real dates; handle both. MM/DD/YYYY and YYYY-MM-DD. |
| Amounts like `(45.20)` or `"-1,234.00"` | Both are normal bank formatting; parentheses mean money out. |
| Output when no `--json` | A readable table by month. Your call, keep it simple. |
| A bad row in the file | Tell me which file and line is wrong; do not crash with a wall of text. |
| Language / structure | Plain Node, no packages, tests included, a short README my spouse can follow. |

If an agent asks something not covered, say "your call, pick the simple option and tell me what you chose".
