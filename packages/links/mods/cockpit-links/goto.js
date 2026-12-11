// Go to file (⌘P): every file of the project the side panel follows, ranked as you type (match.js), each with its git
// mark; ⏎ opens it in cockpit's editor, at a line when the query ends with `:12`, ⌘⏎ puts `@path` in the chat's box,
// ⇧⏎ opens it in the person's own editor. The listing is kept a minute per project, so the popup opens at once.

import { div } from "gpui-kit";
import { h_flex, v_flex, InputState, Input } from "gpui-base";
import { exec, props, openOverlay, closeOverlay, shared, setShared, settings, run } from "herdr";
import { tokens, alpha, TEXT, RADIUS, Icon, Kbd, Badge, Spinner, Overline, ownKey, ownKeystroke } from "./ui.js";
import { rank, parseQuery, pieces, pushRecent } from "./match.js";
import { openCode, openOutside } from "./code.js";
import { where, statusOf } from "./projects.js";
import { layoutName } from "./screens.js";
import { fileIcon } from "./files.js";
import * as hub from "./hub.js";
import { MOD } from "./mod.js";

/** The most files read from a project. */
const MAX_FILES = 20_000;
/** How long a project's listing is kept. */
const KEEP_MS = 60_000;
const ROWS = 10;
const ROW_H = 32;
/** The recent files of each project, newest first: {[root]: [path]}. */
export const RECENT = "cockpit.goto.recent";

const LISTED = Symbol.for("cockpit.files.v1");
const cache = () => (globalThis[LISTED] ??= new Map());

/** Opens the popup on the project the side panel follows. */
export function openGoto() {
  openOverlay({ mod: MOD, kind: "popup", frame: "none", width: 1, height: 1, at: { x: 0, y: 0 }, props: { app: "goto", popup: true } });
}

/** Forgets a project's listing, so the next popup reads it again (Files calls it when the tree changes). */
export function forgetListing(root) {
  cache().delete(root);
}

/** The project's files, relative to its folder: git's list (tracked and untracked, not ignored), else every file not hidden. */
async function listFiles(root) {
  const script = 'git -C "$1" ls-files --cached --others --exclude-standard -z 2>/dev/null | head -c 4000000 || true; [ "$(git -C "$1" rev-parse --is-inside-work-tree 2>/dev/null)" = true ] || find "$1" -type f -not -path "*/.*" -not -path "*/node_modules/*" 2>/dev/null | head -n 20000 | sed "s|^$1/||" | tr "\\n" "\\0"';
  const r = await exec(await hub.tool("sh"), ["-c", hub.shellScript(script), "goto", root], { timeout: 20_000 });
  const all = [...new Set(String(r?.stdout ?? "").split("\0").filter(Boolean))];
  return { paths: all.slice(0, MAX_FILES), more: all.length > MAX_FILES };
}

/** A project's files from the listing kept a minute, read again when older: {paths, lower, more}. */
export async function projectFiles(root) {
  const kept = cache().get(root);
  if (kept && Date.now() - kept.at < KEEP_MS) return kept;
  const { paths, more } = await listFiles(root);
  const fresh = { at: Date.now(), paths, lower: paths.map((p) => p.toLowerCase()), more };
  cache().set(root, fresh);
  return fresh;
}

/** The repository a folder is in, else the folder. */
async function rootOf(cwd) {
  const r = await exec("git", ["rev-parse", "--show-toplevel"], { cwd }).catch(() => null);
  return r?.code === 0 ? r.stdout.trim() : cwd;
}

export default class Goto {
  init(_p, cx) {
    this.input = InputState.new({ placeholder: "Go to a file by name, :12 for a line" });
    this.input.on("change", (_e, cx) => {
      this.at = 0;
      this.rank();
      cx.notify();
    });
    this.input.on("submit", (_e, cx) => this.open("editor", cx));
    this.at = 0;
    this.found = { matches: [], total: 0 };
    this.marks = new Map();
    this.handle = cx.focus_handle();
    cx.timer.after(200, () => this.input.focus());
    this.input.focus();
    this.load(cx);
  }

