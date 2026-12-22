# Cockpit show

What the agent shows you, beside its session: the charts, tables, figures, diagrams, diffs, logs and questions it
draws with cockpit's `show` tool, each a view of named blocks you can read, sort, zoom and answer.

![Cockpit show](preview.png)

Part of [cockpit](https://github.com/quaresc/cockpit), which it needs installed: the hub keeps the views the agents
draw, the mod draws them natively.

## What you see

A block on the right, 520px wide, a card with a 10px radius on the `background` color:

- **Header**, 52px: the view's icon, its title ("Quota rollout"), under it its name, when it was drawn and how many
  blocks; at the right the session's mark.
- **Tabs**, one per view the session drew, newest first ("Quota rollout", "Plan: quota limits").
- **Blocks**, top to bottom, each a card with its icon and title: `stats` as tiles (label, a large figure, a delta
  pill in green or red, a sparkline); `chart` as a line, area, bar or donut plot with axes, a legend and `−`/`+` zoom;
  `table` with sortable headers and draggable column edges; `flow`, `sequence` and `mermaid` as native diagrams;
  `diff` with folding files, unified or side by side; `log` tailing a command; `image` and `compare` (two screenshots,
  a slider between them); `markdown`; `choice` as numbered buttons and `confirm` as a question with two buttons.
- **Footer**, 28px: the keys (`j/k` blocks, `tab` focus, `^P` commands, `o` page when the view has a URL).
- Empty: "No documents yet · When an agent shows a chart, a diagram, a diff, a plan or a question, it lands here."

## How it behaves

- The panel follows the session in view (the focused pane's terminal); a view the agent draws appears within a second,
  and a block it updates (a tailed log, a refreshing chart) redraws in place.
- `j`/`k` move between blocks, `1-9` pick a table's sort column, `tab` gives a block the keyboard, `esc` leaves it.
- A `choice` or `confirm` block sends its answer back to the agent as its next message; a line comment on a `diff`
  block (click a line, write, ⏎) does the same, several at once with Submit.
- A `blueprint` block (a Mermaid plan) draws its boxes done / in progress / to do with a progress bar; a click on a
  box opens a composer whose text reaches the agent as a change request about that step.
- Without cockpit installed the block shows the install panel.

## Built from

- A block of this mod on the right of your layout:
  `{"id": "show", "type": "block", "size": {"px": 520}, "min": 320, "content": {"mod": "cockpit-show"}}`.
- `mods/cockpit-show/`: the `show` view of cockpit's app half (`show.js`), with `plot.js` (charts), `diagram.js`
  (flowcharts and sequence charts), `diff.js`, `codeblock.js`, the kit (`ui.js`, `icons/`) and the hub client
  (`hub.js`). Written by cockpit's `scripts/packages.mjs` from `app/mods/cockpit/`.
- `mod.json`: `place: right`, `size: 520`, `focusable`.
- `herdr` functions: `focused`, `layout`, `shared`, `run` with `layout.show`/`layout.select` (a diff comment's review
  opens the review mod when the layout has it).
- Outside its folder: reads `cockpit.json` and `hub.json`; a TCP connection to the hub; `curl` fetches a picture an
  agent gives by URL into `data/cockpit/show/` in the Herdr home, `sips` (macOS) or `file` reads its size.

## Watch out

- **It needs cockpit.** Install it first, either way:
  - in Claude Code: `/plugin install cockpit --marketplace quaresc/cockpit`, then `/cockpit:setup`;
  - any agent: `curl -fsSL https://raw.githubusercontent.com/quaresc/cockpit/main/install.sh | sh`, then `cockpit setup`.
  The agent draws with `mcp__cockpit__show` (Claude Code's plugin) or `cockpit mcp` (any other agent); setup wires them.
- A view belongs to the terminal it was drawn from: a shell with no agent lists nothing, and a session cockpit drives
  itself (no terminal) shows under its chat only.
- Pictures are drawn only from the Herdr home: a `file:` path outside it is copied first, a URL fetched with `curl`.
- Charts count in thousands (`1.2k`); a measured quantity names its unit in its column (`p95 (ms)`).

## Done when

- `herdr-app check mods/cockpit-show` passes.
- With cockpit installed, an agent calling `show` with a `stats` and a `chart` block draws both within a second,
  titled as given; `j` moves the cursor to the chart and `+` zooms it.
- A `choice` block answered by its `1` key puts the chosen label in the agent's terminal.
- Without `cockpit.json` the block shows "cockpit isn't installed" with both install commands.
