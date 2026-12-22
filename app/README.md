<!-- A copy of ../README.md, written by scripts/app-readme.sh: edit that one. -->

<p align="center"><img src="../docs/logo.svg" width="96" alt="cockpit logo"></p>

<h1 align="center">cockpit</h1>

<p align="center"><b>The most complete workspace for software engineers.</b><br>
Chat with Claude Code, Codex and every agent Herdr runs, review their work and ship it, all in one window.</p>

<p align="center"><a href="https://quaresc.github.io/cockpit/"><b>Website</b></a> ·
<a href="https://quaresc.github.io/cockpit/desktop.html">Herdr APP</a> ·
<a href="https://quaresc.github.io/cockpit/terminal.html">Herdr TUI</a> ·
<a href="https://github.com/quaresc/cockpit/releases">Changelog</a></p>

<p align="center"><img src="../app/preview.png" width="100%" alt="cockpit: the unified chat, review, the side browser, runbooks, routines, the inbox, charts, quota limits and links"></p>

## What you get

- **Unified chat**: every agent in tabs, with a composer that picks the mode, model and effort.
- **Review and browser**: comment a line of the agent's diff, or a spot on its page, and it gets your note.
- **Inbox, releases, runbooks and routines**: your PRs, CI, tickets and deploys, and agents on a schedule.
- **Show**: agents draw charts, tables, diagrams and questions beside their session.
- **Links and limits**: each agent's PR, ticket, CI and Slack thread one click away, and your quota left.

## Install

You need macOS or Linux, [herdr](https://herdr.dev) 0.9+ or the Herdr app, `gh` signed in, and `jq`.

**In Claude Code**

```
/plugin install cockpit --marketplace quaresc/cockpit
/cockpit:setup
```

**With any other agent**, in a shell

```sh
curl -fsSL https://raw.githubusercontent.com/quaresc/cockpit/main/install.sh | sh
cockpit setup
```

> [!NOTE]
> In the Herdr app, the gallery installs the layout in [`app/`](../app/): the whole window, with every view wired
> together. To keep a layout of your own, take its parts as mods instead, from [`packages/`](../packages/):
> [links](../packages/links/), [browser](../packages/browser/), [show](../packages/show/), [review](../packages/review/) and
> [hub](../packages/hub/). Either way it shows cockpit's data, so install cockpit as above too.

`cockpit update` updates every part later; cockpit also tells you when a new version is out, and after an update asks
once about the options it brought (`cockpit options` lists them all). In the Herdr app, **Cockpit settings** at the
foot of the sidebar has every option, the version you run and the published one, and a button that checks for a new one.

<details>
<summary><b>Questions</b></summary>

- **Do I need API tokens?** No. cockpit reads what your agents already reach through MCP, and GitHub through `gh`.
- **What does it cost?** Nothing. Work it asks an agent to do (recaps, routines, briefs) is billed to that agent.
- **Herdr app or herdr?** Either, or both. Setup asks.
- **Is my data sent anywhere?** No. It stays on your machine.

</details>

<details>
<summary><b>Agents and tools</b></summary>

- Works with every agent Herdr runs.
- Tickets, CI, meetings, mail and deploys come from MCP servers you already use. Setup knows Linear, Jira, GitHub,
  GitLab, CircleCI, Datadog, Sentry, Gmail and Google Calendar, and your agent maps any other.
- Agents draw charts, tables and diagrams beside their session with the `show` tool.
- Agents check pages in a browser beside them: terminal-browser in a pane, or in the Herdr app on macOS a Chromium
  window in the side panel, with a browser per agent session, DevTools, and elements you point at for that agent.

</details>

## More

[Getting started](../docs/getting-started.md) · [Configuration](../docs/configuration.md) · [Show blocks](../docs/show.md) ·
[The Chromium side browser](../docs/browser.md) ·
[Troubleshooting](../docs/troubleshooting.md) · [Changelog](https://github.com/quaresc/cockpit/releases) ·
[Contributing](../CONTRIBUTING.md) · MIT ([notices](../THIRD_PARTY_NOTICES.md))
