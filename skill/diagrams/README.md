# Agent Room page and diagram kit

What an agent needs to build a decision page or a diagram page for the human, with no
browser and no export step.

| File | What it is |
|---|---|
| `AUTHORING.md` | **Start here.** The 5 steps, page shape, form contract, what the room accepts, which diagram to use. |
| `templates/decision-page.html` | Visible chart first, followed by decisions, a short summary and optional detail tabs. |
| `templates/diagram-starter.html` | A read-only page with one inline SVG diagram. |
| `guides/type-*.md` | How to draw each diagram type (54 guides). |
| `style-guide.md`, `layout-budget.md`, `primitives-core.md`, `output-spec.md`, `primitive-annotation.md` | Shared drawing rules. |
| `UPSTREAM-LICENSE` | The upstream MIT license. |

## Credit

The drawing guides, shared rules and the starter template's palette and drawing order come
from **Diagram Design** by Cathryn Lavery (LittleMight), MIT license:
https://github.com/cathrynlavery/diagram-design, copied at commit
`ff5f21a83c6d9376c111024d0fa8f375c01627fd` (also recorded in `.upstream-sha`).

## What was copied, and what was left out

Copied unchanged: the per-type guides and the five shared reference files above.

Adapted by us: both templates. Google Fonts links removed (system fonts), light and dark
skins merged into one file through CSS variables, and the decision form, CSS-only tabs and
mobile layout added.

Left out on purpose: the Python scripts (checkers, import, export), PNG/PDF export, the
doctor command, the MCP server, the icon library, the animated and interactive templates,
the importers (draw.io, Mermaid, Excalidraw, PlantUML) and brand onboarding. They need
Python or Chromium or run script in the page, and Agent Room agents need none of them.

The guides still mention the left-out scripts in places (about 78 lines). They are
informational; `AUTHORING.md` tells agents to ignore them. To refresh from upstream, re-copy
the same files at a newer commit and update `.upstream-sha`; `scripts/room_page_templates.test.mjs`
confirms the templates still pass the room's page rules.
