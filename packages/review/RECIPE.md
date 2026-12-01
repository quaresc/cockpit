# Cockpit review

The diff of the agent in view, beside it: what it changed, by file and hunk, uncommitted, on its branch or in its PR.
Click a line, write a comment, and your review reaches the agent as one message it can act on.

![Cockpit review](preview.png)

Part of [cockpit](https://github.com/quaresc/cockpit), which it needs installed: the hub reads the repositories and
delivers the review, the mod draws the diff.

## What you see

A block on the right, 520px wide, a card on the `background` color:

- **Header**, 52px: the repo's name and branch, "3 files +16 −4" in monospace, a refresh button; when the agent works
  in several repos, a pill per repo.
- **Scopes**: a segmented control, Local (uncommitted) · Branch (against main) · PR (`gh`), and two toggles, unified or
  side by side.
- **Files**, each a folding row (`src/api.ts  +3 −4`), then its hunks (`@@ -1,8 +1,7 @@`): line numbers in a gutter, `-`
  lines tinted red, `+` lines green, the changed words highlighted; a renamed file names both paths, a binary one its
  size, a very large one "Large diff · N lines · Load it".
- **Comments**, a row under their line (the file and line, the line's code, your text); the composer floats over the
  list (docked under it when narrow): "api.ts:5", the code, "Leave a comment…", `⏎ add`, `esc cancel`.
- **Footer**: a To button (who gets the review) and **Submit review**, muted until a comment exists.
- Empty: "No changes to review yet · Focus an agent's terminal: its repository's changes show here, to comment line by
  line and send back."

## How it behaves

- The panel follows the focused terminal's repository; its diff refreshes every 3 s while shown.
- Branch diffs against `origin/HEAD` (else main or master) from the merge base; PR reads `gh pr diff`; a branch that
  is not checked out shows its commits and says so.
- `j`/`k` move the cursor, `c` comments the line under it, `e` opens the file, `s` splits the view, `w` asks for a
  walkthrough; in the composer `⏎` adds, `esc` cancels. A click on a line does the same as `c`.
- Submit sends every comment as one numbered message ("1) api.ts:5: … 2) …") to the agent in view, or to the one the
  To button picked (another agent in that repo, or a new one started in its checkout); refused while that agent waits
  on a question, with a toast saying so.
- Without cockpit installed the block shows the install panel.

## Built from

- A block of this mod on the right of your layout:
  `{"id": "review", "type": "block", "size": {"px": 520}, "min": 360, "content": {"mod": "cockpit-review"}}`.
- `mods/cockpit-review/`: the `review` view of cockpit's app half (`review.js`), with `diff.js` (the diff), `pills.js`,
  `sendto.js`, the kit (`ui.js`, `icons/`) and the hub client (`hub.js`). Written by cockpit's `scripts/packages.mjs`
  from `app/mods/cockpit/`.
- `mod.json`: `place: right`, `size: 520`, `focusable`.
- `herdr` functions: `focused`, `panes`, `spaces`, `agents`, `shared`/`setShared`, `run` with `agent.focus`.
- Outside its folder: reads `cockpit.json` and `hub.json`; a TCP connection to the hub, which runs `git` and `gh` in the
  agent's repository and types the review into its terminal.

## Watch out

- **It needs cockpit.** Install it first, either way:
  - in Claude Code: `/plugin install cockpit --marketplace quaresc/cockpit`, then `/cockpit:setup`;
  - any agent: `curl -fsSL https://raw.githubusercontent.com/quaresc/cockpit/main/install.sh | sh`, then `cockpit setup`.
- The PR scope needs `gh` signed in on the machine the hub runs on.
- A file over 1500 lines comes folded; Load it reads it. Renames are followed; binaries show their size only.
- A review sent to an agent that is busy lands as its next message once its turn ends.

## Done when

- `herdr-app check mods/cockpit-review` passes.
- With cockpit installed and an agent's terminal focused in a repo with uncommitted changes, Local lists its files
  with their hunks; Branch and PR switch the diff.
- A comment added on a line and Submit put "1) <file>:<line>: <text>" in that agent's terminal.
- Without `cockpit.json` the block shows "cockpit isn't installed" with both install commands.
