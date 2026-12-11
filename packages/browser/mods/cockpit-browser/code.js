// Files beside the agent, to read and edit: tabs (a single click opens a temporary one, editing or a double click keeps
// it), find and replace with go to line, a strip of what changed since the last commit, syntax highlighting, saved with
// ⌘S (refused when the file changed on disk since it was opened), reloaded when the agent changes it, Markdown with a
// live preview. "Ask the agent" sends a note about the file, or some of its lines, to the agent beside it, as a review
// comment. Ported from yama-lei/herdr-editor-layout's editor pane (Apache-2.0).
// Source: https://github.com/yama-lei/herdr-editor-layout (Apache-2.0), modified for cockpit; see THIRD_PARTY_NOTICES.md.
//
//   pane.split {direction: "right", pane, mod: "cockpit", props: {app: "code", file, line?, terminal?}}
//   the reading layout's side panel: {app: "code", panel: true}, showing the file shared `cockpit.code.panel` names

import { div } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState, InputState, TextView, h_resizable, resizable_panel, Input } from "gpui-base";
import * as base from "gpui-base";
import { exec, readTextFile, writeTextFile, watchFolder, theme, settings, props, run, panes, home, shared, setShared, appHome, focused, layout, window as win } from "herdr";
import * as hub from "./hub.js";
import { take } from "./person.js";
import { tokens, alpha, TEXT, RADIUS, Icon, Button, TextField, Toaster, Toggle, Skeleton, Empty, openMenu, keysIn, ownKey, ownKeystroke } from "./ui.js";
import { layoutName, CHAT_SUBJECT } from "./screens.js";
import { lent, panelOpen } from "./commands.js";
import { keyFor, keyText } from "./keymap.js";
import { findNode, openPanel, closePanel } from "./status.js";
import { LANG } from "./codeblock.js";
import { editor as editorName, editorLabel } from "./editor.js";
import { offsetOf, lineAt, lineSpan, tabLabels, findAll, nearest, lineChanges, PAIRS, continueList, commentOf, toggleComment, moveLines, facts, editorconfig } from "./editing.js";
import { bytes } from "./diff.js";
import { MOD } from "./mod.js";

const MD = /\.(md|markdown|mdx)$/i;
// A Herdr without ScrollHandle still draws the tabs; the one shown is then not scrolled to.
const ScrollHandle = base.ScrollHandle ?? null;
const MAX_EDIT = 400_000;
const MD_NEXT = { split: "preview", preview: "edit", edit: "split" };
/** The most tabs open at once: opening one more closes the oldest saved one. */
const MAX_TABS = 12;
/** Replace all asks first past this many matches. */
const CONFIRM_ALL = 20;

const tilde = (p) => {
  const h = home();
  return p?.startsWith(`${h}/`) ? `~${p.slice(h.length)}` : p;
};
const filePath = (p) => win()?.platform === "windows" ? p.replace(/\\/g, "/") : p;
const dirOf = (p) => p.replace(/\/[^/]*$/, (_part, at) => at === 0 || (at === 2 && /^[A-Za-z]:/.test(p)) ? "/" : "");
const nameOf = (p) => p.split(/[\\/]/).pop();
const mono = () => settings().font_family ?? "Menlo";

/** Where the reading layout's side panel keeps the file it shows: {file, line, col, temporary, terminal, at, back}. */
export const CODE_PANEL = "cockpit.code.panel";
/** A file for an editor pane already open in a tab: {tab, file, line, col, temporary, at}. */
const CODE_NEXT = "cockpit.code.next";
/** The tabs each editor keeps open, by where it shows: {[key]: [{file, temporary}]}. */
const TABS = "cockpit.code.tabs";
const WRAP = "cockpit.code.wrap";
const SHOWN = "cockpit.code.panes";
/** Where Files reveals a file: {path, at}. */
export const REVEAL = "cockpit.files.reveal";

/**
 * Opens a file beside a terminal's pane (the focused one when none is given); in the reading layout, in the side panel
 * beside the chat, which its Close gives back to what it showed before. `temporary` opens it in the tab a single click
 * reuses; `line` and `col` put the cursor there.
 */
export async function openCode(file, { terminal, line, col, temporary = false } = {}) {
  file = filePath(file);
  const all = panes();
  // Beside the given agent, else beside the terminal of the tab in view (the editor itself may have the focus).
  const here = focused()?.tab ?? null;
  const beside = terminal ? all.find((p) => p.terminal === terminal) : (all.find((p) => p.focused && p.terminal) ?? all.find((p) => p.tab === here && p.terminal));
  const spec = { file, line: line ?? null, col: col ?? null, temporary: Boolean(temporary), at: Date.now() };
  if (layoutName() === "cockpit-chat") {
    const showing = findNode(layout(), "panel-body")?.active ?? null;
    const back = showing === "code" ? (shared(CODE_PANEL)?.back ?? null) : { open: panelOpen(), child: showing };
    setShared(CODE_PANEL, { ...spec, terminal: terminal ?? beside?.terminal ?? null, back });
    openPanel("code");
    return;
  }
  const tab = beside?.tab ?? here;
  // One editor per tab: an open one takes the file in a tab of its own.
  const open = tab ? (shared(SHOWN) ?? {})[tab] : null;
  if (open && all.some((p) => p.pane === open)) return setShared(CODE_NEXT, { ...spec, tab });
  const args = { direction: "right", ...(beside ? { pane: beside.pane } : {}), mod: MOD, props: { app: "code", file, line, col, terminal: terminal ?? beside?.terminal, tab } };
  // Through herdr-app, which answers with the new pane: run() gives nothing back.
  const windows = win()?.platform === "windows";
  const split = ["do", "pane.split", JSON.stringify(args)];
  const r = await (windows ? hub.cockpit(["app", ...split]) : exec("env", [`HERDR_APP_HOME=${appHome()}`, `${home()}/.local/bin/herdr-app`, ...split])).catch(() => null);
  const made = r?.code === 0 ? JSON.parse(r.stdout || "{}").pane : null;
  if (!made) run("pane.split", args);
  else if (tab) setShared(SHOWN, { ...(shared(SHOWN) ?? {}), [tab]: made });
}

/** Opens a file in the person's own editor, at a line when it takes one. */
export async function openOutside(file, line = null) {
  const name = await editorName();
  const at = ["code", "cursor", "windsurf"].includes(name) ? ["-g", `${file}${line ? `:${line}` : ""}`] : [file];
  const r = await hub.execCommand(name, at).catch(() => null);
  if (r?.code !== 0) await exec("open", [file]).catch(() => null);
}

