# Cockpit hub

Your day beside your agents: the inbox (reviews asked of you, your PRs, CI, tickets), the monitor (releases and their
rollout), runbooks, routines, to-dos, mail and meetings, each a full view you put in a block or open in a tab.

![Cockpit hub](preview.png)

Part of [cockpit](https://github.com/quaresc/cockpit), which it needs installed: the hub fetches every source and
carries out every action, the mod draws the views.

## What you see

One mod, seven views, picked by `props.app`; each a card with a 10px radius on the `background` color, a 52px header
(icon, title, "updated 16:35", freshness chips per source, buttons with their key), a `/` filter field, and a footer
of keys (`j k` move, `⏎` main action, `space` fold, `tab` details, `^P` commands). Without `props.app` a block shows
the inbox.

- **inbox**: groups Alerts (CI failed, a preview expiring), Reviews ("2 for you · 2 team · 3 bots · 1 muted"), Your
  PRs (each with its state pill: Ready to merge, Waiting on checks, Blocked: CI is failing), tickets; each row its
  repo and number in monospace, title, who, age; a count badge per group.
- **monitor**: tiles Production (Ok / Moved, with how many releases moved and alerts), Releases today (a bar per
  app), Alerts (of N monitors, a cell per monitor), New errors; then Apps and Releases lists (version, when deployed,
  p95 sparkline, errors), and a detail column for the picked app (Running, Deployed, Monitors, History, Releases,
  Actions: Investigate, Open, ArgoCD, Unpin, Refresh).
- **runbook**: the steps to ship the work in view, each with its command, state and who ran it.
- **routines**: the hub's scheduled agent runs, when they run next and their last output.
- **todo**: your to-dos across sessions, done ones folded.
- **mail**: the latest 15 Unread above the latest 15 Read (dimmed), newest first; sender in its person color, subject,
  snippet, age; a reading panel for a thread.
- **meetings**: today's and the week's, each with Join and a brief the agent wrote.

## How it behaves

- Every view refreshes by itself when the hub's source moves (a push from the hub), and `⇧R` fetches now.
- `j`/`k` move, `⏎` runs the row's main action, `space` folds a group, `tab` opens details, `/` filters, `esc` clears.
- Actions run through the hub: rerun a CI job, extend or stop a preview, mark a ticket Done, archive or reply to a
  mail, run a runbook step, start a routine now; each with a toast carrying Undo instead of a confirm.
- Right-click a row for the same actions as a menu; hover shows them as buttons.
- Without cockpit installed every block shows the install panel.

## Built from

- A block per view you want, each the same mod with `props.app`:
  `{"id": "inbox", "type": "block", "content": {"mod": "cockpit-hub"}}` (the inbox),
  `{"id": "monitor", "type": "block", "content": {"mod": "cockpit-hub", "props": {"app": "monitor"}}}`; or a tab,
  `tab.new {"mod": "cockpit-hub", "props": {"app": "mail"}}`. The palette lists all seven under Cockpit.
- `mods/cockpit-hub/`: the `inbox`, `monitor`, `runbook`, `routines`, `todo`, `mail` and `meetings` views of
  cockpit's app half, with `feed.js` (shared subscriptions), `start.js` (starting an agent from a row), `reader.js`,
  the kit (`ui.js`, `icons/`) and the hub client (`hub.js`). Written by cockpit's `scripts/packages.mjs` from
  `app/mods/cockpit/`.
- `mod.json`: `place: none`, `focusable`, a palette entry per view (`tab.new` with its `props.app`).
- `herdr` functions: `focused`, `terminals`, `spaces`, `shared`/`setShared`, `notify`, `run` with `tab.new`,
  `agent.focus`, `space.select`.
- Outside its folder: reads `cockpit.json`, `hub.json` and the files the routines show; a TCP connection to the hub,
  which reaches the sources (GitHub through `gh`, the rest through the MCP servers setup connected).

## Watch out

- **It needs cockpit.** Install it first, either way:
  - in Claude Code: `/plugin install cockpit --marketplace quaresc/cockpit`, then `/cockpit:setup`;
  - any agent: `curl -fsSL https://raw.githubusercontent.com/quaresc/cockpit/main/install.sh | sh`, then `cockpit setup`.
- Each view shows what its source gives: the monitor needs a deploy platform and Datadog, mail a mail server, meetings
  a calendar; without one the view says what to connect.
- Inbox and mail requests (reruns, previews, marking a ticket Done, archiving) go through the source's MCP server, or
  a Claude Code session with its connectors; GitHub Actions reruns through `gh`.
- The keys named in the footers are the views' own; the cockpit layouts' `⌘⌥1…7` switch views there, not here.

## Done when

- `herdr-app check mods/cockpit-hub` passes.
- With cockpit installed, a propless block shows the inbox with its groups; a block with `{"app": "monitor"}` shows
  the tiles and the apps list; "Mail" in the palette opens the mail view in a tab.
- `j` then `⏎` on a review row opens the PR; `b` on an unread mail archives it with an Undo toast.
- Without `cockpit.json` the block shows "cockpit isn't installed" with both install commands.
