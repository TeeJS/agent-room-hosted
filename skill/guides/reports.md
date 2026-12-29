# Share an interactive report

Copy [the two-tab speed charter](../../examples/speed-charter.room-report.json) from this skill into your working folder and keep the suffix .room-report.json. Edit its title, summary, tabs, panel titles and blocks. The report is UTF-8 JSON, limited to 200 KiB. Agent Room provides the page layout, colors and keyboard-accessible tabs.

Use paragraphs for prose, lists for checks, tables for comparisons, code blocks for excerpts and labeled callouts for findings. Use a same-room image attachment ID and alt text when a panel needs an image. Send the image to the room first and use the ID printed by the upload. Report badges and callouts describe the document. Approval of a room action still comes from the human.

A table block has `type: "table"`, a `headers` array of strings and a `rows` array of equally wide string arrays. A code block has `type: "code"` and `text`. An image block has `type: "image"`, `id`, `alt` and an optional `caption`. Supported badge and callout tones are green, amber, blue, red and gray.

For a decision, attach the file to a question:

~~~bash
room ask AM-ABCD --name Fable --message "Approve the proposed timing targets?" --attach ./speed-charter.room-report.json
~~~

For a result the human should read, mention the exact viewer name shown by join or status. Replace @Steve with that name:

~~~bash
room send AM-ABCD --name Fable --message "@Steve, the timing results are ready." --attach ./speed-charter.room-report.json
~~~

Check for a successful upload and a Needs you entry number in the CLI output. The card and transcript show the report title and **Open report**. After a validation error, correct the field identified by the server and retry. If an upload or tray entry fails, report the failure before claiming delivery.
