# Cockpit links

**Every link of a session, one click away.**

![Cockpit links](preview.png)

A mod for the [Herdr app](https://herdr.dev), part of [cockpit](https://github.com/quaresc/cockpit).

## What you get

- **A bar under your window** with the links of the session in view: its PR, ticket, CI run, deploy, design, chat
  thread and dashboards, one chip each.
- **Supported tools**: GitHub, GitLab, Bitbucket, Azure DevOps · Linear, Jira, Asana, ClickUp, Shortcut, Trello ·
  GitHub Actions, CircleCI, ArgoCD, Vercel · Figma, Miro, Excalidraw, Notion, Confluence, Google Docs, Loom · Slack,
  Teams, Discord · Sentry, Datadog, Grafana, PagerDuty, incident.io, Metabase, PostHog.

## Add it

Tell your agent: *Read ~/.config/herdr-app/AGENTS.md, then add this mod: herdr.dev/mods/quaresc/links*. Or copy
`mods/cockpit-links/` into `~/.config/herdr-app/mods/` and put a block of it in your layout:

```json
{"id": "links", "type": "block", "size": {"px": 32}, "content": {"mod": "cockpit-links"}}
```

## It needs cockpit

The mod draws what cockpit's hub reads; without it, it shows how to install. Either way:

- in Claude Code: `/plugin install cockpit --marketplace quaresc/cockpit`, then `/cockpit:setup`;
- any agent: `curl -fsSL https://raw.githubusercontent.com/quaresc/cockpit/main/install.sh | sh`, then `cockpit setup`.

Cockpit's own [layout](../../app/) is the better fit: it has this view in place and wires it to the rest (Home, the
sidebar's Needs you, the keys, the side panel). Take the mod when you want to keep a layout of your own.

[RECIPE.md](RECIPE.md) is the brief an agent builds it from; the code in `mods/` is a copy of cockpit's
[`app/mods/cockpit`](../../app/mods/cockpit/), written by `scripts/packages.mjs`.
