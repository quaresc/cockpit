// The side panel's Search: every file of the project the panel follows searched with ripgrep (`git grep` where it is
// missing), as you type inside a repository; results grouped by file, a click opening the match in cockpit's editor.
// Replace all shows every change as a diff first and writes only once confirmed, a match left alone where its file
// moved since; the last replacement can be undone.

import { div } from "gpui-kit";
import { h_flex, v_flex, InputState, Input } from "gpui-base";
import { exec, readTextFile, writeTextFile, settings, shared, setShared } from "herdr";
import * as hub from "./hub.js";
import { tokens, alpha, TEXT, RADIUS, Icon, Button, Checkbox, Spinner, Empty, CountPill, Hover, Toaster, openMenu } from "./ui.js";
import { args, gitArgs, parse, parseGit, apply, around, pattern } from "./grep.js";
import { previewModel } from "./grep.js";
import { openCode, openOutside, askTarget } from "./code.js";
import { where, whereKey } from "./projects.js";
import { fileIcon, SEARCH_IN } from "./files.js";
import { DiffView } from "./diff.js";
import { openPanel } from "./status.js";
import { take } from "./person.js";
import { hint } from "./keymap.js";

/** The rows drawn before "Show more". */
const PAGE = 300;
/** Queries kept to step back through with ⌥↑. */
const HISTORY = 30;
/** Where the panel keeps its query, flags and history: {query, flags, history}. */
export const SEARCH = "cockpit.search";

const mono = () => settings().font_family ?? "Menlo";

/** The repository a folder is in, else the folder. */
async function rootOf(cwd) {
  const r = await exec("git", ["rev-parse", "--show-toplevel"], { cwd }).catch(() => null);
  return r?.code === 0 ? { root: r.stdout.trim(), git: true } : { root: cwd, git: false };
}

export default class Search {
  init(_p, cx) {
    const kept = shared(SEARCH) ?? {};
    this.query = InputState.new({ placeholder: "Search", value: kept.query ?? "" });
    this.swap = InputState.new({ placeholder: "Replace" });
    this.include = InputState.new({ placeholder: "files to include: src/**, *.ex" });
    this.exclude = InputState.new({ placeholder: "files to exclude: *.test.*" });
    this.flags = { caseSensitive: false, word: false, regex: false, ignored: false, ...(kept.flags ?? {}) };
    this.history = kept.history ?? [];
    this.back = -1;
    this.seq = 0;
    this.folded = new Set();
    this.dismissed = new Set();
    this.shown = PAGE;
    this.hover = new Hover();
    this.toasts = new Toaster();
    this.diff = new DiffView("search-preview", InputState.new({ placeholder: "A comment" }));
    this.query.on("change", (_e, cx) => this.typed(cx));
    this.query.on("submit", (_e, cx) => this.run(cx, true));
    this.swap.on("change", (_e, cx) => cx.notify());
    for (const f of [this.include, this.exclude]) {
      f.on("change", (_e, cx) => this.typed(cx));
      f.on("submit", (_e, cx) => this.run(cx, true));
    }
    this.locate(cx);
  }

  /** The project the panel follows: the repository of the chat's agent, else the focused pane's folder. */
  locate(cx) {
    const w = where();
    const key = whereKey(w);
    if (key === this.key) return;
    this.key = key;
    if (!w.cwd) {
      this.root = null;
      return;
    }
    cx.spawn(async (cx) => {
      const found = await rootOf(w.repos?.[0]?.path ?? w.cwd);
      if (this.key !== key) return;
      Object.assign(this, found);
      this.result = null;
      if (this.query.value()) this.run(cx);
      cx.notify();
    });
  }

  /** A keystroke in the fields: inside a repository the search follows the typing, elsewhere it waits for ⏎. */
  typed(cx) {
    this.keep();
    if (!this.git) return cx.notify();
    const seq = ++this.seq;
    cx.timer.after(150, (cx) => seq === this.seq && this.run(cx));
    cx.notify();
  }