/**
 * Where a note for the agent goes, as {handle, name}: the chat's subject in Cockpit Chat, a driven session included,
 * else the agent of `terminal`.
 */
export async function askTarget(terminal = null) {
  const handle = (layoutName() === "cockpit-chat" ? shared(CHAT_SUBJECT) : null) ?? terminal ?? "";
  const bare = String(handle).replace(/^app:/, "");
  const rows = lent()?.agents ?? (await hub.view("agents", { frontend: "app" }).catch(() => null))?.agents ?? [];
  const row = rows.find((r) => r.terminal === handle || r.address === bare || r.terminal === `app:${bare}`);
  return { handle, name: row?.title || row?.tab?.name || null };
}

export default class Code {
  init(p) {
    const given = p ?? props() ?? {};
    this.terminal = given.terminal ?? null;
    this.tab = given.tab ?? null;
    // The side panel's copy follows whichever file was opened last, and keeps the others open as tabs.
    this.panel = given.panel === true;
    this.key = this.panel ? "panel" : `pane:${this.tab ?? "none"}`;
    this.shownAt = this.panel ? null : `${shared(CODE_NEXT)?.at}|${shared(CODE_NEXT)?.file}`;
    this.docs = new Map();
    this.tabs = (shared(TABS)?.[this.key] ?? []).filter((t) => t?.file).map((t) => ({ file: filePath(t.file), temporary: Boolean(t.temporary) }));
    this.active = this.tabs.length ? this.tabs[this.tabs.length - 1].file : null;
    if (!this.panel && given.file) this.add({ file: given.file, line: given.line ?? null, col: given.col ?? null, temporary: false });
    this.toasts = new Toaster();
    this.ask = InputState.new({ placeholder: "What should change? Start with 12-18: to point at lines" });
    this.find = InputState.new({ placeholder: "Find, or :12 for a line" });
    this.replaceWith = InputState.new({ placeholder: "Replace with" });
    this.find.on("change", (_e, cx) => (this.search(), cx.notify()));
    this.find.on("submit", (_e, cx) => (this.findStep(1, cx), cx.notify()));
    this.replaceWith.on("submit", (_e, cx) => (this.replaceOne(cx), cx.notify()));
    this.flags = { caseSensitive: false, regex: false, word: false };
    this.matches = [];
    this.at = -1;
    this.wrap = shared(WRAP) !== false;
    this.tabScroll = ScrollHandle ? ScrollHandle.new() : null;
  }

