// Where the Chromium side browser's slot is in the shown layout, read from the layout's tree alone: the `web` child of
// the side panel in cockpit's layouts, the block of a package's mod in a layout of the person's. It imports nothing of
// cockpit's but the mod's name, so a link handler loads it without the hub.

import { layout, run } from "herdr";
import { MOD, APP } from "./mod.js";

/** The slot's id in cockpit's layouts. */
export const WEB = "web";

/** How wide the slot's column opens for a page, when it is narrower. */
export const WIDTH = 640;

/** The nodes from the layout's root down to the slot, or none when the layout has no slot. */
export function slotPath(tree = layout()) {
  return pathTo(tree, APP ? (node) => node.content?.mod === MOD : (node) => node.id === WEB);
}

function pathTo(node, isSlot) {
  if (!node || typeof node !== "object") return [];
  if (isSlot(node)) return [node];
  for (const child of [...(node.children ?? []), ...(node.floating ?? [])]) {
    const rest = pathTo(child, isSlot);
    if (rest.length) return [node, ...rest];
  }
  return [];
}

/** The child a stack shows. */
const shownChild = (stack) => stack.active ?? stack.children?.[0]?.id;

/** Whether the slot is on screen: nothing hidden down to it, and every stack on the way turned to it. */
export function pathShown(path) {
  return path.length > 0 && path.every((node, i) => !node.hidden && (node.type !== "stack" || !path[i + 1] || shownChild(node) === path[i + 1].id));
}

/** Brings the slot on screen: shows what is hidden down to it, turns each stack to it, and widens its column for a page. */
export function revealSlot(tree = layout()) {
  const path = slotPath(tree);
  path.forEach((node, i) => {
    if (node.hidden && node.id) run("layout.show", { id: node.id });
    if (node.type === "stack" && path[i + 1] && shownChild(node) !== path[i + 1].id) run("layout.select", { stack: node.id, child: path[i + 1].id });
  });
  const column = [...path].reverse().find((node) => node.id && node.size?.px !== undefined);
  if (column && column.size.px < WIDTH) run("layout.resize", { id: column.id, px: WIDTH });
}

/** What the tree says lies right of and below the slot: the fixed sizes of what follows it in each row and column. */
export function edgeOf(path) {
  const edge = { right: 0, bottom: 0 };
  path.forEach((node, i) => {
    const side = node.type === "row" ? "right" : node.type === "column" ? "bottom" : null;
    const at = (node.children ?? []).indexOf(path[i + 1]);
    if (!side || at < 0) return;
    for (const after of node.children.slice(at + 1)) if (!after.hidden) edge[side] += after.size?.px ?? 0;
  });
  return edge;
}