  keep() {
    setShared(SEARCH, { query: this.query.value(), flags: this.flags, history: this.history });
  }

  flagsOf() {
    return { ...this.flags, include: this.include.value(), exclude: this.exclude.value() };
  }

  /** Searches now; the answer of an older search is dropped. */
  run(cx, remember = false) {
    const q = this.query.value();
    const seq = ++this.seq;
    this.bad = null;
    if (!q || !this.root) {
      this.result = null;
      this.running = false;
      return cx.notify();
    }
    if (this.flags.regex) {
      try {
        pattern(q, this.flags);
      } catch (e) {
        this.bad = String(e?.message ?? e).replace(/^Invalid regular expression: /, "");
        return cx.notify();
      }
    }
    if (remember && this.history[0] !== q) this.history = [q, ...this.history.filter((h) => h !== q)].slice(0, HISTORY);
    this.keep();
    this.running = true;
    const flags = this.flagsOf();
    const root = this.root;
    cx.spawn(async (cx) => {
      let result;
      try {
        const rg = await exec(await hub.tool("sh"), ["-c", hub.shellScript('cd "$1" && shift && rg "$@" | head -c 3000000'), "grep", root, ...args(q, flags)], { timeout: 20_000 });
        if (rg.code === 127 || /rg: (command )?not found/.test(rg.stderr ?? "")) {
          const gg = await exec(await hub.tool("sh"), ["-c", hub.shellScript('cd "$1" && shift && git "$@" | head -c 3000000'), "grep", root, ...gitArgs(q, flags)], { timeout: 20_000 });
          result = parseGit(gg.stdout, q, flags);
        } else result = parse(rg.stdout);
        if (rg.code === 2 && !result.total) throw new Error((rg.stderr ?? "").trim().split("\n")[0] || "ripgrep failed");
      } catch (e) {
        result = { files: [], total: 0, more: false, error: String(e?.message ?? e) };
      }
      if (seq !== this.seq) return;
      this.result = result;
      this.query_ = q;
      this.flags_ = flags;
      this.dismissed = new Set();
      this.shown = PAGE;
      this.running = false;
      cx.notify();
    });
    cx.notify();
  }

  /** The files and matches still shown, the dismissed ones left out. */
  files() {
    return (this.result?.files ?? [])
      .filter((f) => !this.dismissed.has(f.path))
      .map((f) => ({ ...f, matches: f.matches.filter((m) => !this.dismissed.has(`${f.path}:${m.line}:${m.start}`)) }))
      .filter((f) => f.matches.length);
  }

  /** The rows as drawn: each file, then its matches unless folded. */
  rows() {
    const out = [];
    for (const f of this.files()) {
      out.push({ kind: "file", f });
      if (!this.folded.has(f.path)) for (const m of f.matches) out.push({ kind: "match", f, m });
    }
    return out;
  }

  open(f, m, cx, keep = false) {
    this.cursor = `${f.path}:${m.line}:${m.start}`;
    openCode(`${this.root}/${f.path}`, { line: m.line, col: m.start + 1, temporary: !keep });
    cx.notify();
  }

  /** The next (or previous) match after the one opened last, opened: F4 and ⇧F4. */
  step(by, cx) {
    const all = this.rows().filter((r) => r.kind === "match");
    if (!all.length) return;
    const at = all.findIndex((r) => `${r.f.path}:${r.m.line}:${r.m.start}` === this.cursor);
    const next = all[(at + by + all.length) % all.length];
    this.open(next.f, next.m, cx);
  }

  replacement(found) {
    const typed = this.swap.value();
    if (!this.flags.regex) return typed;
    try {
      const one = pattern(this.query_, this.flags_);
      return found.replace(new RegExp(`^(?:${one.source})$`, one.flags.replace("g", "")), typed);
    } catch {
      return typed;
    }
  }

  /** Replace all, first as a diff of every change to confirm. `only` limits it to one file or one match. */
  preview(cx, only = null) {
    const files = this.files()
      .filter((f) => !only || f.path === only.path)
      .map((f) => ({ ...f, matches: only?.match ? f.matches.filter((m) => m === only.match) : f.matches }));
    if (!files.length) return;
    this.pending = files;
    this.diff.set(previewModel(files, (found) => this.replacement(found)));
    this.diff.folded = new Set();
    cx.notify();
  }

