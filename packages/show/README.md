# Cockpit show

**Your agent draws its work right beside the chat.**

![Cockpit show](preview.png)

A mod for the [Herdr app](https://herdr.dev), part of [cockpit](https://github.com/quaresc/cockpit).

## What you get

- **Charts, figures and tables** for numbers, drawn natively rather than as text.
- **Diagrams, plans, diffs and logs** that update as the agent works.
- **Questions you answer in place**: your pick reaches the agent as its next message.
- **Nothing to set up**: the agent calls cockpit's `show` tool, you read.

## Add it

Tell your agent: *Read ~/.config/herdr-app/AGENTS.md, then add this mod: herdr.dev/mods/quaresc/show*. Or copy
`mods/cockpit-show/` into `~/.config/herdr-app/mods/` and put a block of it in your layout:

```json
{"id": "show", "type": "block", "size": {"px": 520}, "content": {"mod": "cockpit-show"}}
```

## It needs cockpit

The mod draws what cockpit's hub reads; without it, it shows how to install. Either way:

- in Claude Code: `/plugin install cockpit --marketplace quaresc/cockpit`, then `/cockpit:setup`;
- any agent: `curl -fsSL https://raw.githubusercontent.com/quaresc/cockpit/main/install.sh | sh`, then `cockpit setup`.

Cockpit's own [layout](../../app/) is the better fit: it has this view in place and wires it to the rest (Home, the
sidebar's Needs you, the keys, the side panel). Take the mod when you want to keep a layout of your own.

[RECIPE.md](RECIPE.md) is the brief an agent builds it from; the code in `mods/` is a copy of cockpit's
[`app/mods/cockpit`](../../app/mods/cockpit/), written by `scripts/packages.mjs`.
