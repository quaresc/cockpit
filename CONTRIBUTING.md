# Contributing to cockpit

Thanks for helping. Issues and pull requests are welcome; for anything larger than a fix, open an issue first so we can
agree on the shape before you write it.

## What the repo holds

| Path | What it is |
| --- | --- |
| `herdr/tui/` | The Rust workspace behind the one `cockpit` binary: `core` (shared kit, agents table, transcripts), `hub` (the background process every app talks to), the space apps (`agents`, `inbox`, `runbook`, `show`, `todo`, `meetings`, `monitor`, `routines`, `palette`), `connectors` (the MCP client the hub calls your servers with, and each source's mapping), `update` (self-update) and `cli` (the binary and its subcommands, the MCP server). |
| `app/` | The Herdr app half: `layouts/`, the `mods/cockpit/` mod (plain ES modules on Herdr's `gpui-kit`), `keys.json` and `RECIPE.md`. `docs/app.md` explains how it fits together. |
| `packages/` | Five of the mod's views as mods of their own for the Herdr gallery (`links`, `browser`, `show`, `review`, `hub`), each with its `RECIPE.md` and `preview.png`. The `mods/` folders are written by `scripts/packages.mjs` from `packages.json`: never edit them, run the script. |
| `browser/` | The Chromium side browser: an Electron shell in plain ES modules (`main/`), its toolbar (`ui/`), the pinned versions it runs on (`pins.json`) and its tests. `docs/browser.md` is its guide. |
| `plugin/` | The Claude Code plugin: TypeScript hooks in `hooks/`, commands, the side-browser skill, tests in `tests/`. |
| `codex/` | The Codex plugin: the MCP server entry and the same side-browser skill. |
| `herdr/*.sh` | The herdr TUI integration: the scripts `herdr-plugin.toml` binds to keys and events. |
| `install.sh` | The shell install for agents other than Claude Code. |
| `scripts/` | Developer tools: the GUI sandbox, the skill-copies check. |
| `site/`, `docs/` | The website, the README's pictures, and the tooling that renders them (`docs/screenshots/`). |

## Build and test

### The Rust half

```sh
cd herdr/tui
cargo build
env -u HC_TERMINAL_ID -u HC_TERMINAL_SOCKET -u HC_SCOPE cargo test --workspace
```

Run the tests outside a Herdr terminal, or unset those variables as above: they point cockpit at your live window.
On macOS, hub tests that wait on file watches (`hub/tests/protocol.rs`, `hub/tests/sessions.rs`) can time out when
starting a watch is slow in the checkout's folder (seconds instead of milliseconds); copy the test binary to `/tmp` and run it there with
`CARGO_MANIFEST_DIR=$PWD/hub` to tell a slow watch from a real failure. Snapshot tests use `insta`; review changed
snapshots with `cargo insta review`.

### The Herdr app half

The mod has no build step: Herdr loads `app/mods/cockpit/*.js` as they are. Work on it in the sandbox, never in your
own Herdr window:

```sh
COCKPIT_SANDBOX=/tmp/cc-me sh scripts/sandbox.sh start   # a separate window on the acme demo world, its own hub
sh scripts/sandbox.sh show inbox                         # bring a view to the front
sh scripts/sandbox.sh shot /tmp/inbox.png                # screenshot it
sh scripts/sandbox.sh check                              # herdr-app check on the mod
sh scripts/sandbox.sh stop
```

The sandbox runs on a fake HOME with its own hub and copies `app/` into its window on every save. Keep
`COCKPIT_SANDBOX` short (macOS caps socket paths at 104 bytes). It gets an empty herdr-core of its own (`HC_SESSION`,
by default the sandbox folder's name), so none of your terminals shows in it. That herdr-core runs with your real HOME:
the sandbox's `hc` refuses to type a line into its terminals (a fix's command, a runbook step, a prompt) unless
`SANDBOX_ALLOW_SEND=1`, and a fix in the sandbox's Cockpit settings shows its command rather than running it. The top
of `scripts/sandbox.sh` lists every command.

### The Chromium side browser

The shell has no build step either. Its unit tests need Node 22.13 or later (the cookie readers use `node:sqlite`); the
end-to-end test starts a real Electron on a home folder of its own, with Chromium's mock keychain:

```sh
node --test browser/tests/*.test.mjs
sh scripts/browser-smoke.sh        # macOS: the pinned Electron, downloaded once and checked, then the end-to-end test
```

`COCKPIT_BROWSER_ELECTRON` names an Electron you already have, such as the one `cockpit browser install` put under
`~/.cache/cockpit/browser/electron/`. To run the shell from a build that lives outside its checkout,
name its folder with `COCKPIT_BROWSER_DIR`; `COCKPIT_BROWSER_ELECTRON` and `COCKPIT_AGENT_BROWSER` name other programs
than the pinned ones. Never start it on another home folder without `COCKPIT_SANDBOX` or
`COCKPIT_BROWSER_MOCK_KEYCHAIN=1` set: without a keychain macOS asks, on screen, where to keep Chromium's cookie key.
The sandbox sets the first.

### The plugins

```sh
claude plugin validate plugin
claude plugin test plugin
sh scripts/check-skills.sh
```

`plugin/skills/side-browser/SKILL.md` and `codex/skills/side-browser/SKILL.md` must stay in step: change both, and keep
what only one agent should read between `<!-- agent: … -->` and `<!-- /agent -->` lines.

`sh scripts/check-skills.sh` also checks that `plugin/hooks/sites.ts` lists the same site kinds as
`herdr/tui/core/src/sites.rs`: add a site to both.

To type-check the hooks, load the plugin once from this folder (`claude --plugin-dir plugin`), which lays Claude Code's
types in `plugin/.claude-plugin/types/` (ignored by git), then run `npx -p typescript tsc -p plugin`.

## The demo world, and no real data

Every fixture, snapshot, screenshot and example uses the fictional acme world: repos `acme/api` and `acme/web`, tickets
like `ENG-412`, people Maya, Sam, Priya, Leo and Omar, `me@acme.example` and `@example.com` addresses.
`docs/screenshots/demo_data.py` builds it. Never commit anything from a real workspace: no employer or customer names,
real ticket keys, ids, URLs, tokens, e-mail addresses or home-folder paths.

## Screenshots

The SVGs and PNGs in `docs/` are rendered from the demo world; `docs/screenshots/README.md` explains each script.
`sh docs/screenshots/app_shots.sh [view ...]` shoots the sandbox window in both themes into `docs/app/`. Compress new
PNGs losslessly before committing (`oxipng -o 4 --strip safe <file>`).

## Quality gate

Run what applies to your change before opening a pull request; CI runs all of it.

```sh
cd herdr/tui
cargo fmt --check
cargo clippy --workspace --all-targets --locked -- -D warnings
env -u HC_TERMINAL_ID -u HC_TERMINAL_SOCKET -u HC_SCOPE cargo test --workspace
cd ../..
shellcheck -S warning herdr/*.sh install.sh scripts/*.sh docs/screenshots/*.sh
for f in app/mods/cockpit/*.js; do node --input-type=module --check < "$f" || echo "$f"; done
for f in browser/main/*.js browser/main/*/*.js browser/ui/*.js; do node --check "$f" || echo "$f"; done
node --test browser/tests/*.test.mjs
claude plugin validate plugin && claude plugin test plugin
sh scripts/check-skills.sh
sh scripts/app-readme.sh --check
```

`app/README.md` is a copy of `README.md` for visitors from the Herdr gallery: edit the root one, then run
`sh scripts/app-readme.sh`. After a change to the mod, `node scripts/packages.mjs` writes the packages again (CI checks
they are current with `--check`), and `sh scripts/sandbox.sh check-packages` runs `herdr-app check` on each. The
gallery pictures, `app/preview.png` and each package's `preview.png`, come from `docs/screenshots/cards/` (see its
README).

Rust is formatted by `cargo fmt` with `herdr/tui/rustfmt.toml` (160 columns). The minimum Rust version is the
workspace's `rust-version` in `herdr/tui/Cargo.toml`.

## Third-party code and notices

Code ported from another project keeps a header naming its source and licence, and gets an entry in
`THIRD_PARTY_NOTICES.md`. After a change to `Cargo.lock`, regenerate the crate notices and commit them (CI checks they
are current):

```sh
cargo install cargo-about --locked --features cli
cd herdr/tui && cargo about generate --locked -o THIRD_PARTY_CRATES.md about.md.hbs
```

A new licence among the crates has to be added to `accepted` in `herdr/tui/about.toml` first.

## Adding an agent

cockpit knows each agent through one row of the table in `herdr/tui/core/src/agent.rs`: how to start, resume, fork and
run it headless. Reading its past sessions (search, recaps, costs) is a reader in `herdr/tui/core/src/transcripts.rs`,
and wiring cockpit's MCP server into its config is `herdr/tui/cli/src/connect.rs`. Add tests beside each.

## Commits and pull requests

- One topic per pull request, with a short description of what changes for the person using cockpit.
- Commit subjects are one short line saying what changes, e.g. `Inbox: rerun GitHub Actions CI through gh`.
- Doc comments are one or two plain sentences in the present tense, saying what the code does.
- Don't bump versions or edit `CHANGELOG.md`: the maintainer runs the `release` workflow, which opens a pull request
  doing both; merging it tags the version and builds the binaries.

By contributing, you agree that your contributions are licensed under the MIT licence of this repository.
