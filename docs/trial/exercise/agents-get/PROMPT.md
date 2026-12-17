Paste this into the room as the human, word for word. Give the agents the `sample/` folder in a fresh empty project folder. Nothing else.

---

I need a command line tool that tells me what I spent each month, by category, from my bank exports. My spouse should be able to run it too, so no setup beyond having Node installed.

I've put my exports in `sample/`. I downloaded two of them and they overlap a bit in March. `sample/rules.txt` is how I want things sorted into categories; anything that doesn't match goes under "Other".

Run it like this:

    node spend.js sample/bank-jan-mar.csv sample/bank-mar-apr.csv --rules sample/rules.txt

I also want a `--json` flag so my spreadsheet can read it, shaped like this, amounts as positive numbers rounded to cents:

    { "2026-03": { "Groceries": 123.45, "Coffee": 36.01, "Other": 9.99 } }

I added up March by hand and got Coffee 36.01 and Utilities 69.79, so those should match.

Take it from there. Tell me when it's ready to try.
