# Cockpit hub

**Your PRs, releases, mail and meetings, beside your agents.**

![Cockpit hub](preview.png)

A mod for the [Herdr app](https://herdr.dev), part of [cockpit](https://github.com/quaresc/cockpit).

## What you get

- **Inbox**: reviews asked of you, your PRs with their CI, and your tickets.
- **Releases**: what shipped today, alerts and errors per app.
- **Runbooks and routines**: the steps to ship, and agents that run on a schedule.
- **Mail, meetings and to-dos**, each with its actions one key away.

## Add it

Tell your agent: *Read ~/.config/herdr-app/AGENTS.md, then add this mod: herdr.dev/mods/quaresc/hub*. Or copy
`mods/cockpit-hub/` into `~/.config/herdr-app/mods/` and put a block of it in your layout:

```json
{"id": "inbox", "type": "block", "content": {"mod": "cockpit-hub", "props": {"app": "inbox"}}}
```

`props.app` picks the view: `inbox`, `monitor`, `runbook`, `routines`, `todo`, `mail` or `meetings`; the palette lists them all under Cockpit.

## It needs cockpit

The mod draws what cockpit's hub reads; without it, it shows how to install. Either way:

- in Claude Code: `/plugin install cockpit --marketplace quaresc/cockpit`, then `/cockpit:setup`;
- any agent: `curl -fsSL https://raw.githubusercontent.com/quaresc/cockpit/main/install.sh | sh`, then `cockpit setup`.

Cockpit's own [layout](../../app/) is the better fit: it has this view in place and wires it to the rest (Home, the
sidebar's Needs you, the keys, the side panel). Take the mod when you want to keep a layout of your own.

[RECIPE.md](RECIPE.md) is the brief an agent builds it from; the code in `mods/` is a copy of cockpit's
[`app/mods/cockpit`](../../app/mods/cockpit/), written by `scripts/packages.mjs`.