  /** Writes the confirmed replacement, file by file, keeping what each held for an undo. */
  replace(cx) {
    const files = this.pending;
    if (!files || this.writing) return;
    this.writing = true;
    const root = this.root;
    const q = this.query_;
    const flags = this.flags_;
    const swap = this.swap.value();
    cx.spawn(async (cx) => {
      const undo = [];
      let applied = 0;
      let skipped = 0;
      for (const f of files) {
        const path = `${root}/${f.path}`;
        const before = await readTextFile(path).catch(() => null);
        if (before === null) {
          skipped += f.matches.length;
          continue;
        }
        const r = apply(before, f.matches, q, flags, swap);
        skipped += r.skipped;
        if (!r.applied) continue;
        try {
          await writeTextFile(path, r.text, before);
          applied += r.applied;
          undo.push({ path, before, after: r.text });
        } catch {
          skipped += r.applied;
        }
      }
      this.undo = undo.length ? undo : this.undo;
      this.pending = null;
      this.writing = false;
      this.toasts.push(cx, `Replaced ${applied} match${applied === 1 ? "" : "es"} in ${undo.length} file${undo.length === 1 ? "" : "s"}`, {
        kind: applied ? "success" : "info",
        description: skipped ? `${skipped} left alone: their files changed since the search.` : undefined,
      });
      this.run(cx);
    });
    cx.notify();
  }

  /** Puts back what the last replacement changed, in each file that still holds what it wrote. */
  undoLast(cx) {
    const undo = this.undo;
    if (!undo) return;
    this.undo = null;
    cx.spawn(async (cx) => {
      let n = 0;
      for (const u of undo) {
        try {
          await writeTextFile(u.path, u.before, u.after);
          n++;
        } catch {}
      }
      this.toasts.push(cx, n === undo.length ? "Replacement undone" : `Undone in ${n} of ${undo.length} files`, { kind: n ? "success" : "error" });
      this.run(cx);
    });
  }

  /** The matches shown, as a review note the agent reads. */
  ask(cx, path = null) {
    const files = this.files().filter((f) => !path || f.path === path);
    const comments = files.flatMap((f) => f.matches.slice(0, 20).map((m) => ({ path: f.path, line: m.line, code: m.text.trim(), text: `Matches \`${this.query_}\`` }))).slice(0, 60);
    if (!comments.length) return;
    cx.spawn(async (cx) => {
      const target = await askTarget();
      const r = await hub.act("review", "send", [target.handle, { scope: "show", repo: this.root, comments, ...(target.name ? { to: target.name } : {}) }]).catch((e) => ({ error: String(e?.message ?? e) }));
      this.toasts.push(cx, r?.error ? "Not sent" : `Sent to ${target.name ?? "the agent"}`, { kind: r?.error ? "error" : "success", description: r?.error ? String(r.error) : undefined });
    });
  }

  key(e, cx) {
    const k = e.keystroke;
    if (k === "f4") return this.step(1, cx), true;
    if (k === "shift-f4") return this.step(-1, cx), true;
    if (k === "alt-up" || k === "alt-down") {
      if (!this.history.length) return true;
      this.back = Math.max(-1, Math.min(this.history.length - 1, this.back + (k === "alt-up" ? 1 : -1)));
      this.query.set_value(this.back < 0 ? "" : this.history[this.back]);
      return this.run(cx), true;
    }
    if (k === "escape" && this.pending) return (this.pending = null), true;
    if (k === "enter" && e.injected) return this.run(cx, true), true;
    return false;
  }

