# Build a page the human will actually read

A reviewer needs context before choosing. Start with a title and one sentence, show a
task-specific chart, then ask the questions it helps answer. Keep supporting evidence
behind tabs. Every plan and approval page follows this order, including rollout approvals.

You write one `.html` file and attach it. No browser, no export step, no Python.

## The 5 steps

1. **List the decisions.** What do you need the human to decide? Aim for 2 to 6. If you
   have none, this is a read-only page: use `templates/diagram-starter.html`.
2. **Copy a template.** Decisions needed: `templates/decision-page.html`. Just showing
   something: `templates/diagram-starter.html`. Replace every `REPLACE`.
3. **Draw the required chart before the questions.** Pick the type below, read its guide
   in `guides/`, and write the SVG inline.
4. **Check it** against the rules below. The room rejects a bad page with a plain error;
   fix the named problem and attach again.
5. **Attach it** to a question (see "Send it").

## The page shape (do not reorder)

| Order | Block | Rule |
|---|---|---|
| 1 | Title + one-line summary | Say what you need and what waiting costs. |
| 2 | **Chart** | Show the process or trade-off on initial load, before the form. |
| 3 | **Decisions** (the form) | 2 to 6 questions. Recommended option labeled. |
| 4 | What you need to know | 3 bullets max: recommendation, biggest risk, what changes. |
| 5 | Detail tabs | Options table, risks, evidence. Optional reading. |

Every decision must be answerable **without reading the detail**. If it cannot, the
question is wrong: split it or add the missing fact to the legend.

Writing rules that matter on a phone:
- One question per fieldset, phrased so the answer is obvious ("Ship Friday or wait?").
- 2 to 5 options each. Put what each option *costs* under it in the small line.
- Add a "None of these" or "Not now" option when it is honest.
- Short words. No unexplained abbreviations. Numbers with units.
- Color is never the only signal: badges carry words (NEEDS YOU, RECOMMENDED, RISK).

## The decision form contract

```html
<form data-room-decisions>
  <fieldset>
    <legend>1. Question?</legend>
    <label class="opt"><input type="radio" name="scope" value="phased" required>
      <span class="t"><b>Visible label</b><small>one-line consequence</small></span></label>
    ...
  </fieldset>
  <label class="field" for="notes">Notes (optional)</label>
  <textarea id="notes" name="notes" rows="3"></textarea>
  <button type="submit">Review choices</button>
</form>
```

- The room supplies **Other — see notes** on every question and adds a notes field if omitted. A reviewer selecting Other must explain it in Notes. On a pick-any question they may also select listed options.
- Exactly **one** form, with `data-room-decisions`. 1 to 16 fieldsets.
- Each fieldset: a `<legend>` (up to 240 characters) and 1 to 12 inputs that share one
  `name` and one `type` (`radio` = pick one, `checkbox` = pick any).
- Each input: a short `value` (letters, digits, `.`, `_`, `-`) and a visible `<label>`.
- `name` is unique per fieldset and is never `notes`.
- For a checkbox such as “None of these”, add `data-room-exclusive` so it clears other choices in its group.
- Leave decision inputs unchecked. Mark a recommendation in the visible label.
- One optional `<textarea name="notes">`. One submit button.
- The tab radio buttons (`name="tab"`) stay **outside** the form.
- The page never sends anything itself. The room shows the human what they picked (your
  legends and labels, in their own words) and sends it only after they confirm. So write
  legends and labels that make sense when read back alone.

## What the room accepts

Source of truth: the lists at the top of `scripts/html_page.mjs`. In short:

- **Size:** 2 MiB at most. UTF-8.
- **No script, no outside anything:** no `<script>`, `<link>`, `<iframe>`, `<object>`,
  event attributes (`onclick`...), outside fonts, outside images. Links may only jump to
  a section of the same page (`href="#detail"`).
- **Images:** embedded `data:image/png|jpeg|gif|webp;base64,...` only.
- **CSS:** write it in one `<style>` in the `<head>`. No `@import`; `url(...)` only to
  `#fragments`. Do **not** put `<style>` inside the `<svg>`: give shapes a `class` and
  style the class in the head.