  close() {
    for (const d of this.docs.values()) d.code?.release();
    this.docs.clear();
    this.watching = null;
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Tabs

  /** The open document of a file, made on first use. */
  doc(file) {
    let d = this.docs.get(file);
    if (!d) this.docs.set(file, (d = { file, code: null, loaded: false, error: null, dirty: false, notice: null, marks: [], head: null }));
    return d;
  }

  /** Opens a file in a tab: the temporary tab takes a temporary open; a file already open is shown and kept. */
  add({ file, line = null, col = null, temporary = false }) {
    file = filePath(file);
    const at = this.tabs.findIndex((t) => t.file === file);
    if (at >= 0) {
      if (!temporary) this.tabs[at].temporary = false;
    } else {
      const temp = temporary ? this.tabs.findIndex((t) => t.temporary && !this.docs.get(t.file)?.dirty) : -1;
      if (temp >= 0) {
        this.drop(this.tabs[temp].file);
        this.tabs.splice(temp, 1, { file, temporary: true });
      } else this.tabs.push({ file, temporary });
      while (this.tabs.length > MAX_TABS) {
        const old = this.tabs.findIndex((t) => t.file !== file && !this.docs.get(t.file)?.dirty);
        if (old < 0) break;
        this.drop(this.tabs[old].file);
        this.tabs.splice(old, 1);
      }
    }
    this.active = file;
    if (line) this.doc(file).goto = { line, col: col ?? 1 };
    this.keep();
  }

  drop(file) {
    this.docs.get(file)?.code?.release();
    this.docs.delete(file);
  }

  keep() {
    setShared(TABS, { ...(shared(TABS) ?? {}), [this.key]: this.tabs.map((t) => ({ file: t.file, temporary: t.temporary })) });
  }

  show(file, cx) {
    this.active = file;
    this.matches = [];
    this.at = -1;
    if (this.finding) this.search();
    cx.notify();
  }

  /** Closes a tab; one with unsaved edits asks first, unless `force`. */
  closeTab(file, cx, force = false) {
    const d = this.docs.get(file);
    if (d?.dirty && !force) {
      this.active = file;
      d.notice = { kind: "closing" };
      return cx.notify();
    }
    const at = this.tabs.findIndex((t) => t.file === file);
    if (at < 0) return;
    this.tabs.splice(at, 1);
    this.drop(file);
    if (this.active === file) this.active = this.tabs[Math.min(at, this.tabs.length - 1)]?.file ?? null;
    this.keep();
    if (!this.tabs.length) return this.closePane();
    cx.notify();
  }

  /** Closes every other tab with nothing unsaved. */
  closeOthers(file, cx) {
    for (const t of [...this.tabs]) if (t.file !== file && !this.docs.get(t.file)?.dirty) this.closeTab(t.file, cx);
    cx.notify();
  }

  /** Closes every saved tab. */
  closeSaved(cx) {
    for (const t of [...this.tabs]) if (!this.docs.get(t.file)?.dirty && this.tabs.length > 1) this.closeTab(t.file, cx);
    cx.notify();
  }

  cycle(by, cx) {
    if (this.tabs.length < 2) return;
    const at = this.tabs.findIndex((t) => t.file === this.active);
    this.show(this.tabs[(at + by + this.tabs.length) % this.tabs.length].file, cx);
  }

  pin(file, cx) {
    const t = this.tabs.find((x) => x.file === file);
    if (t) t.temporary = !t.temporary;
    this.keep();
    cx.notify();
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Reading, watching, saving

  load(d, cx) {
    d.loaded = true;
    cx.spawn(async (cx) => {
      const text = await readTextFile(d.file).catch(() => null);
      if (text === null) d.error = "gone";
      else if (text.includes("\0")) d.error = "binary";
      else this.fill(d, text, cx);
      this.watch(cx);
      this.readHead(d, cx);
      this.readIndent(d, cx);
      cx.notify();
    });
  }

  fill(d, text, cx) {
    const t = theme();
    const name = nameOf(d.file);
    const ext = name.includes(".") ? name.split(".").pop().toLowerCase() : "";
    d.code?.release();
    d.readonly = text.length > MAX_EDIT;
    d.original = text;
    d.dirty = false;
    d.error = null;
    d.notice = null;
    d.ext = ext;
    d.facts = facts(text);
    d.mdMode = d.mdMode ?? (this.panel ? "preview" : "split");
    d.code = EditorState.new({
      language: LANG[ext] ?? (ext || "txt"),
      readonly: d.readonly,
      value: d.readonly ? `${text.slice(0, MAX_EDIT)}\n… (file truncated, read-only)` : text,
      font_family: settings().font_family,
      font_size: 13,
      soft_wrap: this.wrap,
      syntax: { keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6, boolean: t.ansi6 },
    });
    d.code.on("change", (_e, cx) => {
      const was = d.dirty;
      d.dirty = d.code.value() !== d.original;
      // Editing a temporary tab keeps it.
      if (d.dirty && !was) {
        const tab = this.tabs.find((x) => x.file === d.file);
        if (tab?.temporary) (tab.temporary = false), this.keep();
      }
      d.facts = facts(d.code.value());
      if (this.finding && this.active === d.file) this.search(false);
      this.later(d, cx);
      cx.notify();
    });
    if (d.goto) this.jump(d, d.goto.line, d.goto.col);
    this.later(d, cx);
  }

  /** The cursor on a line, at its column when given, else at its start. */
  jump(d, line, col = null) {
    const text = d.code?.value();
    if (text === undefined || !d.code.set_selected_range) return;
    d.goto = null;
    const at = offsetOf(text, line, col && col > 1 ? col : 1);
    d.code.set_selected_range({ start: at, end: at });
    d.code.focus();
  }

  /** The file at HEAD, for the change strip: none outside git, "" for a file git does not have. */
  readHead(d, cx) {
    cx.spawn(async (cx) => {
      // `HEAD:./name` names the file from its own folder, whatever links lead to the repository.
      const r = await exec("git", ["-C", dirOf(d.file), "show", `HEAD:./${nameOf(d.file)}`]).catch(() => null);
      if (!r) return;
      d.head = r.code === 0 ? r.stdout : /not a git repository/i.test(r.stderr ?? "") ? null : "";
      this.mark(d);
      cx.notify();
    });
  }

  /** The indent `.editorconfig` asks for, from the folders up to the one marked root, four above the file at most. */
  readIndent(d, cx) {
    if (!d.code?.set_tab_size) return;
    cx.spawn(async () => {
      let dir = dirOf(d.file);
      for (let i = 0; i < 5 && dir; i++, dir = dirOf(dir)) {
        const prefix = dir.endsWith("/") ? dir : `${dir}/`;
        const text = await readTextFile(`${prefix}.editorconfig`).catch(() => null);
        const found = text ? editorconfig(text, d.file.slice(prefix.length)) : null;
        if (found) return d.code?.set_tab_size?.(Math.max(1, Math.min(16, found.size ?? 2)), Boolean(found.tabs));
        if (text && /^\s*root\s*=\s*true/m.test(text)) return;
        if (dirOf(dir) === dir) return;
      }
    });
  }

  /** The change strip again, a moment after the last keystroke. */
  later(d, cx) {
    const seq = (d.seq ?? 0) + 1;
    d.seq = seq;
    cx.timer.after(300, (cx) => {
      if (d.seq !== seq) return;
      this.mark(d);
      cx.notify();
    });
  }

  mark(d) {
    if (d.head === null || d.head === undefined || !d.code) return;
    d.marks = d.head === "" ? [] : (lineChanges(d.head, d.code.value()) ?? []);
  }

  /** Reloads a file when it changes on disk and has no unsaved edits: the agent's edits show as it makes them. */
  watch(cx) {
    const dirs = [...new Set(this.tabs.map((t) => dirOf(t.file)))].sort().join("|");
    if (this.watching === dirs) return;
    this.watching = dirs;
    for (const dir of dirs.split("|").filter(Boolean)) {
      cx.spawn(async (cx) => {
        try {
          while (this.watching === dirs) {
            const changed = await watchFolder(dir);
            // macOS reports /tmp paths as /private/tmp: compare without it.
            const bare = (p) => {
              const path = filePath(p).replace(/^\/private(?=\/)/, "");
              return win()?.platform === "windows" ? path.toLowerCase() : path;
            };
            if (this.watching !== dirs) return;
            for (const d of this.docs.values()) {
              if (dirOf(d.file) !== dir || this.saving === d.file || !changed.some((p) => bare(p) === bare(d.file) || bare(p) === bare(dir))) continue;
              const text = await readTextFile(d.file).catch(() => null);
              if (text === null) {
                d.notice = { kind: "gone" };
                continue;
              }
              if (!d.code || text === d.original) continue;
              if (d.dirty) d.notice = { kind: "changed", text };
              else {
                const sel = d.code.selected_range?.();
                d.original = text;
                d.code.set_value(text);
                d.dirty = false;
                if (sel && d.code.set_selected_range) d.code.set_selected_range({ start: Math.min(sel.start, text.length), end: Math.min(sel.end, text.length) });
                this.readHead(d, cx);
              }
            }
            cx.notify();
          }
        } catch {
          if (this.watching === dirs) this.watching = null;
        }
      });
    }
  }

  save(cx, d = this.current()) {
    if (!d?.code || d.readonly || !d.dirty || this.saving) return;
    const text = d.code.value();
    this.saving = d.file;
    cx.spawn(async (cx) => {
      try {
        await writeTextFile(d.file, text, d.original);
        d.original = text;
        d.dirty = false;
        if (d.notice?.kind === "closing") {
          d.notice = null;
          this.closeTab(d.file, cx, true);
        }
      } catch (e) {
        const now = await readTextFile(d.file).catch(() => null);
        if (now !== null && now !== d.original) d.notice = { kind: "changed", text: now };
        else this.toasts.push(cx, "Not saved", { kind: "error", description: String(e?.message ?? e) });
      } finally {
        this.saving = null;
        cx.notify();
      }
    });
    cx.notify();
  }

  current() {
    return this.active ? this.doc(this.active) : null;
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Find, replace, go to line

  openFind(cx, replacing = false) {
    this.finding = true;
    if (replacing) this.replacing = true;
    const d = this.current();
    const sel = d?.code?.selected_range?.();
    const picked = sel && sel.end > sel.start ? d.code.value().slice(sel.start, sel.end) : "";
    if (picked && !picked.includes("\n")) this.find.set_value(picked);
    this.find.focus();
    this.search();
    cx.notify();
  }

  closeFind(cx) {
    this.finding = false;
    this.replacing = false;
    this.matches = [];
    this.current()?.code?.focus();
    cx.notify();
  }

  /** The matches of the query in the shown file; a query `:42` is a line to go to instead. */
  search(select = true) {
    const d = this.current();
    const q = this.find.value();
    this.bad = false;
    this.lineTo = /^:(\d+)(?::(\d+))?$/.exec(q.trim());
    if (!d?.code || !q || this.lineTo) {
      this.matches = [];
      this.at = -1;
      return;
    }
    try {
      this.matches = findAll(d.code.value(), q, this.flags);
    } catch {
      this.bad = true;
      this.matches = [];
    }
    const from = d.code.selected_range?.()?.start ?? 0;
    this.at = nearest(this.matches, from);
    if (select) this.select(d);
  }

  select(d) {
    const m = this.matches[this.at];
    if (m && d.code.set_selected_range) d.code.set_selected_range({ start: m.start, end: m.end });
  }

  findStep(by, cx) {
    const d = this.current();
    if (!d?.code) return;
    if (this.lineTo) {
      this.jump(d, Number(this.lineTo[1]), this.lineTo[2] ? Number(this.lineTo[2]) : null);
      return this.closeFind(cx);
    }
    if (!this.matches.length) return;
    const sel = d.code.selected_range?.() ?? { start: 0, end: 0 };
    this.at = by > 0 ? nearest(this.matches, sel.end) : nearest(this.matches, sel.start, true);
    this.select(d);
  }

  replaceOne(cx) {
    const d = this.current();
    const m = this.matches[this.at];
    if (!d?.code || !m || d.readonly) return;
    const sel = d.code.selected_range?.();
    if (!sel || sel.start !== m.start || sel.end !== m.end) return this.select(d);
    d.code.replace(this.replacement(d.code.value().slice(m.start, m.end)));
    this.search(false);
    this.at = nearest(this.matches, m.start + 1);
    this.select(d);
    cx.notify();
  }

  replacement(found) {
    const typed = this.replaceWith.value();
    if (!this.flags.regex) return typed;
    try {
      return found.replace(new RegExp(this.find.value(), this.flags.caseSensitive ? "" : "i"), typed);
    } catch {
      return typed;
    }
  }

  replaceAll(cx, confirmed = false) {
    const d = this.current();
    if (!d?.code || d.readonly || !this.matches.length) return;
    if (this.matches.length > CONFIRM_ALL && !confirmed) {
      d.notice = { kind: "replace-all", count: this.matches.length };
      return cx.notify();
    }
    const text = d.code.value();
    let out = "";
    let last = 0;
    for (const m of this.matches) {
      out += text.slice(last, m.start) + this.replacement(text.slice(m.start, m.end));
      last = m.end;
    }
    const n = this.matches.length;
    d.code.set_value(out + text.slice(last));
    d.notice = null;
    this.search(false);
    this.toasts.push(cx, `Replaced ${n} match${n === 1 ? "" : "es"}`, { kind: "success" });
    cx.notify();
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Typing

  /** The lines the selection covers, 1-based, and where they start and stop. */
  selectedLines(d) {
    const text = d.code.value();
    const sel = d.code.selected_range();
    const from = lineAt(text, sel.start).line;
    const end = sel.end > sel.start && text[sel.end - 1] === "\n" ? sel.end - 1 : sel.end;
    const to = lineAt(text, end).line;
    return { text, sel, from, to, start: lineSpan(text, from).start, stop: lineSpan(text, to).end };
  }

  /** A key the editor's own typing gets help with: true when it was handled here. */
  typing(e, d) {
    const k = ownKeystroke(e.keystroke);
    if (!d?.code || d.readonly || !d.code.selected_range || !d.code.set_selected_range) return false;
    const sel = d.code.selected_range();
    const ch = e.key;
    if (PAIRS[ch] && sel.end > sel.start && (k === ch || k === `shift-${ch}`)) {
      const text = d.code.value().slice(sel.start, sel.end);
      d.code.replace(`${ch}${text}${PAIRS[ch]}`);
      d.code.set_selected_range({ start: sel.start + 1, end: sel.end + 1 });
      return true;
    }
    if (k === "enter" && MD.test(d.file) && sel.start === sel.end) {
      const text = d.code.value();
      const span = lineSpan(text, lineAt(text, sel.start).line);
      if (sel.start !== span.end) return false;
      const next = continueList(text.slice(span.start, span.end));
      if (!next) return false;
      if (next.end) {
        d.code.set_selected_range({ start: span.start, end: span.end });
        d.code.replace("");
      } else d.code.replace(`\n${next.next}`);
      return true;
    }
    if (k === "cmd-/") {
      const mark = commentOf(d.ext ?? "");
      if (!mark) return false;
      const { text, start, stop } = this.selectedLines(d);
      const out = toggleComment(text.slice(start, stop).split("\n"), mark).join("\n");
      d.code.set_selected_range({ start, end: stop });
      d.code.replace(out);
      d.code.set_selected_range({ start, end: start + out.length });
      return true;
    }
    if (k === "alt-up" || k === "alt-down") {
      const { text, from, to } = this.selectedLines(d);
      const moved = moveLines(text, from, to, k === "alt-up" ? -1 : 1);
      if (!moved) return true;
      const lo = Math.min(from, moved.from);
      const hi = Math.max(to, moved.to);
      d.code.set_selected_range({ start: lineSpan(text, lo).start, end: lineSpan(text, hi).end });
      d.code.replace(moved.text.slice(lineSpan(moved.text, lo).start, lineSpan(moved.text, hi).end));
      d.code.set_selected_range({ start: lineSpan(moved.text, moved.from).start, end: lineSpan(moved.text, moved.to).end });
      return true;
    }
    if (k === "cmd-shift-d") {
      const { text, start, stop } = this.selectedLines(d);
      d.code.set_selected_range({ start: stop, end: stop });
      d.code.replace(`\n${text.slice(start, stop)}`);
      return true;
    }
    return false;
  }

  /** The change after the cursor's line, the first one past the last. */
  nextChange(d) {
    if (!d?.marks?.length || !d.code) return;
    const line = lineAt(d.code.value(), d.code.selected_range?.()?.end ?? 0).line;
    const m = d.marks.find((x) => x.line > line) ?? d.marks[0];
    this.jump(d, m.line);
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Asking the agent

  /** "12-18: text" points at lines; the note reaches the agent as a one-comment review of this file. */
  sendAsk(cx) {
    const d = this.current();
    const raw = this.ask.value().trim();
    if (!raw || !d) return;
    const m = /^(\d+)(?:\s*-\s*(\d+))?\s*:\s*([\s\S]+)$/.exec(raw);
    const here = d.code?.selected_range ? lineAt(d.code.value(), d.code.selected_range().start).line : 1;
    const [from, to, text] = m ? [Number(m[1]), Number(m[2] ?? m[1]), m[3]] : [here, null, raw];
    const lines = (d.code?.value() ?? "").split("\n");
    const code = m ? lines.slice(from - 1, to).join("\n") : "";
    cx.spawn(async (cx) => {
      const root = await exec("git", ["-C", dirOf(d.file), "rev-parse", "--show-toplevel"]).catch(() => null);
      const top = root?.code === 0 ? root.stdout.trim() : "";
      const path = top && d.file.startsWith(`${top}/`) ? d.file.slice(top.length + 1) : d.file;
      const target = await this.askTarget();
      const review = { scope: "file", repo: top, comments: [{ path, line: from, code, text }], ...(target.name ? { to: target.name } : {}) };
      const r = await hub.act("review", "send", [target.handle, review]).catch((e) => ({ error: String(e?.message ?? e) }));
      if (r?.error) this.toasts.push(cx, `Not sent${target.name ? ` to ${target.name}` : ""}`, { kind: "error", description: String(r.error).replace(/^[a-z_]+: /, "") });
      else {
        this.toasts.push(cx, `Sent to ${target.name ?? "the agent"}`, { kind: "success" });
        this.ask.set_value("");
        this.asking = false;
      }
      cx.notify();
    });
  }

  askTarget() {
    return askTarget(this.terminal);
  }

  /** "Ask the agent", the selected lines already named. */
  askAbout(cx) {
    const d = this.current();
    this.asking = true;
    if (d?.code?.selected_range) {
      const { from, to, sel } = this.selectedLines(d);
      if (sel.end > sel.start) this.ask.set_value(from === to ? `${from}: ` : `${from}-${to}: `);
    }
    this.ask.focus();
    cx.notify();
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Keys and commands

  key(e, cx) {
    const k = ownKeystroke(e.keystroke);
    const d = this.current();
    if (k === "cmd-s" || k === "ctrl-s") return this.save(cx), true;
    if (k === "cmd-f") return this.openFind(cx), true;
    if (k === "cmd-alt-f") return this.openFind(cx, true), true;
    if (k === "cmd-g" || k === "f3") return this.findStep(1, cx), true;
    if (k === "cmd-shift-g" || k === "shift-f3") return this.findStep(-1, cx), true;
    if (k === "cmd-w") return this.active && this.closeTab(this.active, cx), true;
    if (k === "cmd-shift-]" || k === "cmd-}" || k === "ctrl-tab") return this.cycle(1, cx), true;
    if (k === "cmd-shift-[" || k === "cmd-{" || k === "ctrl-shift-tab") return this.cycle(-1, cx), true;
    if (k === "cmd-shift-a") return this.askAbout(cx), true;
    if (k === "cmd-shift-v" && d) return (d.mdMode = MD_NEXT[d.mdMode ?? "split"]), cx.notify(), true;
    if (this.asking && k === "enter") return this.sendAsk(cx), true;
    if (this.asking && k === "escape") return (this.asking = false), cx.notify(), true;
    if (this.finding && k === "escape") return this.closeFind(cx), true;
    if (this.finding && k === "shift-enter") return this.findStep(-1, cx), true;
    if (d?.notice && k === "escape") return (d.notice = null), cx.notify(), true;
    if (!this.finding && !this.asking && this.typing(e, d)) return true;
    return false;
  }

  /**
   * `code:save` from a menu or the palette, by its key: a window command saves nothing. A tab's menu acts on its file
   * by its key too; finding and revealing only move the view.
   */
  command(c, cx, key = null) {
    const arg = (prefix) => (c.startsWith(prefix) ? c.slice(prefix.length) : null);
    let f;
    if (c === "code:find") this.openFind(cx);
    else if (c === "code:replace") this.openFind(cx, true);
    else if ((f = arg("code:reveal:"))) {
      setShared(REVEAL, { path: f, at: Date.now() });
      openPanel("files");
    } else if (!c.startsWith("code:") || !take(c, key)) return;
    else if (c === "code:save") this.save(cx);
    else if ((f = arg("code:close:"))) this.closeTab(f, cx);
    else if ((f = arg("code:others:"))) this.closeOthers(f, cx);
    else if (c === "code:saved") this.closeSaved(cx);
    else if ((f = arg("code:pin:"))) this.pin(f, cx);
    else if ((f = arg("code:copy:"))) cx.write_to_clipboard(f);
    else if ((f = arg("code:outside:"))) this.outside(f);
    cx.notify();
  }

  outside(file) {
    openOutside(file);
  }

  closePane() {
    if (this.panel) {
      // The panel goes back to what it showed before the file, or closes when it was closed then.
      const back = shared(CODE_PANEL)?.back;
      if (back?.open && back.child && back.child !== "code") openPanel(back.child);
      else closePanel();
      return;
    }
    const me = this.tab ? (shared(SHOWN) ?? {})[this.tab] : null;
    if (me) run("pane.close", { pane: me });
  }

  /** The file opened last: the side panel's copy takes it up from shared state, an editor pane from its tab's. */
  follow() {
    const spec = this.panel ? shared(CODE_PANEL) : shared(CODE_NEXT);
    const seen = `${spec?.at}|${spec?.file}`;
    if (!spec?.file || seen === this.shownAt || (!this.panel && spec.tab !== this.tab)) return;
    this.shownAt = seen;
    if (spec.terminal) this.terminal = spec.terminal;
    this.add({ file: spec.file, line: spec.line, col: spec.col, temporary: spec.temporary });
    const d = this.doc(spec.file);
    if (d.code && spec.line) this.jump(d, spec.line, spec.col);
    this.asking = false;
  }

  tabMenu(file) {
    const t = this.tabs.find((x) => x.file === file);
    openMenu([
      { label: "Close", icon: "x", command: `code:close:${file}` },
      { label: "Close others", icon: "x", command: `code:others:${file}` },
      { label: "Close saved", icon: "check", command: "code:saved" },
      { label: t?.temporary ? "Keep open" : "Make temporary", icon: t?.temporary ? "pin" : "pin-off", command: `code:pin:${file}` },
      "separator",
      { label: "Copy path", icon: "copy", command: `code:copy:${file}` },
      { label: "Reveal in Files", icon: "folder", command: `code:reveal:${file}` },
      { label: `Open in ${this.label ?? "your editor"}`, icon: "external", command: `code:outside:${file}` },
    ], { width: 220 });
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Drawing

  tabStrip(k, narrow) {
    const labels = tabLabels(this.tabs.map((t) => t.file));
    // The tab shown stays in view as tabs are added.
    if (this.scrolledTo !== this.active) {
      this.scrolledTo = this.active;
      const i = this.tabs.findIndex((t) => t.file === this.active);
      if (i >= 0) this.tabScroll?.scroll_to_item(i);
    }
    const tabs = this.tabs.map((t, i) => {
      const d = this.docs.get(t.file);
      const on = t.file === this.active;
      const id = `code-tab-${i}`;
      return h_flex()
        .id(id)
        .h(26)
        .max_w(200)
        .pl(10)
        .pr(4)
        .gap(6)
        .flex_none()
        .items_center()
        .relative()
        .rounded(RADIUS.md)
        .cursor_pointer()
        .text_size(TEXT.sm)
        .text_color(on ? k.foreground : k.mutedFg)
        .when(on, (e) => e.bg(k.background).child(div().absolute().top(0).left(6).right(6).h(2).rounded(1).bg(k.ring)))
        .when(!on, (e) => e.hover((s) => s.bg(k.accent)))
        .tooltip(tilde(t.file))
        .on_click((e, cx) => {
          if (e.click_count > 1) (t.temporary = false), this.keep();
          this.show(t.file, cx);
        })
        .on_mouse_down("middle", (_e, cx) => this.closeTab(t.file, cx))
        .on_mouse_down("right", (_e, cx) => {
          cx.stop_propagation();
          this.tabMenu(t.file);
        })
        .child(div().min_w(0).truncate().when(t.temporary, (e) => e.italic()).child(labels[i].name))
        .when(Boolean(labels[i].folder), (e) => e.child(div().flex_none().max_w(90).truncate().text_size(TEXT.xs).text_color(k.dim).child(labels[i].folder)))
        .child(
          h_flex()
            .id(`${id}-x`)
            .size(18)
            .flex_none()
            .items_center()
            .justify_center()
            .rounded(RADIUS.sm)
            .hover((s) => s.bg(k.muted))
            .tooltip(d?.dirty ? "Unsaved: close" : `Close  ${ownKey("cmd-w")}`)
            .on_click((_e, cx) => {
              cx.stop_propagation();
              this.closeTab(t.file, cx);
            })
            .child(d?.dirty ? div().size(8).rounded_full().bg(k.warning) : Icon("x", { size: 12, color: on ? k.mutedFg : alpha(k.mutedFg, 0.6) })),
        );
    });
    const d = this.current();
    const marks = d?.marks ?? [];
    const lines = marks.reduce((n, m) => n + m.count, 0);
    const md = Boolean(d?.code && MD.test(d.file));
    return h_flex()
      .h(34)
      .flex_none()
      .pl(4)
      .pr(6)
      .gap(4)
      .items_center()
      .bg(k.chrome)
      .border_b_1()
      .border_color(k.border)
      .child(h_flex().id("code-tabs").flex_1().min_w(0).h_full().gap(2).items_center().overflow_x_scroll().when(Boolean(this.tabScroll), (e) => e.track_scroll(this.tabScroll)).children(tabs))
      .when(marks.length > 0, (e) =>
        e.child(
          h_flex()
            .id("code-changes")
            .h(20)
            .px(6)
            .gap(4)
            .flex_none()
            .items_center()
            .rounded(RADIUS.md)
            .bg(k.muted)
            .cursor_pointer()
            .text_size(TEXT.xs)
            .font_family(mono())
            .tooltip(`${lines} line${lines === 1 ? "" : "s"} changed since the last commit, in ${marks.length} place${marks.length === 1 ? "" : "s"}: go to the next`)
            .on_click((_e, cx) => (this.nextChange(d), cx.notify()))
            .text_color(k.info)
            .child(`±${lines}`),
        ),
      )
      .when(!narrow, (e) => e.child(h_flex().gap(4).items_center().text_size(TEXT.xs).text_color(k.mutedFg).child("Wrap").child(Toggle("code-wrap", this.wrap, (cx) => this.toggleWrap(cx), { tooltip: "Wrap long lines" }))))
      .child(Button("code-find", { icon: "search", variant: this.finding ? "secondary" : "ghost", size: "icon-sm", tooltip: `Find  ${ownKey("cmd-f")}`, onClick: (_e, cx) => (this.finding ? this.closeFind(cx) : this.openFind(cx)) }))
      .when(md, (e) => e.child(Button("code-md", { icon: d.mdMode === "preview" ? "pencil" : "eye", variant: "ghost", size: "icon-sm", tooltip: `${{ split: "Side by side", preview: "Preview", edit: "Source" }[d.mdMode]}  ${ownKey("cmd-shift-v")}`, onClick: (_e, cx) => ((d.mdMode = MD_NEXT[d.mdMode]), cx.notify()) })))
      .child(Button("code-ask", { icon: "message-square", variant: this.asking ? "secondary" : "ghost", size: "icon-sm", tooltip: `Ask the agent about this file, or the lines selected  ${ownKey("cmd-shift-a")}`, onClick: (_e, cx) => (this.asking ? ((this.asking = false), cx.notify()) : this.askAbout(cx)) }))
      .child(Button("code-save", { label: this.saving ? "Saving…" : "Save", size: "sm", variant: d?.dirty ? "default" : "ghost", disabled: !d?.dirty || d?.readonly, tooltip: `Save  ${ownKey("cmd-s")}`, onClick: (_e, cx) => this.save(cx) }))
      .child(Button("code-close", { icon: "x", variant: "ghost", size: "icon-sm", tooltip: "Close the editor", onClick: () => this.closePane() }));
  }

  toggleWrap(cx) {
    this.wrap = !this.wrap;
    setShared(WRAP, this.wrap);
    for (const d of this.docs.values()) d.code?.set_soft_wrap?.(this.wrap);
    cx.notify();
  }

  findBar(k) {
    const n = this.matches.length;
    const typed = Boolean(this.find.value());
    const missed = this.bad || (typed && !n && !this.lineTo);
    const words = this.lineTo ? `line ${this.lineTo[1]}` : this.bad ? "Not a pattern" : !typed ? "" : n ? `${this.at + 1} of ${n}` : "No match";
    const flag = (id, label, key, tip) =>
      h_flex()
        .id(id)
        .h(20)
        .px(4)
        .flex_none()
        .items_center()
        .rounded(RADIUS.sm)
        .cursor_pointer()
        .text_size(TEXT.xs)
        .font_family(mono())
        .text_color(this.flags[key] ? k.foreground : k.mutedFg)
        .border_1()
        .border_color(this.flags[key] ? k.ring : alpha(k.border, 0))
        .when(this.flags[key], (e) => e.bg(k.selected))
        .hover((s) => s.bg(k.accent))
        .tooltip(tip)
        .on_click((_e, cx) => {
          this.flags[key] = !this.flags[key];
          this.search();
          cx.notify();
        })
        .child(label);
    const field = (state, bad, trailing = []) =>
      h_flex()
        .h(26)
        .pl(8)
        .pr(2)
        .gap(2)
        .flex_1()
        .min_w(0)
        .items_center()
        .rounded(RADIUS.md)
        .border_1()
        .border_color(bad ? k.destructive : k.input)
        .bg(k.background)
        .child(Input.new(state).flex_1().min_w(0).h_full().text_size(TEXT.sm).text_color(k.foreground))
        .children(trailing);
    const d = this.current();
    const lineHint = this.lineTo && d?.code ? (d.code.value().split("\n")[Number(this.lineTo[1]) - 1]?.trim() ?? "") : "";
    return v_flex()
      .flex_none()
      .px(6)
      .py(4)
      .gap(4)
      .bg(k.canvas)
      .border_b_1()
      .border_color(k.border)
      .child(
        h_flex()
          .gap(4)
          .items_center()
          .child(Button("code-find-more", { icon: this.replacing ? "chevron-down" : "chevron-right", variant: "ghost", size: "icon-sm", tooltip: `Replace  ${ownKey("cmd-alt-f")}`, onClick: (_e, cx) => ((this.replacing = !this.replacing), cx.notify()) }))
          .child(
            field(this.find, missed, [
              div().flex_none().max_w(90).truncate().px(4).text_size(TEXT.xs).font_family(mono()).text_color(missed ? k.destructive : k.mutedFg).child(words),
              flag("code-find-case", "Aa", "caseSensitive", "Match case"),
              flag("code-find-word", "ab", "word", "Whole words"),
              flag("code-find-re", ".*", "regex", "A pattern"),
            ]),
          )
          .child(Button("code-find-up", { icon: "arrow-up", variant: "ghost", size: "icon-sm", tooltip: keysIn("Previous  ⇧⏎"), onClick: (_e, cx) => (this.findStep(-1, cx), cx.notify()) }))
          .child(Button("code-find-down", { icon: "arrow-down", variant: "ghost", size: "icon-sm", tooltip: "Next  ⏎", onClick: (_e, cx) => (this.findStep(1, cx), cx.notify()) }))
          .child(Button("code-find-close", { icon: "x", variant: "ghost", size: "icon-sm", tooltip: "Close  esc", onClick: (_e, cx) => this.closeFind(cx) })),
      )
      .when(Boolean(this.lineTo), (e) => e.child(div().pl(36).truncate().text_size(TEXT.xs).font_family(mono()).text_color(k.dim).child(lineHint ? `⏎ goes to line ${this.lineTo[1]}: ${lineHint}` : `⏎ goes to line ${this.lineTo[1]}`)))
      .when(this.replacing && !this.lineTo, (e) =>
        e.child(
          h_flex()
            .gap(4)
            .pl(32)
            .pr(64)
            .items_center()
            .child(field(this.replaceWith, false))
            .child(Button("code-replace", { label: "Replace", variant: "outline", size: "sm", disabled: !n || d?.readonly, onClick: (_e, cx) => this.replaceOne(cx) }))
            .child(Button("code-replace-all", { label: "Replace all", variant: "outline", size: "sm", disabled: !n || d?.readonly, onClick: (_e, cx) => this.replaceAll(cx) })),
        ),
      );
  }

  noticeBar(k, d) {
    const n = d.notice;
    const bar = (tone, words, buttons) =>
      h_flex()
        .min_h(32)
        .flex_none()
        .px(10)
        .py(2)
        .gap(8)
        .items_center()
        .bg(alpha(k[tone], 0.15))
        .border_b_1()
        .border_color(k.border)
        .text_size(TEXT.sm)
        .child(Icon("triangle-alert", { size: 14, color: k[tone] }))
        .child(div().flex_1().min_w(0).truncate().child(words))
        .children(buttons);
    const b = (id, label, onClick, variant = "outline") => Button(`code-notice-${id}`, { label, size: "sm", variant, onClick });
    if (n.kind === "changed")
      return bar("warning", "This file changed on disk.", [
        b("keep", "Keep mine", (_e, cx) => ((d.original = n.text), (d.dirty = d.code.value() !== n.text), (d.notice = null), cx.notify()), "ghost"),
        b("load", "Load the file", (_e, cx) => (this.fill(d, n.text, cx), cx.notify())),
      ]);
    if (n.kind === "gone") return bar("destructive", "This file is no longer there.", [b("gone-close", "Close", (_e, cx) => this.closeTab(d.file, cx, true))]);
    if (n.kind === "closing")
      return bar("warning", `${nameOf(d.file)} has unsaved changes.`, [
        b("cancel", "Cancel", (_e, cx) => ((d.notice = null), cx.notify()), "ghost"),
        b("discard", "Discard", (_e, cx) => this.closeTab(d.file, cx, true)),
        b("save", "Save", (_e, cx) => this.save(cx, d), "default"),
      ]);
    if (n.kind === "replace-all")
      return bar("info", `Replace all ${n.count} matches in this file?`, [
        b("ra-cancel", "Cancel", (_e, cx) => ((d.notice = null), cx.notify()), "ghost"),
        b("ra-ok", `Replace ${n.count}`, (_e, cx) => this.replaceAll(cx, true), "default"),
      ]);
    return null;
  }

  /** The whole file's changes as marks down the editor's right edge; a click goes to one. */
  strip(k, d) {
    const total = Math.max(1, d.facts?.lines ?? 1);
    const h = this.bodyH ?? 400;
    return div()
      .absolute()
      .top(0)
      .right(0)
      .bottom(0)
      .w(8)
      .bg(alpha(k.canvas, 0.6))
      .children(
        d.marks.slice(0, 400).map((m, i) => {
          const top = Math.min(h - 3, ((m.line - 1) / total) * h);
          const tall = m.kind === "del" ? 2 : Math.max(3, (m.count / total) * h);
          const color = m.kind === "add" ? k.success : m.kind === "change" ? k.info : k.destructive;
          const words = `${m.kind === "add" ? "+" : m.kind === "del" ? "−" : "~"}${m.count} line${m.count === 1 ? "" : "s"}`;
          return div()
            .id(`code-strip-${i}`)
            .absolute()
            .left(1)
            .right(1)
            .top(top)
            .h(tall)
            .rounded(1)
            .bg(color)
            .cursor_pointer()
            .tooltip(`${words} at line ${m.line}`)
            .on_click((_e, cx) => (this.jump(d, m.line), cx.notify()));
        }),
      );
  }

  statusRow(k, d) {
    const f = d.facts;
    const lang = d.ext ? (LANG[d.ext] ?? d.ext) : "";
    const [words, color] = d.dirty ? [`Unsaved · ${ownKey("cmd-s")}`, k.warning] : d.readonly ? ["Read-only", k.mutedFg] : MD.test(d.file) && d.mdMode === "preview" ? ["Markdown preview", k.mutedFg] : ["", k.mutedFg];
    return h_flex()
      .h(22)
      .flex_none()
      .px(10)
      .gap(6)
      .items_center()
      .bg(k.canvas)
      .border_t_1()
      .border_color(k.border)
      .text_size(TEXT.xs)
      .text_color(k.mutedFg)
      .child(div().flex_1().min_w(0).truncate().child(f ? [bytes(f.bytes), `${f.lines} line${f.lines === 1 ? "" : "s"}`, f.eol, lang].filter(Boolean).join(" · ") : ""))
      .child(div().flex_none().text_color(color).child(words));
  }

  body(k, d) {
    if (!d) return Empty({ icon: "file-text", title: "No file open", description: this.panel ? `Click a file in Files${keyFor("cockpit.goto") ? `, or press ${keyText(keyFor("cockpit.goto"))} to go to one` : ""}.` : "No file given." });
    if (d.error === "gone") return Empty({ icon: "file-text", title: "This file is no longer there", description: tilde(d.file), action: Button("code-gone", { label: "Close", variant: "outline", size: "sm", onClick: (_e, cx) => this.closeTab(d.file, cx, true) }) });
    if (d.error === "binary") return Empty({ icon: "image", title: "A binary file", description: "There is no text to show." });
    if (!d.code) return v_flex().flex_1().p(16).gap(10).children([0.6, 0.85, 0.45, 0.7, 0.5].map((w) => Skeleton({ w: `${w * 100}%`, h: 12 })));
    const editor = div()
      .id("code-editor")
      .relative()
      .flex_1()
      .min_h(0)
      .on_size_change((size, cx) => {
        const h = size.height / (settings().zoom ?? 1);
        if (Math.abs(h - (this.bodyH ?? 0)) > 1) (this.bodyH = h), cx.notify();
      })
      .child(Editor.new(d.code).size_full())
      .when(d.marks.length > 0, (e) => e.child(this.strip(k, d)));
    if (!MD.test(d.file) || d.mdMode === "edit") return editor;
    const preview = div().id("code-md").size_full().min_h(0).overflow_y_scrollbar().px(24).py(16).child(TextView.markdown("code-md-text", d.code.value()).selectable(true));
    if (d.mdMode === "preview") return div().flex_1().min_h(0).child(preview);
    return h_resizable("code-md-split")
      .flex_1()
      .min_h(0)
      .child(resizable_panel().size_range(160).child(editor.size_full()))
      .child(resizable_panel().size_range(160).child(div().size_full().border_l_1().border_color(k.border).child(preview)));
  }

  render(cx) {
    this.follow();
    const d = this.current();
    if (d && !d.loaded) this.load(d, cx);
    if (!this.label && !this.labelling) {
      this.labelling = true;
      cx.spawn(async (cx) => ((this.label = await editorLabel().catch(() => "your editor")), cx.notify()));
    }
    const k = tokens();
    const t = theme();
    const narrow = (this.width ?? Infinity) < 520;
    const asking = this.asking
      ? h_flex()
          .flex_none()
          .p(8)
          .gap(8)
          .items_center()
          .border_t_1()
          .border_color(k.border)
          .child(div().flex_1().child(TextField(this.ask, { leading: Icon("message-square", { size: 14, color: k.mutedFg }) })))
          .child(Button("code-send", { label: "Send", icon: "send", size: "sm", kbd: "⏎", onClick: (_e, cx) => this.sendAsk(cx) }))
      : null;
    let root = v_flex()
      .id("cockpit-code")
      .on_size_change((size, cx) => {
        const was = (this.width ?? Infinity) < 520;
        this.width = size.width / (settings().zoom ?? 1);
        if (was !== this.width < 520) cx.notify();
      })
      .size_full()
      .min_h(0)
      .relative()
      .bg(t.background)
      .text_color(k.foreground)
      .text_size(TEXT.base)
      .on_key_down((e, cx) => {
        if (this.key(e, cx)) {
          cx.stop_propagation();
          cx.notify();
        }
      })
      .child(this.tabStrip(k, narrow))
      .when(this.finding, (e) => e.child(this.findBar(k)))
      .when(Boolean(d?.notice), (e) => e.child(this.noticeBar(k, d)))
      .child(this.body(k, d))
      .when(Boolean(d?.code), (e) => e.child(this.statusRow(k, d)));
    if (asking) root = root.child(asking);
    const toasts = this.toasts.render();
    return toasts ? root.child(toasts) : root;
  }
}
