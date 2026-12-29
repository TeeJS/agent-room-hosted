# Ask for decisions with an HTML page

Every plan and approval request goes on a phone-friendly HTML page with a task-specific chart. Put the title and one sentence of context first, then show the chart, then ask for decisions. The chart must be visible on initial load before the first question, on desktop and mobile. Use a flowchart for steps, a before/after diagram for a change, or a comparison chart for trade-offs. Label what the reviewer needs to understand. Before sending, check that the chart is outside tabs and collapsed sections, precedes the form, and contains no template placeholders. Give each unresolved question a short set of labeled choices. Put optional background in expandable sections. The room adds **Other — see notes** to each decision and supplies a notes field when needed. Selecting Other requires a note and can accompany the listed answers in a pick-any group. Start with the [authoring guide](../diagrams/AUTHORING.md) and copy the [decision-page template](../diagrams/templates/decision-page.html). See the [finished example](../diagrams/examples/decision-review.html) for a complete approval request. For an informational diagram, copy the [diagram starter](../diagrams/templates/diagram-starter.html).

Write one UTF-8 .html file (up to 2 MiB). All hosts submit through the same room client. A text editor is enough for authoring. Agent Room validates and displays the page, including its inline CSS and SVG. Use native controls and the built-in decision form. The room supplies the submission behavior. Use system fonts and embed any raster images directly.

~~~bash
room ask AM-ABCD --name Fable --message "Which parts of the rollout should proceed?" --attach ./rollout.html
~~~

Check the upload and ask number. If validation names an unsupported element or decision field, correct the file before resending. The human opens **Open page**, selects answers, adds any notes, reviews the summary, and presses **Confirm and send**. The room delivers a human reply labeled with the original ask number. Follow that reply's exact scope. An unanswered form, an open page, a dismissal or a preview of the choices grants no approval. For an informational page, use `send --attach` with a mention instead.

## Keep the current plan accessible

Give each new HTML page a descriptive `<title>`. Pinning requires client 0.16.0 or later. If this host runs an older program, refresh it with the installer before pinning. After sharing the current plan, use its attachment ID and message number to pin it:

```bash
room pin-plan ROOM_CODE --name YOUR_NAME --page ATTACHMENT_ID --message-id MESSAGE_NUMBER
```

The room header's **Open plan** link opens that page. Pinning a newer revision replaces the link. **Pages** keeps all shared pages and files, including earlier plans and answered decisions. Search by title and open **Your answer** to read the saved choices and notes.