  /**
   * A row's menu picks, each by its key. A command from elsewhere only searches: `search:for:<text>` types a query,
   * `search:swap:<text>` a replacement and `search:replace-all` shows its diff, which writes nothing until confirmed.
   */
  command(c, cx, key = null) {
    const arg = (p) => (c.startsWith(p) ? c.slice(p.length) : null);
    let f;
    if (c === "search:run") this.run(cx, true);
    else if ((f = arg("search:for:")) !== null) {
      this.query.set_value(f);
      this.run(cx, true);
    } else if ((f = arg("search:swap:")) !== null) {
      this.replacing = true;
      this.swap.set_value(f);
    } else if (c === "search:replace-all") this.preview(cx);
    else if (!c.startsWith("search:") || !take(c, key)) return;
    else if ((f = arg("search:open:"))) this.openFile(f);
    else if ((f = arg("search:outside:"))) this.outside(f);
    else if ((f = arg("search:copy:"))) cx.write_to_clipboard(`${this.root}/${f}`);
    else if ((f = arg("search:replace-file:"))) this.preview(cx, { path: f });
    else if ((f = arg("search:dismiss:"))) this.dismiss(f);
    else if ((f = arg("search:ask:"))) this.ask(cx, f);
    cx.notify();
  }

  openFile(path) {
    openCode(`${this.root}/${path}`);
  }

  outside(path) {
    openOutside(`${this.root}/${path}`);
  }

