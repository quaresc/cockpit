# Cockpit links

The links of the agent in view, as a bar under your window: its branch and how far it is from the remote, then its PR,
ticket, CI run, deploy, design and Slack thread, each a chip named after its service, and the documents it showed you.
On the left, how many agents need you, work, are ready or done.

![Cockpit links](preview.png)

Part of [cockpit](https://github.com/quaresc/cockpit), which it needs installed: the hub reads the sessions and their
links, the mod only draws them.

## What you see

A 32px bar on the theme's `chrome` color, 13px UI type, monospace for the branch and counts. Left to right:

- **Counts**: "2 need you" (a `blocked` dot, red), "3 working" (a spinner), "5 done" (a `done` dot); each is a
  button, the cockpit layouts' Home behind it.
- **Branch** of the agent in view, with `↑3 ↓1` (ahead and behind) and `±5` (uncommitted files) in monospace.
- **Links**, one chip per service the hub knows for that session, in this order when present: GitHub (the PR), Linear
  or Jira (the ticket), CI (a dot in the run's color: green passing, red failing, grey running), the deploy (Argo,
  Vercel…), Figma, Slack, Datadog, Sentry; then the agent's documents (what it showed with `show`). Chips that do not
  fit fold into a `+2` chip whose menu lists them.
- **Queued prompts** and **stopped agents**, as counts, when there are any; "hub offline" only when the hub is down.

## How it behaves

- The bar follows the agent in view: the focused pane's terminal, else the agent whose chat is open. A plain shell
  shows the counts alone.
- Click a chip to open the link in the default browser; hover for the full title (the PR's, the ticket's).
- The CI chip's dot changes color as the run moves; the PR chip says "merged" once it is.
- `+2` opens a menu of the chips that did not fit.
- Without cockpit installed (no `cockpit.json` in the Herdr home) the block shows the install panel instead.

## Built from

- A block of this mod anywhere in your layout, 32px high and the window's width:
  `{"id": "links", "type": "block", "size": {"px": 32}, "content": {"mod": "cockpit-links"}}`.
- `mods/cockpit-links/`: the `status` view of cockpit's app half (`status.js`), with the kit it draws with (`ui.js`,
  lucide icons in `icons/`) and the hub client (`hub.js`); `mod.js` names the mod and its view, `main.js` wraps the
  view. Written by cockpit's `scripts/packages.mjs` from `app/mods/cockpit/`.
- `herdr` functions: `focused`, `agents`, `terminals`, `spaces`, `shared`, `run` with `agent.focus`.
- Outside its folder: reads `cockpit.json` in the Herdr home and the hub's `hub.json`; a TCP connection to the hub on
  `127.0.0.1`; `open` (macOS), `xdg-open` (Linux) or `cmd /c start` (Windows) for a link.

## Watch out

- **It needs cockpit.** Install it first, either way:
  - in Claude Code: `/plugin install cockpit --marketplace quaresc/cockpit`, then `/cockpit:setup`;
  - any agent: `curl -fsSL https://raw.githubusercontent.com/quaresc/cockpit/main/install.sh | sh`, then `cockpit setup`.
  Setup writes `cockpit.json` into the Herdr home; the bar fills in by itself once it is there.
- Links come from the sources cockpit's setup connected (GitHub through `gh`; tickets, CI and deploys through MCP
  servers): a service that is not connected has no chip.
- The keys it mentions in tooltips are the cockpit layouts' (`cockpit.queue`…); in your own layout they do nothing
  unless you bind them.

## Done when

- `herdr-app check mods/cockpit-links` passes.
- With cockpit installed and an agent focused whose branch has a PR, the bar shows the branch, `↑ ↓ ±` and a GitHub
  chip; clicking it opens the PR.
- A count's click runs `cockpit.home`, which does nothing outside the cockpit layouts.
- Narrowing the window folds the rightmost chips into `+N`, and `+N` lists them.
- Without `cockpit.json` the block shows "cockpit isn't installed" with both install commands.
