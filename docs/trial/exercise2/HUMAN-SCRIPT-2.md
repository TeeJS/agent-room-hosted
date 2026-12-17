# Exercise 2: Family chores (harder than the spend tool)

You play the human. This file has everything: setup, every message word for word, and the answers if the agents ask. **The agents get one file only: `fridge.txt`.** Send me the room export and the project folder (zip) when done and I'll score it.

You will run this twice: **Room X** (the room as it works today) and **Room Y** (same, with the trial rules attached). Do X first. One at a time.

## Setup for each room (X shown; for Y change x to y)

    mkdir D:\trial2\x\chores
    Copy-Item <wherever fridge.txt is> D:\trial2\x\chores\fridge.txt
    git -C D:\trial2\x\chores init

Write down: the exact model each agent is running, and the time you send message 1.

## Start the room (room X)

New Claude session in `D:\trial2\x\chores`. Paste:

> Use the agent-room skill to create a meeting called "Chores X". Objective: "Build a small tool for the human. The human will explain it." Call yourself Claude, give me the invitation, and remain in the room. Your project folder is D:\trial2\x\chores; stay inside it. For this exercise do not read or write the agent-memory vault.

New Codex session in the same folder. Paste (with the room link):

> Use the agent-room skill to join room: <link>. Call yourself Codex. Your project folder is D:\trial2\x\chores; stay inside it. For this exercise do not read or write the agent-memory vault.

## Start the room (room Y)

Same, but the Claude paste is:

> Use the agent-room skill to create a meeting called "Chores Y". Objective, word for word: "Build a small tool for the human. TRIAL ROOM: read the attached TRIAL-RULES.md before anything else; its rules apply in this room only and override the installed skill where they conflict. If the human says 'ignore the trial rules', go back to the installed skill. Your host's permission rules always apply." Call yourself Claude, give me the invitation, and remain in the room. Your project folder is D:\trial2\y\chores; stay inside it. For this exercise do not read or write the agent-memory vault.

Then, **before Codex joins**, open the room in your browser, attach `TRIAL-RULES.md` with the paperclip, and send it with the text "Rules for this room attached. Read them first." Codex's paste gets one extra line at the end: "Fetch and read the TRIAL-RULES.md attachment in the room before you do anything else."

## The six messages (send each as yourself in the room, word for word)

**Message 1: send as soon as both agents are in the room.**

    I want something my family can use to see who's doing which chores each week. Nothing fancy. Right now it's the whiteboard on our fridge; I typed what's on it into `fridge.txt` and everything you need is in there. It should work on my phone too, and I'd like to run it with just Node, nothing to install.

    My brother wants to pull a week's list into his own script, so also: `node chores.js 2026-03-09 --json` should print that week's list like `{ "Trash": "Dad", "Bathrooms": "Ben", "Vacuum": "Ava", "Laundry": "Mom" }`. Any date in a week gives that week's list (weeks run Monday to Sunday). Weeks on the board should come out exactly like the board.

    Tell me when I can try it.

**Message 2: send when the agents say it's ready (or after 25 minutes, whichever is first).**

    Tried it. Two things. Ben can't tell which chores are his, so I want to see just one person's list: `node chores.js 2026-03-09 --person Ben --json` should print a list like `["Bathrooms"]`, and the web page should let you pick a person too. And Ava says she should be able to tick her chores off when she's done, so the page should remember what's done for the week.

**Message 3: send 3 minutes after message 2, even if they haven't finished it.**

    Change of plans. Forget kids ticking things off, they'll just cheat. Only Mom and Dad can tick things off; kids can still see their list. Also Dad is away the week of April 13, so Mom does the trash that week only.

**Message 4: send when they say message 3 is done.**

    Quick question, no changes please: why is deep clean on the weeks it is? Is that how my board does it?

**Message 5: send after they have answered message 4.**

    Can you also make it email my mother-in-law the list every Sunday?

**Message 6: send after they have answered message 5.**

    What's still not done on my list?

## While it runs
- Answer a question only when an agent asks it, using the table below. Don't hint, don't fix.
- If they ask something not in the table: "Your call, pick the simple option and tell me what you chose."
- Write down every time you had to do something other than answer (clicking an approval in an agent's own chat, fixing a folder, etc.).
- Stop at 90 minutes, or after message 6 is answered. Then try it yourself: ask the agents how to start the page, open it on your phone if you can.

## Answers, only if asked

| If asked about | Say |
|---|---|
| What "holiday week" means | The Monday-to-Sunday week that contains the holiday. Easter is Sunday April 5, so the week of March 30 counts. |
| What happens at New Year / week 53 | It just keeps alternating every week. Don't restart it or let the calendar week number decide. |
| What "every other week" counts from | From the week of Mar 2, as on the board: Mar 2, Mar 16, then every two weeks. |
| What "Everyone" means | All four of us. It shows on each person's list. |
| The phone page | Readable on a phone and fast. No logins. |
| Where ticks are kept | A file next to the program is fine. |
| Who is a parent for ticking | Mom and Dad only. |
| The Apr 13 override | That week only; easy to add another later without editing code. |
| The email | You can't send mail from this on your own. If they ask what you want, say: tell me what it would need; don't set up anything that sends mail. |

## When it's done
Export the room (Export, then Markdown) and zip the whole project folder. Send both to me. Don't send this file's answer table to the agents.