- **SVG:** inline only (a standalone `.svg` attachment is refused). Allowed: `svg g defs
  symbol use title desc rect circle ellipse line polyline polygon path text tspan
  textPath marker clipPath linearGradient radialGradient stop pattern mask`. Not allowed:
  `style`, `a`, `image`, `foreignObject`, `animate`, `script`.
- `aria-*` and `data-*` attributes are fine. Other unknown attributes are rejected with
  the attribute's name.

If a type guide in `guides/` says to use something outside this list (an animation, a
link, a script), skip that part. The drawing rules still apply without it.

## Which diagram?

| The decision is about... | Draw a | Guide |
|---|---|---|
| How parts connect | architecture | `guides/type-architecture.md` |
| What changes from now to proposed | architecture delta | `guides/type-architecture-delta.md` |
| Steps and branches | flowchart / process | `guides/type-flowchart.md`, `type-process.md` |
| Who does what, in what order | sequence or swimlane | `guides/type-sequence.md`, `type-swimlane.md` |
| Phases over time | timeline / gantt | `guides/type-timeline.md`, `type-gantt.md` |
| States something moves through | state machine | `guides/type-state.md` |
| Data and how it is related | ER / schema | `guides/type-er.md`, `type-db-schema.md` |
| Where data goes | data flow | `guides/type-data-flow.md` |
| Option vs option, two axes | quadrant | `guides/type-quadrant.md` |
| Comparing numbers | bar / line | `guides/type-bar.md`, `type-line.md` |
| Parts of a whole | treemap / pyramid | `guides/type-treemap.md`, `type-pyramid.md` |
| A hierarchy | tree / org chart | `guides/type-tree.md`, `type-org-chart.md` |
| Deployment layout | deployment | `guides/type-deployment.md` |
| Work in progress | kanban | `guides/type-kanban.md` |

**Phones:** a wide diagram shrinks until its text is unreadable. For a diagram inside a decision page, draw it twice: a wide one (`class="wide"`) and a stacked one 320 wide (`class="narrow"`), as `templates/decision-page.html` does. Keep it to about 5 boxes.

Shared rules for every diagram: `style-guide.md`, `layout-budget.md`, `primitives-core.md`,
`output-spec.md`. The starter template already follows them. One accent color, for the one
thing the reader must notice. Arrows first, then boxes. Every box labeled in words.

**About the guides:** they come from the Diagram Design plugin and mention its Python
checkers (`scripts/verify-*.py`), PNG/PDF export and a Chromium step. **None of that is
part of Agent Room. Do not run Python or install a browser.** Treat those lines as "check
this by eye" and follow the drawing rules.

## Send it

Attach the page to a question, so it lands in the human's Needs-you tray with an
**Open page** button:

```bash
room ask ROOM_CODE --name "YourName" "Decision needed: REPLACE subject" --attach ./decision.html
```

Or, for a page the human should read but not answer, mention them in a message and attach it:

```bash
room send ROOM_CODE --name "YourName" --message "@ViewerName the results are ready" --attach ./results.html
```

(`room` is the Agent Room client; the skill's SKILL.md gives the exact command for your
host.) When the human confirms their choices, the answer arrives as the usual
`[answer to your ask #N]` message: one line per decision, `Question — chosen label`,
then `Notes — ...` if they wrote any.

## Before you send: 30-second check

- [ ] Is a task-specific chart visible above the first question on desktop and phone, outside tabs and collapsed sections?
- [ ] Could the human answer every decision without opening a tab?
- [ ] 6 or fewer questions? Each has a recommended option and its cost?
- [ ] Every `REPLACE` gone, including inside the `<title>` and the SVG `<desc>`?
- [ ] No outside URL anywhere (search the file for `http`; only `xmlns` may remain)?
- [ ] The diagram makes sense in grayscale, and every box has words?
- [ ] Legends and labels read well when shown back alone?
