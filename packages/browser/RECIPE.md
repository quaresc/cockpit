# Cockpit browser

A real Chromium window inside Herdr, beside the agent whose page it shows. Cmd-click a URL in the agent's terminal and
the page opens there; point at an element, write a note, and the agent gets it as its next message.

![Cockpit browser](preview.png)

Part of [cockpit](https://github.com/quaresc/cockpit), which it needs installed: cockpit ships the browser (an Electron
shell) and docks it over this mod's block; the mod says where the block is and which session is in front.

## What you see

A block on the right, 640px wide (it widens to at least 640 when a page opens). Inside it, the browser lays itself exactly
over the block:

- **Tab bar**, 36px: one tab per page of the agent's session, a `+`, and the session's name at the right.
- **Toolbar**, 40px: back, forward, reload, the profile ("Default"), the address, then buttons: page size (two
  screens), **Pick** (an arrow), **Notes** (a speech bubble with the count of notes), DevTools (`<>`) and a menu (`…`).
- **The page**, with a blue numbered badge on each element a note is about.
- **A note's composer**, a dark popup under the element: the element's tag and text (`<button> "Search"`), a text
  field, an intent (Fix, Change, Question, Approve), a priority (Blocking, Important, Suggestion), Cancel and **Add
  note**.
- While no browser is open the block draws its last frame, or "The Chromium side browser is off" with where to turn it
  on.

## How it behaves

- A browser belongs to the agent session it was opened for: it shows with that session only, and hides when another
  agent comes in front, so each agent keeps its own pages.
- The block can sit anywhere in your layout, in a column or a stack, under any id: the browser shows when the block is
  on screen. A page an agent opens for the session in front shows the block's column and turns its stack to it.
- **Cmd-click a URL** in a terminal: with `links.open` set to `side` in cockpit's config, the page opens in the browser
  beside that terminal (the mod's `link.js` runs `cockpit browse <url>` for it); otherwise Herdr opens it its own way.
- **Pick** (`⇧⌘C`): hover outlines elements, a click opens a one-line composer on one, Send hands it to the agent.
  **Notes** (`⇧⌘A`): each Add note keeps a numbered badge on its element, up to 20 a page; the bubble's list sends them
  all as one message naming each element, copies them as Markdown or clears them.
- Page size shows the page as a phone, a tablet or a laptop, scaled to fit the block.
- DevTools opens docked inside the browser.
- Without cockpit installed the block shows the install panel.

## Built from

- A block of this mod on the right of your layout:
  `{"id": "web", "type": "block", "size": {"px": 640}, "min": 320, "content": {"mod": "cockpit-browser"}}`.
- `mods/cockpit-browser/`: the `web` view of cockpit's app half (`web.js`), which also tells cockpit's hub where the
  block is, what finds the block in the layout (`slot.js`) and its terminal link handler (`link.js`, URL rule
  `(?i)^https?://`), with the kit (`ui.js`, `icons/`) and the hub client (`hub.js`). Written by cockpit's
  `scripts/packages.mjs` from `app/mods/cockpit/`.
- `mod.json`: `place: right`, `size: 640`, `focusable`, `link_handlers: [{kind: url}]`.
- `herdr` functions: `layout`, `focused`, `shared`/`setShared`, `appHome`, `exec`, `run` with `layout.show`,
  `layout.select` and `layout.resize`.
- Outside its folder: reads `cockpit.json` and `hub.json`; a TCP connection to the hub; runs the `cockpit` binary
  (`cockpit browse`) through `env` on the install's HOME. The browser itself is cockpit's `browser/` shell, started by
  the hub; it reaches the network like any browser.

## Watch out

- **It needs cockpit**, on macOS (the Chromium shell runs there only). Install it first, either way:
  - in Claude Code: `/plugin install cockpit --marketplace quaresc/cockpit`, then `/cockpit:setup`;
  - any agent: `curl -fsSL https://raw.githubusercontent.com/quaresc/cockpit/main/install.sh | sh`, then `cockpit setup`.
- Then turn the browser on: Cockpit settings → Side browser → Chromium (`sideBrowser: chromium` in cockpit's
  config), and `links.open: side` for Cmd-clicks to land in it. The first open downloads Electron once.
- Herdr adds a mod with `link_handlers` to the personal layout's handlers the first time; edit the layout's
  `link_handlers` to reorder or remove it.
- The window is a separate macOS window laid over the block: a block hidden behind another column hides it too, and a
  screenshot of the Herdr window alone shows the block's last frame.
- Herdr starts the mod's view the first time its block shows, and the view is what docks the browser. After a restart
  with the block hidden, a Cmd-click on a URL brings it up; a page an agent opens by itself stays out of sight until
  the block has shown once.
- The browser is placed from the layout's sizes until the pointer first moves over the block, which gives its exact
  place.

## Done when

- `herdr-app check mods/cockpit-browser` passes.
- With cockpit installed, `sideBrowser: chromium` and `links.open: side`, a Cmd-click on `http://localhost:…` in an
  agent's terminal opens the page over the block, with the session's name in the tab bar.
- Picking a button and adding a note puts a `1` badge on it; Send puts a message naming `<button> "…"` and the note
  in the agent's terminal.
- Focusing another agent hides the browser; coming back shows it again on the same page.