  dismiss(path) {
    this.dismissed.add(path);
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Drawing

  flag(k, id, label, key, tip) {
    const on = this.flags[key];
    return h_flex()
      .id(id)
      .h(20)
      .px(4)
      .flex_none()
      .items_center()
      .rounded(RADIUS.sm)
      .cursor_pointer()
      .text_size(TEXT.xs)
      .font_family(mono())
      .border_1()
      .border_color(on ? k.ring : alpha(k.border, 0))
      .text_color(on ? k.foreground : k.mutedFg)
      .when(on, (e) => e.bg(k.selected))
      .hover((s) => s.bg(k.accent))
      .tooltip(tip)
      .on_click((_e, cx) => {
        this.flags[key] = !on;
        this.keep();
        this.run(cx);
      })
      .child(label);
  }

  field(k, state, { icon, bad = false, trailing = [], h = 28 } = {}) {
    return h_flex()
      .h(h)
      .pl(8)
      .pr(3)
      .gap(4)
      .flex_1()
      .min_w(0)
      .items_center()
      .rounded(RADIUS.md)
      .border_1()
      .border_color(bad ? k.destructive : k.input)
      .bg(k.background)
      .when(Boolean(icon), (e) => e.child(Icon(icon, { size: 13, color: k.mutedFg })))
      .child(Input.new(state).flex_1().min_w(0).h_full().text_size(TEXT.sm).text_color(k.foreground))
      .children(trailing);
  }

  form(k) {
    const n = this.files().reduce((s, f) => s + f.matches.length, 0);
    return v_flex()
      .flex_none()
      .px(8)
      .py(8)
      .gap(6)
      .bg(k.canvas)
      .border_b_1()
      .border_color(k.border)
      .child(
        h_flex()
          .gap(4)
          .items_center()
          .child(Button("search-more", { icon: this.replacing ? "chevron-down" : "chevron-right", variant: "ghost", size: "icon-sm", tooltip: "Replace", onClick: (_e, cx) => ((this.replacing = !this.replacing), cx.notify()) }))
          .child(
            this.field(k, this.query, {
              icon: "search",
              bad: Boolean(this.bad),
              trailing: [this.flag(k, "search-case", "Aa", "caseSensitive", "Match case"), this.flag(k, "search-word", "ab", "word", "Whole words"), this.flag(k, "search-re", ".*", "regex", "A pattern")],
            }),
          )
          .child(Button("search-filters", { icon: "sliders-horizontal", variant: this.filters ? "secondary" : "ghost", size: "icon-sm", tooltip: "Files to include and exclude", onClick: (_e, cx) => ((this.filters = !this.filters), cx.notify()) })),
      )
      .when(Boolean(this.replacing), (e) =>
        e.child(
          h_flex()
            .pl(32)
            .gap(4)
            .items_center()
            .child(this.field(k, this.swap, { icon: "pencil" }))
            .child(Button("search-replace-all", { label: "Replace all", size: "sm", disabled: !n || !this.query_, tooltip: "Shows every change first", onClick: (_e, cx) => this.preview(cx) })),
        ),
      )
      .when(Boolean(this.filters), (e) =>
        e.child(
          v_flex()
            .pl(32)
            .gap(4)
            .child(this.field(k, this.include, { h: 26 }))
            .child(this.field(k, this.exclude, { h: 26 }))
            .child(
              h_flex()
                .gap(6)
                .items_center()
                .text_size(TEXT.xs)
                .text_color(k.mutedFg)
                .child(Checkbox("search-ignored", { checked: this.flags.ignored, onClick: (_e, cx) => ((this.flags.ignored = !this.flags.ignored), this.keep(), this.run(cx)) }))
                .child("Search ignored files too"),
            ),
        ),
      );
  }

  status(k) {
    const r = this.result;
    const files = this.files();
    const n = files.reduce((s, f) => s + f.matches.length, 0);
    let words;
    let tone = k.mutedFg;
    if (this.bad) [words, tone] = [`Not a pattern: ${this.bad}`, k.destructive];
    else if (r?.error) [words, tone] = [r.error, k.destructive];
    else if (this.running && !r) words = "Searching…";
    else if (!this.query.value()) words = this.git ? "" : "Press ⏎ to search";
    else if (!r) words = this.git ? "" : "Press ⏎ to search";
    else words = `${n.toLocaleString("en")} result${n === 1 ? "" : "s"} in ${files.length} file${files.length === 1 ? "" : "s"}${r.more ? " · there are more" : ""}`;
    return h_flex()
      .h(26)
      .flex_none()
      .px(12)
      .gap(6)
      .items_center()
      .text_size(TEXT.xs)
      .text_color(tone)
      .when(Boolean(this.running), (e) => e.child(Spinner({ size: 12, color: k.mutedFg })))
      .child(div().flex_1().min_w(0).truncate().child(words))
      .when(Boolean(this.undo), (e) => e.child(Button("search-undo", { label: "Undo replace", variant: "link", size: "sm", onClick: (_e, cx) => this.undoLast(cx) })))
      .when(n > 0 && !this.undo, (e) => e.child(Button("search-ask", { icon: "message-square", variant: "ghost", size: "icon-sm", tooltip: "Ask the agent about these matches", onClick: (_e, cx) => this.ask(cx) })));
  }

  fileRow(k, f) {
    const folded = this.folded.has(f.path);
    const slash = f.path.lastIndexOf("/");
    const name = f.path.slice(slash + 1);
    const id = `search-f-${f.path}`;
    return h_flex()
      .id(id)
      .h(28)
      .px(8)
      .gap(6)
      .flex_none()
      .items_center()
      .rounded(RADIUS.md)
      .cursor_pointer()
      .hover((s) => s.bg(k.accent))
      .on_click((_e, cx) => {
        if (!this.folded.delete(f.path)) this.folded.add(f.path);
        cx.notify();
      })
      .on_mouse_down("right", (_e, cx) => {
        cx.stop_propagation();
        openMenu([
          { label: "Open", icon: "file-text", command: `search:open:${f.path}` },
          { label: "Open in your editor", icon: "external", command: `search:outside:${f.path}` },
          { label: "Copy path", icon: "copy", command: `search:copy:${f.path}` },
          "separator",
          { label: "Replace in this file…", icon: "pencil", command: `search:replace-file:${f.path}` },
          { label: "Ask the agent about these", icon: "message-square", command: `search:ask:${f.path}` },
          { label: "Dismiss", icon: "x", command: `search:dismiss:${f.path}` },
        ], { width: 240 });
      })
      .child(Icon(folded ? "chevron-right" : "chevron-down", { size: 12, color: k.mutedFg }))
      .child(Icon(fileIcon(name), { size: 14, color: k.mutedFg }))
      .child(div().flex_none().max_w(200).truncate().text_size(TEXT.base).child(name))
      .child(div().flex_1().min_w(0).truncate().text_size(TEXT.xs).text_color(k.dim).child(slash >= 0 ? f.path.slice(0, slash) : ""))
      .child(CountPill(f.matches.length));
  }

  matchRow(k, f, m) {
    const key = `${f.path}:${m.line}:${m.start}`;
    const id = `search-m-${key}`;
    const { lead, hit, tail } = around(m);
    const swapping = this.replacing && this.query_;
    const on = this.cursor === key;
    let row = h_flex()
      .id(id)
      .h(24)
      .pl(30)
      .pr(8)
      .gap(6)
      .flex_none()
      .items_center()
      .relative()
      .rounded(RADIUS.md)
      .cursor_pointer()
      .when(on, (e) => e.bg(k.selected).child(div().absolute().left(0).top(4).bottom(4).w(2).rounded(1).bg(k.ring)))
      .when(!on, (e) => e.hover((s) => s.bg(k.accent)))
      .on_click((e, cx) => this.open(f, m, cx, e.click_count > 1))
      .child(
        h_flex()
          .flex_1()
          .min_w(0)
          .overflow_hidden()
          .whitespace_nowrap()
          .text_size(TEXT.sm)
          .font_family(mono())
          .text_color(k.mutedFg)
          .child(div().flex_none().child(lead.replace(/\t/g, "  ")))
          .child(
            swapping
              ? h_flex()
                  .flex_none()
                  .child(div().bg(alpha(k.destructive, 0.25)).line_through().text_color(k.foreground).child(hit))
                  .child(div().bg(alpha(k.success, 0.25)).text_color(k.foreground).child(this.replacement(hit)))
              : div().flex_none().rounded(2).bg(alpha(k.ring, 0.3)).text_color(k.foreground).child(hit),
          )
          .child(div().flex_none().child(tail.replace(/\t/g, "  "))),
      );
    if (this.hover.is(id))
      row = row
        .when(Boolean(swapping), (e) => e.child(Button(`${id}-swap`, { icon: "pencil", variant: "ghost", size: "icon-sm", tooltip: "Replace this one", onClick: (_e, cx) => (cx.stop_propagation(), this.preview(cx, { path: f.path, match: m })) })))
        .child(Button(`${id}-x`, { icon: "x", variant: "ghost", size: "icon-sm", tooltip: "Dismiss", onClick: (_e, cx) => (cx.stop_propagation(), this.dismissed.add(key), cx.notify()) }));
    else row = row.child(div().flex_none().text_size(TEXT.xs).font_family(mono()).text_color(k.dim).child(String(m.line)));
    return this.hover.track(row, id);
  }

  results(k) {
    if (!this.root) return Empty({ icon: "folder", title: "No folder", description: "Search follows the agent's project: start an agent in one." });
    const q = this.query.value();
    if (!q) return Empty({ icon: "search", title: "Search the project", description: this.git ? "Type to search every file of the project. What git ignores is left out." : "Type, then press ⏎: this folder is not in a repository." });
    const rows = this.rows();
    if (this.result && !rows.length && !this.result.error && !this.running)
      return Empty({
        icon: "search",
        title: `Nothing matches ${q}`,
        description: this.flags.ignored ? "Not even in the files git ignores." : "What git ignores was left out.",
        action: this.flags.ignored ? null : Button("search-ignored-too", { label: "Search ignored files too", variant: "outline", size: "sm", onClick: (_e, cx) => ((this.flags.ignored = true), this.keep(), this.run(cx)) }),
      });
    const shown = rows.slice(0, this.shown);
    return div()
      .flex_1()
      .min_h(0)
      .relative()
      .child(
        v_flex()
          .id("search-list")
          .absolute()
          .inset_0()
          .overflow_y_scrollbar()
          .p(4)
          .children(shown.map((r) => (r.kind === "file" ? this.fileRow(k, r.f) : this.matchRow(k, r.f, r.m))))
          .when(rows.length > shown.length, (e) =>
            e.child(h_flex().p(8).justify_center().child(Button("search-show-more", { label: `Show ${Math.min(PAGE, rows.length - shown.length)} more`, variant: "outline", size: "sm", onClick: (_e, cx) => ((this.shown += PAGE), cx.notify()) }))),
          ),
      );
  }

  /** Replace all's preview: every change as a diff, then Replace or Cancel. */
  previewPane(k, cx) {
    const files = this.pending;
    const n = files.reduce((s, f) => s + f.matches.length, 0);
    return v_flex()
      .flex_1()
      .min_h(0)
      .child(
        h_flex()
          .h(40)
          .flex_none()
          .px(12)
          .gap(8)
          .items_center()
          .border_b_1()
          .border_color(k.border)
          .bg(alpha(k.info, 0.1))
          .child(Icon("pencil", { size: 14, color: k.info }))
          .child(div().flex_1().min_w(0).truncate().text_size(TEXT.sm).child(`Replace ${n} match${n === 1 ? "" : "es"} in ${files.length} file${files.length === 1 ? "" : "s"}?`))
          .child(Button("search-cancel", { label: "Cancel", variant: "ghost", size: "sm", onClick: (_e, cx) => ((this.pending = null), cx.notify()) }))
          .child(Button("search-confirm", { label: this.writing ? "Replacing…" : `Replace ${n}`, size: "sm", disabled: this.writing, onClick: (_e, cx) => this.replace(cx) })),
      )
      .child(this.diff.render(cx, { narrow: true }));
  }

  render(cx) {
    this.locate(cx);
    // Files' "Find in this folder": the folder becomes the files to include.
    const asked = shared(SEARCH_IN);
    if (asked?.at && asked.at !== this.askedAt) {
      this.askedAt = asked.at;
      cx.timer.after(0, (cx) => {
        this.include.set_value(`${asked.folder}/**`);
        this.filters = true;
        this.query.focus();
        if (this.query.value()) this.run(cx, true);
        cx.notify();
      });
    }
    const k = tokens();
    const name = this.root ? this.root.split("/").pop() : "";
    const header = h_flex()
      .h(42)
      .flex_none()
      .pl(14)
      .pr(6)
      .gap(4)
      .items_center()
      .border_b_1()
      .border_color(k.border)
      .child(div().font_semibold().child("Search"))
      .child(div().flex_1().min_w(0).truncate().pl(4).text_size(TEXT.xs).text_color(k.dim).child(name))
      .child(Button("search-refresh", { icon: "refresh-cw", variant: "ghost", size: "icon-sm", tooltip: "Search again", onClick: (_e, cx) => this.run(cx, true) }))
      .child(
        Button("search-fold", {
          icon: this.folded.size ? "chevrons-up-down" : "chevrons-down-up",
          variant: "ghost",
          size: "icon-sm",
          tooltip: this.folded.size ? "Unfold every file" : "Fold every file",
          onClick: (_e, cx) => {
            this.folded = this.folded.size ? new Set() : new Set(this.files().map((f) => f.path));
            cx.notify();
          },
        }),
      )
      .child(
        Button("search-clear", {
          icon: "x",
          variant: "ghost",
          size: "icon-sm",
          tooltip: "Clear",
          onClick: (_e, cx) => {
            this.query.set_value("");
            this.result = null;
            this.keep();
            cx.notify();
          },
        }),
      )
      .child(Button("search-files", { icon: "folder", variant: "ghost", size: "icon-sm", tooltip: hint("Files", "cockpit.panel:files"), onClick: () => openPanel("files") }));
    return v_flex()
      .id("cockpit-search")
      .size_full()
      .min_h(0)
      .relative()
      .bg(k.canvas)
      .text_color(k.foreground)
      .on_key_down((e, cx) => {
        if (this.key(e, cx)) {
          cx.stop_propagation();
          cx.notify();
        }
      })
      .child(header)
      .child(this.form(k))
      .child(this.status(k))
      .child(this.pending ? this.previewPane(k, cx) : this.results(k))
      .when(Boolean(this.toasts.items.length), (e) => e.child(this.toasts.render()));
  }
}