  load(cx) {
    cx.spawn(async (cx) => {
      const cwd = where().cwd;
      if (!cwd) {
        this.error = "No folder: start an agent in one";
        return cx.notify();
      }
      this.root = await rootOf(cwd);
      const kept = cache().get(this.root);
      if (!kept || Date.now() - kept.at >= KEEP_MS) (this.reading = true), cx.notify();
      try {
        Object.assign(this, await projectFiles(this.root));
      } catch (e) {
        this.error = String(e?.message ?? e);
      }
      this.reading = false;
      this.rank();
      cx.notify();
      const status = await statusOf(this.root, 2000).catch(() => null);
      this.marks = new Map((status?.files ?? []).map((f) => [f.path, f.status]));
      cx.notify();
    });
  }

  rank() {
    if (!this.paths) return;
    const recent = (shared(RECENT)?.[this.root] ?? []).filter((p) => p !== this.current);
    this.found = rank(this.paths, this.input.value(), { recent, limit: 50, lower: this.lower });
  }

  dismiss() {
    closeOverlay(props().overlay);
  }

  /** Opens the selected file: in the editor, in the person's own editor, or as `@path` in the chat's box. */
  open(how, cx) {
    const m = this.found.matches[this.at];
    if (!m || !this.root) return;
    const { line, col } = parseQuery(this.input.value());
    const abs = `${this.root}/${m.path}`;
    setShared(RECENT, pushRecent(shared(RECENT), this.root, m.path));
    this.dismiss();
    if (how === "outside") openOutside(abs, line);
    else if (how === "chat") {
      if (layoutName() === "cockpit-chat") run(`cockpit.chat:insert:@${m.path} `);
      else cx.write_to_clipboard(`@${m.path}`);
    } else openCode(abs, { line: line ?? undefined, col: col ?? undefined });
    cx.notify();
  }

  key(e, cx) {
    const k = e.keystroke;
    const n = this.found.matches.length;
    if (k === "escape") this.dismiss();
    else if (k === "down" || k === "ctrl-n") this.at = Math.min(this.at + 1, n - 1);
    else if (k === "up" || k === "ctrl-p") this.at = Math.max(this.at - 1, 0);
    else if (k === "pagedown") this.at = Math.min(this.at + ROWS, n - 1);
    else if (k === "pageup") this.at = Math.max(this.at - ROWS, 0);
    else if (ownKeystroke(k) === "cmd-enter") this.open("chat", cx);
    else if (k === "shift-enter") this.open("outside", cx);
    else if (k === "enter" && e.injected) this.open("editor", cx);
    else if (k === "alt" || k === "alt-alt") this.long = !this.long;
    else return false;
    return true;
  }

  row(k, m, i) {
    const on = i === this.at;
    const slash = m.path.lastIndexOf("/");
    const name = m.path.slice(slash + 1);
    const dir = slash >= 0 ? m.path.slice(0, slash) : "";
    const mark = this.marks.get(m.path);
    const tone = { M: k.info, A: k.success, D: k.destructive, U: k.destructive }[mark] ?? k.dim;
    const hl = (text, hits, base) =>
      pieces(text, hits).map(([t, hit]) => div().when(hit, (e) => e.text_color(k.ring).font_semibold()).when(!hit, (e) => e.text_color(base)).child(t));
    return h_flex()
      .id(`goto-${i}`)
      .h(ROW_H)
      .px(10)
      .gap(8)
      .flex_none()
      .items_center()
      .relative()
      .rounded(RADIUS.md)
      .cursor_pointer()
      .when(on, (e) => e.bg(k.accent).child(div().absolute().left(0).top(6).bottom(6).w(2).rounded(1).bg(k.ring)))
      .when(!on, (e) => e.hover((s) => s.bg(alpha(k.accent, 0.6))))
      .on_click((ev, cx) => {
        this.at = i;
        this.open(ev.modifiers?.alt ? "outside" : "editor", cx);
      })
      .child(div().w(12).flex_none().text_size(TEXT.xs).font_family(settings().font_family ?? "Menlo").text_color(tone).child(mark ?? "·"))
      .child(Icon(fileIcon(name), { size: 14, color: k.mutedFg }))
      .child(h_flex().flex_none().max_w(280).overflow_hidden().whitespace_nowrap().text_size(TEXT.base).children(hl(name, m.name, k.foreground)))
      .child(h_flex().flex_1().min_w(0).overflow_hidden().whitespace_nowrap().text_size(TEXT.xs).children(hl(dir, m.dir, k.dim)))
      .when(Boolean(m.recent), (e) => e.child(Badge("recent", "secondary")));
  }

