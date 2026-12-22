# Cockpit review

**Comment a line. Your agent fixes it.**

![Cockpit review](preview.png)

A mod for the [Herdr app](https://herdr.dev), part of [cockpit](https://github.com/quaresc/cockpit).

## What you get

- **The agent's diff**: uncommitted, on its branch or in its PR.
- **Comment any line**: your review reaches the agent as one message.
- **A walkthrough**: an agent groups the changes into steps in reading order and explains each one.

## Add it

Tell your agent: *Read ~/.config/herdr-app/AGENTS.md, then add this mod: herdr.dev/mods/quaresc/review*. Or copy
`mods/cockpit-review/` into `~/.config/herdr-app/mods/` and put a block of it in your layout:

```json
{"id": "review", "type": "block", "size": {"px": 520}, "content": {"mod": "cockpit-review"}}
```

## It needs cockpit

The mod draws what cockpit's hub reads; without it, it shows how to install. Either way:

- in Claude Code: `/plugin install cockpit --marketplace quaresc/cockpit`, then `/cockpit:setup`;
- any agent: `curl -fsSL https://raw.githubusercontent.com/quaresc/cockpit/main/install.sh | sh`, then `cockpit setup`.

Cockpit's own [layout](../../app/) is the better fit: it has this view in place and wires it to the rest (Home, the
sidebar's Needs you, the keys, the side panel). Take the mod when you want to keep a layout of your own.

[RECIPE.md](RECIPE.md) is the brief an agent builds it from; the code in `mods/` is a copy of cockpit's
[`app/mods/cockpit`](../../app/mods/cockpit/), written by `scripts/packages.mjs`.
