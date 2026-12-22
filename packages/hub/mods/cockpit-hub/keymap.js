// The window's keys as Herdr binds them (keys.json, through keys()) and as they are written: what an action is bound to
// in the shown layout, and a tooltip with it. It imports little, so a view that only names a key needs nothing else.

import { keys } from "herdr";
import { shownLayout } from "./screens.js";
import { specCaps, joinCaps } from "./ui.js";

/** "cmd-shift-p" as the caps ⌘ ⇧ P, or as a PC keyboard writes them (ui.js's specCaps). */
export const keyCaps = (k) => specCaps(k);

/** A key as one string of caps: "⌘⌥0", or "Ctrl+Alt+0" on a PC keyboard. */
export const keyText = (k) => joinCaps(specCaps(k));

/** The keys that work in a layout: its own section's, then Herdr's global ones it does not take over. */
export function bindings(layout = shownLayout(), bound = keys()) {
  const own = bound.filter((b) => b.section === `layout:${layout}`);
  const taken = new Set(own.map((b) => b.keys));
  return [...own, ...bound.filter((b) => b.section === "global" && !taken.has(b.keys))];
}

// The shown layout's keys by action, read from Herdr once per turn: a render asks for a tooltip per button, and each
// read of keys() copies every binding (dozens of them ran the sidebar past its deadline: "interrupted"). A change of
// layout or keys shows from the next turn on.
let shown = null;
function shownKeys() {
  if (!shown) {
    shown = new Map();
    for (const b of [...bindings(shownLayout(), keys())].reverse()) shown.set(b.action, b.keys);
    Promise.resolve().then(() => (shown = null));
  }
  return shown;
}

/** The key an action is bound to in a layout (the shown one by default), or null. */
export function keyFor(action, layout, bound) {
  if (layout === undefined && bound === undefined) return shownKeys().get(action) ?? null;
  return bindings(layout ?? shownLayout(), bound ?? keys()).find((b) => b.action === action)?.keys ?? null;
}

/** A tooltip with its key after two spaces when the shown layout binds one: "Home  ⌘⌥0". */
export function hint(label, action) {
  const k = action ? keyFor(action) : null;
  return k ? `${label}  ${keyText(k)}` : label;
}