  render(_cx) {
    const k = tokens();
    const { matches, total } = this.found;
    const q = this.input.value().trim();
    const { line } = parseQuery(q);
    const status = this.error
      ? this.error
      : this.reading
        ? "Reading the files…"
        : !this.paths
          ? ""
          : !q
            ? `${this.paths.length.toLocaleString("en")} file${this.paths.length === 1 ? "" : "s"}${this.more ? ", the first 20,000" : ""}`
            : !total
              ? "No file matches"
              : total > matches.length
                ? `The best ${matches.length} of ${total.toLocaleString("en")} matches`
                : `${total} match${total === 1 ? "" : "es"}`;
    const recentCount = matches.filter((m) => m.recent).length;
    const list = v_flex()
      .id("goto-list")
      .max_h(ROWS * ROW_H + 8)
      .overflow_y_scroll()
      .gap(0)
      .children(matches.map((m, i) => this.row(k, m, i)));
    const card = v_flex()
      .id("goto-card")
      .w(640)
      .max_w_full()
      .p(14)
      .gap(10)
      .rounded(RADIUS.xl)
      .border_1()
      .border_color(k.border)
      .bg(k.popover)
      .shadow_lg()
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .child(
        h_flex()
          .gap(8)
          .items_center()
          .child(div().text_size(TEXT.lg).font_semibold().text_color(k.foreground).child("Go to file"))
          .child(div().flex_1().min_w(0).truncate().text_size(TEXT.sm).text_color(k.dim).child(this.root ? this.root.split("/").pop() : ""))
          .child(Kbd("esc")),
      )
      .child(
        h_flex()
          .h(38)
          .px(12)
          .gap(8)
          .items_center()
          .rounded(RADIUS.lg)
          .border_1()
          .border_color(k.ring)
          .bg(k.background)
          .child(Icon("search", { size: 16, color: k.mutedFg }))
          .child(Input.new(this.input).flex_1().h_full().text_size(TEXT.base).font_family(settings().font_family ?? "Menlo").text_color(k.foreground))
          .when(Boolean(this.reading), (e) => e.child(Spinner({ size: 12, color: k.mutedFg })))
          .when(Boolean(line), (e) => e.child(Badge(`line ${line}`, "info"))),
      )
      .when(!q && recentCount > 0, (e) => e.child(div().px(4).child(Overline("Recent, then by name"))))
      .child(list)
      .child(
        h_flex()
          .h(22)
          .px(4)
          .gap(10)
          .items_center()
          .text_size(TEXT.xs)
          .text_color(this.error ? k.destructive : k.mutedFg)
          .child(div().flex_1().min_w(0).truncate().child(status))
          .child(div().text_color(k.dim).child("name:12 goes to a line"))
          .child(div().text_color(k.dim).child(`⏎ open · ${ownKey("cmd-enter")} @ in ${layoutName() === "cockpit-chat" ? "chat" : "clipboard"} · ${ownKey("shift-enter")} outside`)),
      );
    return div()
      .id("goto")
      .track_focus(this.handle)
      .size_full()
      .bg(alpha("#000000", 0.25))
      .flex()
      .flex_col()
      .items_center()
      .pt(72)
      .px(16)
      .on_mouse_down("left", () => this.dismiss())
      .on_key_down((e, cx) => {
        if (!this.key(e, cx)) return;
        cx.stop_propagation();
        cx.notify();
      })
      .child(card);
  }
}
