# Cockpit browser

**A browser per agent. Your notes go straight to it.**

![Cockpit browser](preview.png)

A mod for the [Herdr app](https://herdr.dev), part of [cockpit](https://github.com/quaresc/cockpit).

## What you get

- **A real Chromium window** docked beside the agent whose page it shows, one per session.
- **Point at an element and write a note**: the agent gets it as its next message.
- **Mobile, tablet and desktop sizes** and DevTools, one click away.
- **Cmd-click a URL** in the agent's terminal to open it there.

## Add it

Tell your agent: *Read ~/.config/herdr-app/AGENTS.md, then add this mod: herdr.dev/mods/quaresc/browser*. Or copy
`mods/cockpit-browser/` into `~/.config/herdr-app/mods/` and put a block of it in your layout:

```json
{"id": "web", "type": "block", "size": {"px": 640}, "content": {"mod": "cockpit-browser"}}
```

macOS only. Then turn the browser on in Cockpit settings (Side browser: Chromium) and set `links.open` to `side` for Cmd-clicks to land in it.

## It needs cockpit

The mod draws what cockpit's hub reads; without it, it shows how to install. Either way:

- in Claude Code: `/plugin install cockpit --marketplace quaresc/cockpit`, then `/cockpit:setup`;
- any agent: `curl -fsSL https://raw.githubusercontent.com/quaresc/cockpit/main/install.sh | sh`, then `cockpit setup`.

Cockpit's own [layout](../../app/) is the better fit: it has this view in place and wires it to the rest (Home, the
sidebar's Needs you, the keys, the side panel). Take the mod when you want to keep a layout of your own.

[RECIPE.md](RECIPE.md) is the brief an agent builds it from; the code in `mods/` is a copy of cockpit's
[`app/mods/cockpit`](../../app/mods/cockpit/), written by `scripts/packages.mjs`.
