// The inbox: the `inbox` view the hub pushes (the TUI inbox's own rows, built in Rust), with every TUI key and action
// plus the pointer's: a tree of sections with PR, review and ticket rows, details beside it (GitHub's merge readiness,
// the merge menu, review threads, failing tests, the Linear card with its states), hover cards fetched on demand,
// multi-select with shared actions, a right-click menu, a command list on ctrl+p, Start work on a row (start.js), and
// the outcomes of the requests the rows filed.

import { div } from "gpui-kit";
import { h_flex, v_flex, InputState } from "gpui-base";
import { settings, shared } from "herdr";
import * as hub from "./hub.js";
import { take, holds, MOVE_FIRST } from "./person.js";
import { sharing } from "./feed.js";
import { openStart as openStartDialog } from "./start.js";
import { sourceOf } from "./startform.js";
import {
  tokens, TEXT, RADIUS, Icon, Spinner, Badge, Button, PageHeader, SearchField, TextField, KeyHints, Empty,
  Skeleton, Command, Toaster, Flashes, Scroller, Hover, HoverCard, openMenu, alpha, Chip, Mono, ToneButton, Pills,
  SegBar, Avatar, personColor, Separator, CountPill, Overline, HubDown, sourceKey, HubDownBody, ChoiceKey,
} from "./ui.js";

// The agents view, followed once per window whichever copies ask (feed.js).
const following = sharing(hub.subscribe);

/** The inbox by kind of thing rather than the TUI's tree: alerts, reviews, your PRs, tickets, then what is left. */
function bySort(model) {
  if (!model?.sections) return model;
  const flat = [];
  const walk = (row) => {
    flat.push(row);
    for (const kid of row.children ?? []) walk(kid);
  };
  model.sections.forEach(walk);
  const section = (key, title, icon, children, extra = "") => ({ key, path: `s:${key}`, kind: "plain", name: title, title, icon, extra, expand: true, children, acts: [], text: [] });
  const keep = (key) => model.sections.find((s) => s.key === key);
  const allPrs = flat.filter((r) => r.kind === "pr");
  const childPrKeys = new Set(allPrs.flatMap((r) => (r.children ?? []).filter((c) => c.kind === "pr").map((c) => c.key)));
  const prs = allPrs.filter((r) => !childPrKeys.has(r.key));
  const tickets = flat.filter((r) => r.kind === "ticket").map((t) => ({ ...t, children: (t.children ?? []).filter((c) => c.kind !== "pr" && c.kind !== "ticket") }));
  const trees = flat.filter((r) => r.kind === "worktree");
  const review = keep("review");
  const out = [keep("today"), keep("alerts")].filter(Boolean);
  if (review) out.push({ ...review, title: "Reviews", name: "Reviews" });
  if (prs.length) out.push(section("prs", "Your PRs", "git-pull-request", prs));
  if (tickets.length) out.push(section("tickets", "Tickets", "ticket", tickets));
  if (trees.length) out.push(section("cleanup", "To clean up", "folder-git", trees));
  return { ...model, sections: out };
}

const H = { heading: 52, pr: 34, ticket: 34, group: 30, line: 26, text: 32 };
const KIND_NAME = { pr: ["PR", "PRs"], review: ["review request", "review requests"], ticket: ["ticket", "tickets"], alert: ["alert", "alerts"], brief: ["brief line", "brief lines"], muted: ["muted repo", "muted repos"], worktree: ["worktree", "worktrees"] };
const FRESH_MS = 120_000;
/** The irreversible removal's label: the one action a kept worktree stays out of. */
const REMOVE = "remove worktree";

const words = (q) => q.toLowerCase().split(/\s+/).filter(Boolean);
const spansText = (spans) => (spans ?? []).map((s) => s.text ?? "").join(" ");

function haystack(row) {
  if (row.cells) return `${row.cells.ref} ${row.cells.title} ${row.cells.notes}`;
  return spansText(row.text) || row.name;
}

function kindCount(kind, n) {
  const [one, many] = KIND_NAME[kind] ?? ["row", "rows"];
  return `${n} ${n === 1 ? one : many}`;
}

/** What a row's state reads as, to tell when it changed: CI, review, draft for a PR; status for a ticket. */
function signature(row) {
  const it = row.item ?? {};
  if (row.kind === "pr" || row.kind === "review") return `${it.ci}|${it.review}|${it.isDraft}|${it.updatedAt}`;
  if (row.kind === "ticket") return row.cells?.ref ?? "";
  if (row.kind === "alert" || row.kind === "worktree") return spansText(row.text);
  return null;
}

function secsText(secs) {
  if (!secs) return null;
  const h = Math.floor(secs / 3600);
  const m = Math.floor(secs / 60) % 60;
  return h ? (m ? `${h}h ${m}m` : `${h}h`) : `${Math.max(1, m)}m`;
}

export default class Inbox {
  init(_props, cx) {
    this.model = null;
    this.agents = null;
    this.status = "connecting";
    this.group = "feature";
    this.sel = null;
    this.folds = new Map();
    this.unfolded = new Set();
    this.filter = "";
    this.filtering = false;
    this.picked = new Set();
    this.details = new Map();
    this.pending = new Map();
    this.outcomes = new Map();
    this.dialog = null;
    this.palette = null;
    this.shown = true;
    this.looked = null;
    this.seenNow = new Set();
    this.hover = new Hover();
    this.toasts = new Toaster();
    this.flashes = new Flashes();
    this.scroller = new Scroller();
    this.handle = cx.focus_handle();

    this.search = InputState.new({ placeholder: "Filter rows…  a repo, a ticket, a title" });
    this.search.on("change", (_e, cx) => {
      this.filter = this.search.value();
      this.unfolded.clear();
      this.selectFirstMatch();
      cx.notify();
    });
    this.search.on("submit", (_e, cx) => {
      this.filtering = false;
      if (!this.filter.trim()) this.clearFilter();
      this.handle.focus();
      cx.notify();
    });
    this.query = InputState.new({ placeholder: "Type a command or a row…" });
    this.query.on("change", (_e, cx) => {
      if (this.palette) this.palette.at = 0;
      cx.notify();
    });
    this.query.on("submit", (_e, cx) => this.runPalette(cx));
    this.issueTitle = InputState.new({ placeholder: "Title" });
    this.issueBody = InputState.new({ placeholder: "What and why, in a line or two" });
    this.issueTeam = InputState.new({ placeholder: "Team key (default: the first configured)" });
    this.issueTitle.on("submit", (_e, cx) => this.fileIssue(cx));
    this.issueBody.on("submit", (_e, cx) => this.fileIssue(cx));
    this.subscribe(cx);
  }

  subscribe(cx) {
    this.sub?.stop();
    this.sub = following(
      cx,
      { views: [{ name: "inbox", args: { group: this.group } }, { name: "agents", args: {} }], focus: "inbox" },
      (m, cx) => {
        if (m.view === "inbox") this.take(m.value, cx);
        if (m.view === "agents") this.agents = m.value;
        if (m.focus === "inbox") this.goTo(m.target?.key, cx, true);
        cx.notify();
      },
      (state, cx) => {
        this.status = state;
        cx.notify();
      },
    );
  }

  /** The header's source chips say an age: drawn again every 30 s while there are some (the copy's clock, main.js). */
  tick(cx, now) {
    if (!this.model?.sources?.length || now - (this.aged ?? 0) < 30_000) return;
    this.aged = now;
    cx.notify();
  }

  close() {
    this.sub?.stop();
  }

  // -------------------------------------------------------------------------------------------------------------------
  // The model

  take(model, cx) {
    const before = this.model;
    model = bySort(model);
    this.model = model;
    const k = tokens();
    const was = new Map();
    if (before) for (const r of this.all(before)) was.set(r.key, signature(r));
    for (const r of this.all(model)) {
      const sig = signature(r);
      if (sig === null || !before) continue;
      if (!was.has(r.key)) this.flashes.start(cx, r.key, k.ring);
      else if (was.get(r.key) !== sig) {
        const bad = (r.item?.ci === "FAILURE" || r.item?.ci === "ERROR") && !String(was.get(r.key)).startsWith("FAILURE");
        this.flashes.start(cx, r.key, bad ? k.destructive : k.success);
        this.forget(`pr_merge ${r.key}`);
      }
    }
    if (!this.looked && model.state === "ok") this.looked = new Map(this.all(model).map((r) => [r.key, signature(r)]));
    for (const key of [...this.picked]) if (!this.all(model).some((r) => r.key === key)) this.picked.delete(key);
    if (!this.sel || !this.visible().some((v) => v.row.path === this.sel)) this.sel = this.visible()[0]?.row.path ?? null;
    this.settle(cx);
  }

  /** Every row of the tree, depth first. */
  all(model = this.model) {
    const out = [];
    const walk = (row) => {
      out.push(row);
      for (const kid of row.children ?? []) walk(kid);
    };
    for (const top of model?.sections ?? []) walk(top);
    return out;
  }

  isOpen(row) {
    if (!row.children?.length) return false;
    return this.folds.has(row.path) ? this.folds.get(row.path) : row.expand;
  }

  /** The rows that show, with their depth: the filter keeps matches, their ancestors, and all under an unfolded row. */
  visible() {
    const q = words(this.filter);
    const out = [];
    if (!q.length) {
      const walk = (row, depth) => {
        out.push({ row, depth });
        if (this.isOpen(row)) for (const kid of row.children) walk(kid, depth + 1);
      };
      for (const top of this.model?.sections ?? []) walk(top, 0);
      return out;
    }
    const hit = (row) => {
      const text = haystack(row).toLowerCase();
      return q.every((w) => text.includes(w));
    };
    const keep = (row) => hit(row) || (row.children ?? []).some(keep);
    const walk = (row, depth, all) => {
      if (!all && !keep(row)) return;
      out.push({ row, depth, context: !hit(row) });
      const every = all || this.unfolded.has(row.path);
      for (const kid of row.children ?? []) walk(kid, depth + 1, every);
    };
    for (const top of this.model?.sections ?? []) walk(top, 0, false);
    return out;
  }

  current() {
    return this.visible().find((v) => v.row.path === this.sel)?.row ?? null;
  }

  rowByKey(key) {
    return this.all().find((r) => r.key === key);
  }

  selectAt(i) {
    const vis = this.visible();
    const at = Math.max(0, Math.min(i, vis.length - 1));
    if (vis[at]) this.select(vis[at].row);
  }

  select(row) {
    this.sel = row.path;
    this.seenNow.add(row.key);
    for (const r of this.all().filter((r) => r.path.startsWith(`${row.path}/`))) if (!this.isOpen(row)) this.seenNow.add(r.key);
  }

  selIndex() {
    return Math.max(0, this.visible().findIndex((v) => v.row.path === this.sel));
  }

  selectFirstMatch() {
    const first = this.visible().find((v) => !v.context);
    if (first) this.sel = first.row.path;
  }

  clearFilter() {
    this.filter = "";
    this.search.set_value("");
    this.unfolded.clear();
  }

  toggleFold(row) {
    if (!row?.children?.length) return;
    if (this.filter.trim()) {
      if (!this.unfolded.delete(row.path)) this.unfolded.add(row.path);
    } else this.folds.set(row.path, !this.isOpen(row));
  }

  /**
   * A row brought into view and flashed. Pointed at by a hub focus or a command (`pointed`), it takes no
   * key that acts until the person moves to it or clicks.
   */
  goTo(key, cx, pointed = false) {
    const row = key && this.rowByKey(key);
    if (!row) {
      if (key) this.toasts.push(cx, `${key} is not in the inbox any more`);
      return;
    }
    this.clearFilter();
    const parts = row.path.split("/").filter(Boolean);
    for (let i = 1; i < parts.length; i++) this.folds.set(`/${parts.slice(0, i).join("/")}`, true);
    this.select(row);
    this.pointed = pointed;
    this.flashes.start(cx, row.key, tokens().ring);
    this.handle.focus();
  }

  marked(row) {
    if (!this.looked || this.seenNow.has(row.key)) return false;
    const sig = signature(row);
    if (sig === null) return false;
    const hidden = !this.isOpen(row) ? (row.children ?? []).some((kid) => this.marked(kid)) : false;
    return (this.looked.has(row.key) ? this.looked.get(row.key) !== sig : true) || hidden;
  }

  changedCount() {
    return this.all().filter((r) => signature(r) !== null && this.looked && !this.seenNow.has(r.key) && this.looked.get(r.key) !== signature(r)).length;
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Details on demand

  detail(kind, args, key, cx) {
    const id = `${kind} ${key}`;
    const known = this.details.get(id);
    if (known && (known.loading || Date.now() - known.at < (known.error ? 30_000 : FRESH_MS))) return known;
    const entry = { loading: true, at: Date.now() };
    this.details.set(id, entry);
    cx.spawn(async (cx) => {
      try {
        const value = await hub.fetchDetails(kind, args);
        this.details.set(id, { at: Date.now(), value, error: value?.error ?? null });
      } catch (e) {
        this.details.set(id, { at: Date.now(), error: String(e?.message ?? e) });
      }
      cx.notify();
    });
    return entry;
  }

  forget(id) {
    this.details.delete(id);
  }

  prArgs(row) {
    const it = row.item ?? {};
    return { url: it.url, repo: it.repo, number: it.number, branch: it.branch, run: null };
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Actions

  async call(cx, call, { armed = null, row = null, quiet = false } = {}) {
    if (!call) return;
    // Fix ci reads the failing logs first, which takes a while.
    if (call.fn === "fix_ci") this.toasts.push(cx, "Fetching the CI log…", { kind: "info", ms: 4000 });
    try {
      const r = await hub.request("act", { app: "inbox", action: call.fn, args: call.args ?? [], armed });
      if (r.error) this.toasts.push(cx, r.error, { kind: "error", ms: 6000 });
      else if (r.note && !quiet) {
        const url = r.note.match(/https?:\/\/\S+/)?.[0];
        this.toasts.push(cx, r.note.replace(/\s*https?:\/\/\S+/, ""), {
          kind: "success",
          ms: url ? 8000 : 3500,
          action: url ? { label: "Open", onClick: (_e, cx) => cx.spawn(async (cx) => this.call(cx, { fn: "open_url", args: [url] }, { quiet: true })) } : this.cleanupAction(call, r.note),
        });
      }
      for (const [key, job] of Object.entries(r.pending ?? {})) this.pending.set(key, job);
      return r;
    } catch (e) {
      this.toasts.push(cx, "The hub did not answer", { kind: "error", description: String(e?.message ?? e) });
    } finally {
      cx.notify();
    }
  }

  /**
   * After a merge (not a place in the merge queue), its worktree's cleanup: Remove, asked first, when nothing but the
   * merge's fetch keeps it, else what does.
   */
  cleanupAction(call, note = "") {
    if (call.fn !== "merge" || !note.startsWith("merged ")) return undefined;
    const url = call.args?.[0]?.url ?? call.args?.[0];
    const tree = (this.model?.worktrees ?? []).find((w) => w.pr === url);
    if (!tree) return undefined;
    // The merge just happened: what says it is not merged is the feed not having heard yet, which the hub checks again.
    const blockers = (tree.blockers ?? []).filter((b) => b.id !== "not_merged" && b.id !== "unknown_base");
    if (blockers.length) return { label: "Why kept", onClick: (_e, cx) => this.toasts.push(cx, `Worktree kept: ${blockers.map((b) => b.words).join(", ")}`, { kind: "info", ms: 6000 }) };
    const row = { kind: "worktree", name: `${tree.repo} ${tree.branch}`, item: { ...tree, blockers } };
    const act = { label: REMOVE, confirm: `remove-${tree.path}`, call: { fn: "remove_worktree", args: [tree.path] } };
    return { label: "Remove worktree", onClick: (_e, cx) => this.run(cx, row, act) };
  }

  /** A cleanup's lines: each worktree that goes (its folder, its branch once merged) and each that stays, with why. */
  cleanupLines(rows) {
    // Cockpit Chat keeps colour for agents: a line that stays reads as words alone.
    const tone = shared("layout") === "cockpit-chat" ? undefined : "warning";
    return rows.map((r) => {
      const kept = r.item?.blockers ?? [];
      return kept.length ? { text: `Stays: ${r.name} (${kept.map((b) => b.words).join(", ")})`, tone } : { text: `Goes: ${r.name}, its folder deleted; its branch too once git counts it merged` };
    });
  }

  /** Request outcomes the mod wrote: on the row a few seconds, as a toast, then forgotten. */
  settle(cx) {
    const results = this.model?.results ?? {};
    for (const [row, job] of [...this.pending]) {
      const outcome = results[job.file];
      if (!outcome) continue;
      this.pending.delete(row);
      this.outcomes.set(row, outcome);
      this.toasts.push(cx, `${job.label}: ${outcome.message}`, { kind: outcome.ok ? "success" : "error" });
      cx.timer.after(10_000, (cx) => {
        this.outcomes.delete(row);
        cx.notify();
      });
      cx.spawn(async () => hub.request("act", { app: "inbox", action: "forget_result", args: [job.file] }).catch(() => {}));
    }
  }

  /** A row's action: a choice asks which (the merge menu asks GitHub), a change asks first, the rest runs at once. */
  run(cx, row, act) {
    if (!act) return;
    if (act.call?.fn === "start") return this.openStart(cx, row, act);
    if (act.call?.fn === "start_open") return openStartDialog({ run: act.call.args?.[0] });
    if (act.label === "merge" && (row.kind === "pr" || row.kind === "review")) return this.openMerge(cx, row);
    if (act.choices?.length) {
      this.dialog = { kind: "pick", title: `${act.label[0].toUpperCase()}${act.label.slice(1)}`, description: row.name, choices: act.choices.map((c) => ({ label: c.label, run: (cx) => this.call(cx, c.call, { row }) })) };
    } else if (act.confirm && act.label === REMOVE && act.call?.fn === "close_space") {
      // A merged session's worktree goes with its space: the session ends first.
      this.dialog = { kind: "confirm", title: "Remove this worktree?", description: `${row.name}: ends the session in it, then deletes its folder; its branch too once git counts it merged.`, confirm: "remove", destructive: true, run: (cx) => this.call(cx, act.call, { armed: act.confirm, row }) };
    } else if (act.confirm && row.kind === "worktree" && act.call?.fn === "remove_worktree") {
      // Irreversible: the dialog says what goes, or what keeps it, and then offers nothing to run.
      const kept = (row.item?.blockers ?? []).length > 0;
      this.dialog = {
        kind: "confirm",
        title: kept ? "This worktree is kept" : "Remove this worktree?",
        description: row.item?.path ?? row.name,
        lines: this.cleanupLines([row]),
        confirm: kept ? null : "remove",
        destructive: true,
        run: (cx) => this.call(cx, act.call, { armed: act.confirm, row }),
      };
    } else if (act.confirm) {
      this.dialog = { kind: "confirm", title: `${act.label[0].toUpperCase()}${act.label.slice(1)}?`, description: row.name, confirm: act.label, destructive: /remove|stop|close/.test(act.label) || act.call?.fn === "start_cancel", run: (cx) => this.call(cx, act.call, { armed: act.confirm, row }) };
    } else cx.spawn(async (cx) => this.call(cx, act.call, { row }));
    cx.notify();
  }

  /** The picked rows' shared action: asked once for all of them, then run on each. */
  runShared(cx, label, key) {
    const rows = this.pickedRows();
    // A removal leaves the worktrees something keeps where they are, and says which and why; other actions run on all.
    const cleanup = label === REMOVE && rows.every((r) => r.kind === "worktree");
    const acts = rows.map((r) => [r, r.acts.find((a) => a.label === label && a.key === key)]).filter(([r, a]) => a && !(cleanup && (r.item?.blockers ?? []).length));
    if (cleanup) {
      const goes = acts.length;
      this.dialog = {
        kind: "confirm",
        title: goes ? `Remove ${goes} worktree${goes === 1 ? "" : "s"}?` : "Nothing to remove",
        description: goes === 1 ? "Deletes its folder; its branch too once git counts it merged." : goes ? "Deletes their folders; each branch too once git counts it merged." : "Every picked worktree is kept.",
        lines: this.cleanupLines(rows),
        confirm: goes ? "remove" : null,
        destructive: true,
        run: (cx) => (goes ? this.runActs(cx, label, acts) : null),
      };
      cx.notify();
      return;
    }
    if (!acts.length) return;
    const go = async (cx, choice) => {
      for (const [r, a] of acts) {
        const call = choice !== undefined ? a.choices[choice]?.call : a.call;
        await this.call(cx, call, { armed: a.confirm, row: r, quiet: true });
      }
      this.toasts.push(cx, `${label}: ${acts.length} sent`, { kind: "success" });
      this.picked.clear();
      cx.notify();
    };
    const what = this.describe(rows);
    const first = acts[0][1];
    if (first.choices?.length) this.dialog = { kind: "pick", title: label, description: what, choices: first.choices.map((c, i) => ({ label: c.label, run: (cx) => go(cx, i) })) };
    else this.dialog = { kind: "confirm", title: `${label} ${what}?`, description: rows.map((r) => r.name).slice(0, 5).join(" · "), confirm: label, run: (cx) => go(cx) };
    cx.notify();
  }

  /** Runs these rows' actions one after another, armed, then says how many went through and what refused the rest. */
  async runActs(cx, label, acts) {
    const refused = [];
    let done = 0;
    for (const [r, a] of acts) {
      const res = await this.call(cx, a.call, { armed: a.confirm, row: r, quiet: true });
      if (res && !res.error) done++;
      else refused.push(res?.error ?? `${r.name}: the hub did not answer`);
    }
    if (refused.length) this.toasts.push(cx, `${label}: ${done} done, ${refused.length} refused`, { kind: "error", description: refused.join("\n"), ms: 8000 });
    else this.toasts.push(cx, `${label}: ${done} done`, { kind: "success" });
    this.picked.clear();
    cx.notify();
  }

  pickedRows() {
    const seen = new Set();
    return this.all().filter((r) => this.picked.has(r.key) && !seen.has(r.key) && seen.add(r.key));
  }

  shared(rows) {
    if (!rows.length) return [];
    // A start opens the dialog on one row; it is never run for many at once.
    return rows[0].acts.filter((a) => a.call?.fn !== "start" && rows.every((r) => r.acts.some((b) => b.label === a.label && b.key === a.key)));
  }

  describe(rows) {
    const kinds = new Map();
    for (const r of rows) kinds.set(r.kind, (kinds.get(r.kind) ?? 0) + 1);
    return [...kinds].map(([kind, n]) => kindCount(kind, n)).join(", ");
  }

  pick(row) {
    if (!row || row.kind === "plain") return false;
    if (!this.picked.delete(row.key)) this.picked.add(row.key);
    return true;
  }

  pickAlike(row) {
    if (!row || row.kind === "plain") return;
    const keys = this.visible().map((v) => v.row).filter((r) => r.kind === row.kind).map((r) => r.key);
    if (keys.every((k) => this.picked.has(k))) keys.forEach((k) => this.picked.delete(k));
    else keys.forEach((k) => this.picked.add(k));
  }

  /** Enter: the main action, else what a click does (a PR's details are already beside it), else the fold. */
  primary(cx, row) {
    if (!row) return;
    const main = row.acts.find((a) => a.main);
    if (main) return this.run(cx, row, main);
    if (row.primary && row.primary.fn !== "details") return cx.spawn(async (cx) => this.call(cx, row.primary, { row }));
    if (row.children?.length) this.toggleFold(row);
  }

  regroup(cx) {
    this.group = this.group === "feature" ? "status" : "feature";
    this.subscribe(cx);
    cx.notify();
  }

  refresh(cx) {
    cx.spawn(async (cx) => this.call(cx, { fn: "request_refresh", args: [] }));
  }

  openMerge(cx, row) {
    this.dialog = { kind: "merge", row, step: null };
    this.detail("pr_merge", this.prArgs(row), row.key, cx);
    cx.notify();
  }

  mergeChoice(cx, row, choice) {
    const pr = row.item;
    const n = `#${pr.number}`;
    const base = this.details.get(`pr_merge ${row.key}`)?.value?.base ?? pr.base ?? "its base";
    const call = {
      merge: { fn: "merge", args: [pr, choice.method], question: `${choice.label}: ${n} into ${base} now?`, verb: "Merge" },
      enqueue: { fn: "merge", args: [pr], question: `Add ${n} to the merge queue of ${base}? It merges when its turn comes.`, verb: "Add to queue" },
      auto: { fn: "automerge", args: [pr, choice.method], question: `Turn on auto-merge for ${n}? It merges once checks and reviews allow.`, verb: "Turn on" },
      "auto-off": { fn: "automerge", args: [pr, "off"], question: `Turn off auto-merge for ${n}?`, verb: "Turn off" },
      dequeue: { fn: "dequeue", args: [pr], question: `Take ${n} out of the merge queue?`, verb: "Take out" },
    }[choice.do];
    if (!call) return;
    this.dialog = { kind: "confirm", title: call.question, description: pr.title, confirm: call.verb, run: (cx) => this.call(cx, call, { row }) };
    cx.notify();
  }

  /** Start work on the row: the Start work dialog, on the ticket's key or the PR's URL. */
  openStart(_cx, row) {
    openStartDialog(sourceOf(row));
  }

  openFile(cx) {
    this.dialog = { kind: "file" };
    this.issueTitle.set_value("");
    this.issueBody.set_value("");
    this.issueTitle.focus();
    cx.notify();
  }

  fileIssue(cx) {
    const title = this.issueTitle.value().trim();
    if (!title) return;
    const spec = { title, description: this.issueBody.value().trim(), team: this.issueTeam.value().trim() };
    this.closeDialog(cx);
    cx.spawn(async (cx) => this.call(cx, { fn: "file_issue", args: [spec] }));
  }

  closeDialog(cx) {
    this.dialog = null;
    this.handle.focus();
    cx.notify();
  }

  statusMenu(row) {
    const card = this.details.get(`ticket_card ${row.key}`)?.value;
    const names = card?.states?.length ? card.states.map((s) => s.name) : row.acts.find((a) => a.label === "status")?.choices.map((c) => c.label) ?? [];
    openMenu(names.map((name) => ({ label: name, icon: card?.state?.name === name ? "check" : undefined, command: `inbox:state:${row.key}:${name}` })));
  }

  menu(row) {
    if (!row) return;
    this.sel = row.path;
    const items = row.acts.map((a, i) => ({ label: a.label[0].toUpperCase() + a.label.slice(1), kbd: a.key, icon: ICON[a.label] ?? ICON[a.call?.fn], destructive: /remove|stop/.test(a.label), command: `inbox:act:${i}` }));
    if (row.kind !== "plain") items.push("separator", { label: this.picked.has(row.key) ? "Unpick" : "Pick", kbd: "v", command: "inbox:pick" }, { label: `Pick all ${KIND_NAME[row.kind]?.[1] ?? "alike"}`, kbd: "V", command: "inbox:alike" });
    if (row.children?.length) items.push({ label: this.isOpen(row) ? "Fold" : "Unfold", kbd: "space", command: "inbox:fold" });
    openMenu(items);
  }

  command(c, cx, key = null) {
    if (c === "focus" || c === "show:inbox") {
      this.shown = true;
      this.handle.focus();
    } else if (c.startsWith("show:") && this.shown) {
      // Leaving the inbox: what it shows now is what you saw.
      this.shown = false;
      if (this.model?.state === "ok") this.looked = new Map(this.all().map((r) => [r.key, signature(r)]));
      this.seenNow.clear();
    }
    const [scope, action, ...rest] = c.split(":");
    // A row's actions, picks and ticket states come from the menu that offered them, by its key: a window command only
    // folds a row, opens the issue form or refreshes.
    if (scope === "inbox" && (["fold", "file", "refresh"].includes(action) || take(c, key))) {
      const row = this.current();
      if (action === "act" && row) this.run(cx, row, row.acts[Number(rest[0])]);
      else if (action === "pick") this.pick(row);
      else if (action === "alike") this.pickAlike(row);
      else if (action === "fold") this.toggleFold(row);
      else if (action === "state") {
        const [id, ...name] = rest;
        this.setState(cx, id, name.join(":"));
      } else if (action === "file") this.openFile(cx);
      else if (action === "refresh") this.refresh(cx);
    }
    cx.notify();
  }

  /** Moves a ticket to another state of its tracker. */
  setState(cx, id, name) {
    cx.spawn(async (cx) => {
      await this.call(cx, { fn: "set_state", args: [{ id }, name] });
      this.forget(`ticket_card ${id}`);
    });
  }

  // -------------------------------------------------------------------------------------------------------------------
  // The command list (ctrl+p)

  paletteGroups(cx) {
    const q = words(this.query.value());
    const hit = (text) => q.every((w) => text.toLowerCase().includes(w));
    const own = [
      { id: "p-refresh", label: "Refresh the inbox", shortcut: "R", icon: "refresh-cw", run: (cx) => this.refresh(cx) },
      { id: "p-group", label: `Group work by ${this.group === "feature" ? "status" : "feature"}`, shortcut: "w", icon: "layers", run: (cx) => this.regroup(cx) },
      { id: "p-filter", label: "Filter rows", shortcut: "/", icon: "search", run: (cx) => this.startFilter(cx) },
      { id: "p-file", label: "File an issue", shortcut: "I", icon: "file-plus", run: (cx) => this.openFile(cx) },
    ];
    const acts = [];
    const gos = [];
    for (const row of this.all()) {
      row.acts.forEach((a, i) => acts.push({ id: `p-${row.path}-${i}`, label: `${a.label}  ${row.name}`, hint: row.section, shortcut: a.key, icon: ICON[a.label] ?? ICON[a.call?.fn], main: a.main, run: (cx) => this.run(cx, row, a) }));
      if (row.name && row.kind !== "plain") gos.push({ id: `p-go-${row.path}`, label: `Go to  ${row.name}`, hint: row.section, icon: "chevron-right", run: (cx) => this.goTo(row.key, cx) });
    }
    return [
      { heading: "Inbox", items: own.filter((i) => hit(i.label)) },
      { heading: "Actions", items: (q.length ? acts : acts.filter((a) => a.main)).filter((i) => hit(`${i.label} ${i.hint}`)).slice(0, 60) },
      { heading: "Go to", items: q.length ? gos.filter((i) => hit(i.label)).slice(0, 40) : [] },
    ];
  }

  openPalette(cx) {
    this.palette = { at: 0 };
    this.query.set_value("");
    this.query.focus();
    cx.notify();
  }

  closePalette(cx) {
    this.palette = null;
    this.handle.focus();
    cx.notify();
  }

  runPalette(cx, picked) {
    const all = this.paletteGroups(cx).flatMap((g) => g.items);
    const item = picked ?? all[this.palette?.at ?? 0];
    this.closePalette(cx);
    if (item) item.run(cx);
  }

  startFilter(cx) {
    this.filtering = true;
    this.search.focus();
    cx.notify();
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Keys: the TUI's (j k g G pages [ ] space enter / v V w R ctrl+p, each row action's own letter), and the dialogs'

  key(e, cx) {
    const k = e.keystroke;
    if (this.palette) {
      const n = this.paletteGroups(cx).flatMap((g) => g.items).length;
      if (k === "escape") this.closePalette(cx);
      else if (k === "down" || k === "ctrl-n") this.palette.at = Math.min(n - 1, this.palette.at + 1);
      else if (k === "up" || k === "ctrl-p") this.palette.at = Math.max(0, this.palette.at - 1);
      else return false;
      cx.notify();
      return true;
    }
    if (this.dialog) return this.dialogKey(k, cx);
    if (this.filtering) {
      if (k === "escape") {
        this.filtering = false;
        this.clearFilter();
        this.handle.focus();
        cx.notify();
        return true;
      }
      if (k === "down" || k === "up") {
        this.selectAt(this.selIndex() + (k === "down" ? 1 : -1));
        cx.notify();
        return true;
      }
      return false;
    }
    if (sourceKey(e, this.model?.sources, cx, this)) return true;
    if (holds(this, e)) return this.toasts.push(cx, MOVE_FIRST, { kind: "info" }), cx.notify(), true;
    const row = this.current();
    const picking = this.picked.size > 0;
    switch (k) {
      case "ctrl-p":
      case "cmd-shift-p":
      case "ctrl-shift-p":
        this.openPalette(cx);
        return true;
      case "j":
      case "down":
        this.selectAt(this.selIndex() + 1);
        break;
      case "k":
      case "up":
        this.selectAt(this.selIndex() - 1);
        break;
      case "pagedown":
      case "ctrl-d":
        this.selectAt(this.selIndex() + 12);
        break;
      case "pageup":
      case "ctrl-u":
        this.selectAt(this.selIndex() - 12);
        break;
      case "g":
      case "home":
        this.selectAt(0);
        break;
      case "shift-g":
      case "end":
        this.selectAt(this.visible().length - 1);
        break;
      case "[":
      case "]": {
        const vis = this.visible();
        const at = this.selIndex();
        const tops = vis.map((v, i) => [v, i]).filter(([v]) => v.depth === 0).map(([, i]) => i);
        const to = k === "]" ? tops.find((i) => i > at) : [...tops].reverse().find((i) => i < at);
        if (to !== undefined) this.selectAt(to);
        break;
      }
      case "/":
        this.startFilter(cx);
        break;
      case "escape":
        if (picking) this.picked.clear();
        else if (this.filter) this.clearFilter();
        else return false;
        break;
      case "space":
        this.toggleFold(row);
        break;
      case "enter":
        this.primary(cx, row);
        break;
      case "tab":
        this.showDetails = !this.showDetails;
        break;
      case "v":
        this.pick(row);
        break;
      case "shift-v":
        this.pickAlike(row);
        break;
      case "shift-f10":
        this.menu(row);
        break;
      default: {
        const letter = e.key?.length === 1 ? (k.startsWith("shift-") ? e.key.toUpperCase() : e.key) : null;
        if (letter && !k.includes("cmd-") && !k.includes("ctrl-") && !k.includes("alt-")) {
          if (picking) {
            const a = this.shared(this.pickedRows()).find((a) => a.key === letter);
            if (a) {
              this.runShared(cx, a.label, a.key);
              break;
            }
          } else {
            const a = row?.acts.find((a) => a.key === letter);
            if (a) {
              this.run(cx, row, a);
              break;
            }
          }
          if (letter === "w") this.regroup(cx);
          else if (letter === "R") this.refresh(cx);
          else if (letter === "I") this.openFile(cx);
          else return false;
          break;
        }
        return false;
      }
    }
    cx.notify();
    return true;
  }

  dialogKey(k, cx) {
    const d = this.dialog;
    if (k === "escape") {
      this.closeDialog(cx);
      return true;
    }
    if (d.kind === "file") return false;
    const choices = d.kind === "pick" ? d.choices : d.kind === "merge" ? this.mergeChoices(d.row) : [];
    if (/^[1-9]$/.test(k) && choices[Number(k) - 1]) {
      const c = choices[Number(k) - 1];
      if (d.kind === "merge") this.mergeChoice(cx, d.row, c);
      else {
        this.closeDialog(cx);
        cx.spawn(async (cx) => c.run(cx));
      }
      return true;
    }
    if (k === "enter") {
      if (d.kind === "confirm") {
        this.closeDialog(cx);
        cx.spawn(async (cx) => d.run(cx));
      }
      return true;
    }
    return true;
  }

  mergeChoices(row) {
    const got = this.details.get(`pr_merge ${row.key}`);
    if (got?.value?.choices) return got.value.choices;
    if (got?.error || got?.value?.error) return (row.acts.find((a) => a.label === "merge")?.choices ?? []).map((c) => ({ do: "merge", method: c.call.args[1], label: c.label[0].toUpperCase() + c.label.slice(1) }));
    return [];
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Drawing: pieces

  tone(t, k) {
    return { bad: k.destructive, warn: k.warning, good: k.success, dim: k.mutedFg, accent: k.ring }[t] ?? null;
  }

  /** A line of spans, cut at the edge, or wrapped (`wrap`, the details panel). */
  spans(spans, k, { size = TEXT.base, grow = false, wrap = false } = {}) {
    return h_flex()
      .when(grow, (e) => e.flex_1())
      .min_w(0)
      .gap(6)
      .items_center()
      .when(!wrap, (e) => e.overflow_hidden().whitespace_nowrap())
      .when(wrap, (e) => e.items_start())
      .text_size(size)
      .children(
        (spans ?? []).map((s) =>
          s.icon
            ? Icon(s.icon, { size: 14, color: this.tone(s.tone, k) ?? k.mutedFg })
            : div()
                .when(!wrap, (e) => e.flex_none())
                .when(wrap, (e) => e.flex_shrink(1).min_w(0))
                .text_color(this.tone(s.tone, k) ?? k.foreground)
                .when(Boolean(s.bold), (e) => e.font_semibold())
                .child(s.text),
        ),
      );
  }

  progress(row, k) {
    const job = row.status && this.pending.get(row.status);
    if (job) return h_flex().gap(6).items_center().flex_none().child(Spinner({ size: 12, color: k.warning })).child(div().text_size(TEXT.xs).text_color(k.warning).child(job.working));
    const out = row.status && this.outcomes.get(row.status);
    if (out) return Chip(out.message, { color: out.ok ? k.success : k.destructive, icon: out.ok ? "check" : "x" });
    return null;
  }

  readyChip(row, k) {
    const ready = (this.model?.prs ?? []).find((p) => p.url === row.key)?.ready;
    const exact = this.details.get(`pr_merge ${row.key}`)?.value?.ready;
    const r = exact ?? ready;
    if (!r) return null;
    const icon = { ready: "git-merge", blocked: "circle-x", waiting: "hourglass", draft: "git-pull-request-draft", queued: "layers", merged: "git-merge" }[r.state] ?? "circle";
    return Chip(r.text.replace(/ · you can't merge.*$/, ""), { color: this.tone(r.tone, k) ?? k.mutedFg, icon });
  }

  timeChip(id, k) {
    const week = this.agents?.tickets?.find((t) => t.key === id)?.week ?? (this.model?.tickets ?? []).find((t) => t.id === id)?.secs;
    const text = secsText(week);
    return text ? Chip(text, { color: k.info, icon: "timer", id: `time-${id}`, tooltip: "Agents' time on this ticket this week" }) : null;
  }

  rowActions(row, k, cx) {
    return row.acts.slice(0, 3).map((a, i) =>
      Button(`ra-${row.path}-${i}`, {
        icon: ICON[a.label] ?? ICON[a.call?.fn] ?? "chevron-right",
        variant: "ghost",
        size: "icon-sm",
        tooltip: `${a.label}${a.key ? `  ${a.key}` : ""}`,
        onClick: (_e, cx) => {
          cx.stop_propagation();
          this.select(row);
          this.run(cx, row, a);
        },
      }),
    );
  }

  /** A PR's hover card: GitHub's facts, fetched when the pointer rests on the row. */
  prCard(row, k, cx) {
    const got = this.hover.is(`row-${row.path}`) ? this.detail("pr_merge", this.prArgs(row), row.key, cx) : this.details.get(`pr_merge ${row.key}`);
    const it = row.item ?? {};
    const card = got?.value?.card;
    const head = v_flex()
      .gap(4)
      .child(h_flex().gap(6).items_center().child(Mono(`${it.repo}#${it.number}`)).child(div().flex_1()).child(Avatar(it.authorName || it.author || "?", { size: 18 })))
      .child(div().text_size(TEXT.base).font_semibold().child(it.title ?? ""));
    if (!card) return head.child(got?.error ? div().text_size(TEXT.sm).text_color(k.mutedFg).child(got.error) : v_flex().gap(6).child(Skeleton({ w: 260 })).child(Skeleton({ w: 200 })));
    return head
      .child(h_flex().gap(6).flex_wrap().child(Mono(`+${card.additions}`, { color: k.success })).child(Mono(`−${card.deletions}`, { color: k.destructive })).child(Mono(`${card.files} files`)).children((card.labels ?? []).map((l) => Chip(l.name, { color: l.color ? `#${l.color}` : undefined }))))
      .when(Boolean(card.body), (e) => e.child(div().text_size(TEXT.sm).text_color(k.mutedFg).child(card.body.slice(0, 280))))
      .child(this.readyLine(got.value.ready, k));
  }

  readyLine(r, k) {
    const c = this.tone(r?.tone, k) ?? k.mutedFg;
    return h_flex().gap(6).items_center().child(div().size(8).rounded(4).bg(c)).child(div().text_size(TEXT.sm).text_color(c).child(r?.text ?? ""));
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Drawing: rows

  rowEl(v, k, cx) {
    const { row, depth, context } = v;
    const id = `row-${row.path}`;
    const selected = row.path === this.sel;
    const flash = this.flashes.of(row.key);
    const picked = this.picked.has(row.key);
    const indent = depth * 18;
    const hasKids = Boolean(row.children?.length);
    const open = this.filter.trim() ? this.unfolded.has(row.path) || (row.children ?? []).length > 0 : this.isOpen(row);
    const chevron = hasKids
      ? div()
          .id(`fold-${row.path}`)
          .w(16)
          .flex_none()
          .cursor_pointer()
          .on_click((_e, cx) => {
            cx.stop_propagation();
            this.toggleFold(row);
            cx.notify();
          })
          .child(Icon(open ? "chevron-down" : "chevron-right", { size: 14, color: k.mutedFg }))
      : div().w(16).flex_none();
    const height = this.height(v);
    let el = h_flex()
      .id(id)
      .h(height)
      .pl(8 + indent)
      .pr(8)
      .gap(8)
      .items_center()
      .rounded(RADIUS.md)
      .relative()
      .cursor_pointer()
      .when(depth === 0, (e) => e.items_end().pb(8).rounded(0).when(v !== this.firstHeading, (e) => e.border_t_1().border_color(k.border)))
      .when(selected && depth > 0, (e) => e.bg(k.selected))
      .when(selected && depth === 0, (e) => e.text_color(k.ring))
      .when(!selected && depth > 0, (e) => e.hover((s) => s.bg(k.accent)))
      .when(picked, (e) => e.border_1().border_color(k.ring).bg(alpha(k.ring, selected ? 0.16 : 0.08)))
      .when(Boolean(context), (e) => e.opacity(0.55));
    if (flash) el = el.child(div().id(`${id}-flash`).absolute().inset_0().rounded(RADIUS.md).bg(alpha(flash.color ?? k.ring, 0.28)).opacity(flash.on ? 1 : 0).transition("opacity", { duration: 1600, easing: "ease-out" }));
    el = el.child(chevron);
    if (this.marked(row)) el = el.child(div().id(`${id}-mark`).size(6).flex_none().rounded(3).bg(k.ring).tooltip("Changed since you last looked"));
    el = el.child(this.body(v, k, cx));
    const prog = this.progress(row, k);
    if (prog) el = el.child(prog);
    if (this.hover.is(id) || selected) el = el.child(h_flex().gap(2).flex_none().children(this.rowActions(row, k, cx)));
    el = this.hover.track(el, id);
    el = el
      .on_click((e, cx) => {
        this.select(row);
        this.handle.focus();
        if (e.click_count > 1) this.primary(cx, row);
        else if (hasKids && (row.kind === "plain" || depth === 0)) this.toggleFold(row);
        cx.notify();
      })
      .on_mouse_down("right", (_e, cx) => {
        this.select(row);
        this.menu(row);
        cx.notify();
      });
    if (row.kind === "pr" || row.kind === "review") return HoverCard(`card-${row.path}`, el, this.prCard(row, k, cx), { width: 360, openDelay: 650 });
    return el;
  }

  height({ row, depth }) {
    if (depth === 0) return H.heading;
    if (row.kind === "pr" || row.kind === "review") return H.pr;
    if (row.kind === "ticket") return H.ticket;
    if (row.kind === "plain") return row.children?.length ? H.group : H.line;
    return H.text;
  }

  body(v, k, cx) {
    const { row, depth } = v;
    if (depth === 0) {
      const count = row.children?.length ?? 0;
      return h_flex()
        .flex_1()
        .min_w(0)
        .gap(8)
        .items_center()
        .child(Icon(row.icon ?? "circle", { size: 15, color: row.key === "alerts" ? k.warning : k.foreground }))
        .child(div().flex_none().text_size(TEXT.base).font_semibold().child(row.title ?? row.name))
        .child(div().flex_1().min_w(0).truncate().text_size(TEXT.xs).text_color(k.mutedFg).child(/^\d+$/.test(row.extra ?? "") ? "" : row.extra ?? ""))
        .when(row.key === "today", (e) =>
          e.child(Button(`dismiss-${row.path}`, { label: "Dismiss", variant: "ghost", size: "sm", kbd: "x", onClick: (_e, cx) => (cx.stop_propagation(), this.run(cx, row, row.acts[0])) })),
        )
        .when(row.key !== "today", (e) => e.child(CountPill(count, { on: count > 0 })));
    }
    if (row.cells && (row.kind === "pr" || row.kind === "review")) return this.prBody(row, k);
    if (row.cells && row.kind === "ticket") return this.ticketBody(row, k);
    if (row.kind === "plain") return this.spans(row.text, k, { size: TEXT.sm, grow: true });
    return this.spans(row.text, k, { grow: true });
  }

  prBody(row, k) {
    const c = row.cells;
    const it = row.item ?? {};
    const lead = h_flex().gap(4).flex_none().children(c.lead.map((l) => Icon(l.icon, { size: 14, color: this.tone(l.tone, k) ?? k.mutedFg })));
    const who = it.authorName || it.author;
    let trail = null;
    if (row.kind === "review" && who) trail = div().flex_none().max_w(160).truncate().text_size(TEXT.sm).text_color(personColor(who)).child(who);
    else if (row.kind === "pr") trail = this.readyChip(row, k) ?? (c.notes ? div().flex_none().text_size(TEXT.xs).text_color(this.tone(c.notes_tone, k) ?? k.mutedFg).child(c.notes) : null);
    return h_flex()
      .flex_1()
      .min_w(0)
      .gap(10)
      .items_center()
      .child(lead)
      .child(this.refLink(row, c.ref, k))
      .child(div().flex_1().min_w(0).truncate().text_color(c.title_tone === "dim" ? k.mutedFg : k.foreground).child(c.title))
      .when(row.kind === "review" && Boolean(it.isDirect), (e) => e.child(div().id(`you-${row.path}`).flex_none().tooltip("Asked of you").child(Icon("user", { size: 13, color: k.warning }))))
      .when(Boolean(trail), (e) => e.child(trail))
      .child(div().w(36).flex_none().text_right().text_size(TEXT.xs).text_color(k.mutedFg).child(c.age ?? ""));
  }

  /** A PR's or ticket's reference as a link: a click opens it in the browser. */
  refLink(row, text, k, { color } = {}) {
    const url = row.item?.url ?? (row.kind === "ticket" ? (this.model?.tickets ?? []).find((t) => t.id === row.key)?.url : null);
    const el = Mono(text, { size: TEXT.sm, color: color ?? k.mutedFg });
    if (!url) return el;
    return div()
      .id(`ref-${row.path}`)
      .flex_none()
      .cursor_pointer()
      .hover((s) => s.underline().text_color(k.foreground))
      .tooltip(`Open ${url}`)
      .on_click((_e, cx) => {
        cx.stop_propagation();
        this.select(row);
        cx.spawn(async (cx) => this.call(cx, { fn: "open_url", args: [url] }, { quiet: true }));
      })
      .child(el);
  }

  ticketBody(row, k) {
    const c = row.cells;
    const [id, ...status] = c.ref.split(/\s+/);
    const statusText = status.join(" ");
    const lead = c.lead[0];
    const t = (this.model?.tickets ?? []).find((x) => x.id === row.key);
    return h_flex()
      .flex_1()
      .min_w(0)
      .gap(10)
      .items_center()
      .child(Icon(lead?.icon ?? "circle", { size: 15, color: this.tone(lead?.tone, k) ?? k.mutedFg }))
      .child(this.refLink(row, id, k, { color: k.foreground }))
      .child(div().flex_1().min_w(0).truncate().child(c.title))
      .when(Boolean(statusText), (e) => e.child(Badge(statusText, lead?.tone === "warn" ? "warning" : "outline")))
      .when(Boolean(this.timeChip(row.key, k)), (e) => e.child(this.timeChip(row.key, k)))
      .when(Boolean(t?.cost), (e) => e.child(h_flex().id(`cost-${row.key}`).tooltip("Agent cost, estimated from the sessions' transcripts").child(Mono(`~$${t.cost.toFixed(2)} est.`))));
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Drawing: the details beside the list

  panel(k, cx, { narrow }) {
    const rows = this.pickedRows();
    let title;
    let description;
    let children = [];
    let footer = null;
    if (rows.length) {
      title = `${this.describe(rows)} picked`;
      description = "Their shared actions run on each";
      const shared = this.shared(rows);
      children = [
        v_flex().gap(4).children(rows.slice(0, 8).map((r) => div().truncate().text_size(TEXT.sm).text_color(k.mutedFg).child(r.name))),
        rows.length > 8 ? div().text_size(TEXT.sm).text_color(k.dim).child(`and ${rows.length - 8} more`) : null,
        shared.length ? null : div().text_size(TEXT.sm).text_color(k.mutedFg).child("No action is shared by all of them."),
      ].filter(Boolean);
      footer = this.buttons(shared.map((a) => ({ ...a, run: (cx) => this.runShared(cx, a.label, a.key) })), k, "shared").child(Button("unpick", { label: "Drop picks", variant: "ghost", size: "sm", kbd: "esc", onClick: (_e, cx) => (this.picked.clear(), cx.notify()) }));
    } else {
      const row = this.current();
      if (!row) return null;
      title = row.cells ? `${row.cells.ref.split(/\s+/)[0]}  ${row.cells.title}` : row.title ?? row.name;
      description = row.section || null;
      if (row.kind === "pr" || row.kind === "review") children = this.prPanel(row, k, cx);
      else if (row.kind === "ticket") children = this.ticketPanel(row, k, cx);
      else if (row.kind === "plain" && row.children?.length) children = [this.childList(row, k)];
      else children = [this.infoBlock(row, k)];
      footer = row.acts.length ? this.buttons(row.acts.map((a) => ({ ...a, run: (cx) => this.run(cx, row, a) })), k, "row") : null;
    }
    const body = v_flex().id("inbox-panel-body").flex_1().min_h(0).p(16).gap(14).overflow_y_scrollbar().children(children);
    return v_flex()
      .id("inbox-panel")
      .when(!narrow, (e) => e.w(400).h_full().border_l_1())
      .when(narrow, (e) => e.w_full().h(300).border_t_1())
      .flex_none()
      .border_color(k.border)
      .bg(k.background)
      .child(
        v_flex()
          .px(16)
          .py(12)
          .gap(2)
          .flex_none()
          .border_b_1()
          .border_color(k.border)
          .child(div().truncate().text_size(TEXT.base).font_semibold().child(title ?? ""))
          .when(Boolean(description), (e) => e.child(div().truncate().text_size(TEXT.xs).text_color(k.mutedFg).child(description))),
      )
      .child(body)
      .when(Boolean(footer), (e) => e.child(h_flex().p(12).gap(6).flex_wrap().flex_none().border_t_1().border_color(k.border).child(footer)));
  }

  buttons(acts, k, id) {
    return h_flex()
      .gap(6)
      .flex_wrap()
      .children(acts.map((a, i) => Button(`${id}-act-${i}`, { label: a.label[0].toUpperCase() + a.label.slice(1), icon: ICON[a.label] ?? ICON[a.call?.fn], kbd: a.key, size: "sm", variant: a.main ? "default" : "outline", onClick: (_e, cx) => a.run(cx) })));
  }

  /** A heading's or group's rows, to jump to. */
  childList(row, k) {
    const kids = row.children.filter((r) => r.kind !== "plain" || r.children?.length);
    if (!kids.length) return div().text_size(TEXT.sm).text_color(k.mutedFg).child("Nothing here.");
    return v_flex().gap(2).children(
      kids.slice(0, 30).map((r) =>
        h_flex()
          .id(`kid-${r.path}`)
          .h(28)
          .px(6)
          .gap(8)
          .items_center()
          .rounded(RADIUS.md)
          .cursor_pointer()
          .hover((s) => s.bg(k.accent))
          .on_click((_e, cx) => (this.goTo(r.key, cx), cx.notify()))
          .child(r.cells ? h_flex().gap(6).flex_1().min_w(0).items_center().child(Mono(r.cells.ref.split(/\s+/)[0])).child(div().flex_1().min_w(0).truncate().text_size(TEXT.sm).child(r.cells.title)) : this.spans(r.text, k, { size: TEXT.sm, grow: true }))
          .when(Boolean(r.children?.length) && r.kind === "plain", (e) => e.child(CountPill(r.children.length))),
      ),
    );
  }

  infoBlock(row, k) {
    return v_flex().gap(6).children((row.info ?? []).map((line) => this.spans(line, k, { size: TEXT.sm, wrap: true })));
  }

  facts(pairs, k) {
    return v_flex().gap(8).children(
      pairs
        .filter(([, v]) => v !== null && v !== undefined && v !== "")
        .map(([label, value]) => h_flex().gap(12).items_center().child(div().w(84).flex_none().text_size(TEXT.xs).text_color(k.mutedFg).child(label)).child(typeof value === "string" ? div().flex_1().min_w(0).truncate().text_size(TEXT.sm).child(value) : h_flex().flex_1().min_w(0).gap(6).flex_wrap().child(value))),
    );
  }

  section(label, children, k) {
    return v_flex().gap(8).child(Overline(label)).children(children);
  }

  prPanel(row, k, cx) {
    const it = row.item ?? {};
    const got = this.detail("pr_merge", this.prArgs(row), row.key, cx);
    const d = got.value && !got.value.error ? got.value : null;
    const failing = it.ci === "FAILURE" || it.ci === "ERROR";
    const threads = this.detail("review_threads", this.prArgs(row), row.key, cx);
    const out = [];
    const ready = d?.ready ?? (this.model?.prs ?? []).find((p) => p.url === row.key)?.ready;
    if (row.kind === "pr" && ready) {
      const c = this.tone(ready.tone, k) ?? k.mutedFg;
      const canMerge = (d?.choices ?? []).some((x) => x.do === "merge" || x.do === "enqueue");
      out.push(
        v_flex()
          .gap(10)
          .p(12)
          .rounded(RADIUS.lg)
          .border_1()
          .border_color(alpha(c, 0.45))
          .bg(alpha(c, 0.08))
          .child(h_flex().gap(8).items_center().child(Icon(ready.state === "ready" ? "git-merge" : ready.state === "blocked" ? "circle-x" : "hourglass", { size: 15, color: c })).child(div().flex_1().text_size(TEXT.sm).font_medium().text_color(c).child(ready.text)).when(Boolean(got.loading), (e) => e.child(Spinner({ size: 12, color: k.mutedFg }))))
          .when(!d && Boolean(got.error), (e) => e.child(div().text_size(TEXT.xs).text_color(k.mutedFg).child(`GitHub: ${got.error ?? got.value?.error}`)))
          .when(Boolean(d?.why) && !canMerge, (e) => e.child(div().text_size(TEXT.xs).text_color(k.mutedFg).child(d.why)))
          .child(
            h_flex()
              .gap(6)
              .flex_wrap()
              .child(canMerge ? ToneButton("panel-merge", { label: d.choices[0].do === "enqueue" ? "Add to merge queue" : "Merge…", tone: k.success, kbd: "M", icon: "git-merge", onClick: (_e, cx) => this.openMerge(cx, row) }) : Button("panel-merge", { label: "Merge…", icon: "git-merge", size: "sm", variant: "outline", kbd: "M", onClick: (_e, cx) => this.openMerge(cx, row) }))
              .when(Boolean(d?.auto), (e) => e.child(Chip(`auto-merge · ${String(d.auto).toLowerCase()}`, { color: k.info, icon: "zap" }))),
          ),
      );
    }
    const card = d?.card;
    out.push(
      this.facts(
        [
          ["Branch", it.branch ? h_flex().gap(4).items_center().child(Mono(it.branch, { color: k.foreground })).child(Icon("arrow-up", { size: 12, color: k.dim })).child(Mono(it.base ?? "")) : null],
          ["Author", row.kind === "review" ? h_flex().gap(6).items_center().child(Avatar(it.authorName || it.author || "?", { size: 18 })).child(div().text_size(TEXT.sm).child(it.authorName || it.author || "")) : null],
          ["Changes", card ? h_flex().gap(6).child(Mono(`+${card.additions}`, { color: k.success })).child(Mono(`−${card.deletions}`, { color: k.destructive })).child(Mono(`${card.files} files`)) : null],
          ["Checks", card ? h_flex().w_full().gap(8).items_center().child(div().flex_1().child(SegBar("checks", [{ n: card.checks.pass, color: k.success }, { n: card.checks.fail, color: k.destructive }, { n: card.checks.pending, color: k.warning }, { n: card.checks.skip, color: k.border }]))).child(Mono(`${card.checks.pass}/${card.checks.pass + card.checks.fail + card.checks.pending}`)) : null],
          ["Reviews", card?.reviewers?.length ? h_flex().gap(4).children(card.reviewers.slice(0, 6).map((r) => h_flex().id(`rv-${r.login}`).gap(4).items_center().tooltip(`${r.login}: ${String(r.state).toLowerCase().replace("_", " ")}`).child(Avatar(r.login, { size: 20 })).child(Icon(r.state === "APPROVED" ? "check" : r.state === "CHANGES_REQUESTED" ? "message-square" : "clock", { size: 12, color: r.state === "APPROVED" ? k.success : r.state === "CHANGES_REQUESTED" ? k.destructive : k.mutedFg })))) : null],
          ["Labels", card?.labels?.length ? h_flex().gap(4).flex_wrap().children(card.labels.map((l) => Chip(l.name, { color: l.color ? `#${l.color}` : undefined }))) : null],
          ["Updated", it.updatedAt ? (row.cells?.age ? `${row.cells.age} ago` : "") : null],
        ],
        k,
      ),
    );
    const t = threads.value?.threads ?? [];
    if (t.length) out.push(this.section(`${t.length} unresolved thread${t.length === 1 ? "" : "s"}`, t.slice(0, 6).map((th) => v_flex().gap(2).p(8).rounded(RADIUS.md).bg(k.muted).child(h_flex().gap(6).items_center().child(Avatar(th.author ?? "?", { size: 16 })).child(div().text_size(TEXT.xs).font_medium().child(th.author ?? "")).child(div().flex_1()).child(Mono(`${th.path}${th.line ? `:${th.line}` : ""}`))).child(div().text_size(TEXT.sm).text_color(k.foreground).child(String(th.body ?? "").split("\n").find((l) => l.trim()) ?? ""))), k));
    else if (threads.loading) out.push(Skeleton({ w: 220 }));
    if (failing) {
      const tests = this.detail("failed_tests", this.prArgs(row), row.key, cx).value;
      const log = this.detail("ci_log", this.prArgs(row), row.key, cx).value;
      const names = (tests?.tests ?? []).map((x) => (typeof x === "string" ? x : x.name ?? x.title ?? ""));
      if (names.length) out.push(this.section(`${names.length} failing test${names.length === 1 ? "" : "s"}`, names.slice(0, 5).map((n) => h_flex().gap(6).items_center().child(Icon("circle-x", { size: 12, color: k.destructive })).child(div().truncate().text_size(TEXT.sm).child(n))), k));
      const lines = log?.lines ?? [];
      if (lines.length || log?.message)
        out.push(this.section("Failing job's log", [v_flex().p(8).rounded(RADIUS.md).bg(k.muted).children((lines.length ? lines.slice(-6) : [log.message]).map((l) => div().truncate().font_family("JetBrains Mono").text_size(TEXT.xs).text_color(k.mutedFg).child(String(l).replace(/\x1b\[[0-9;]*m/g, ""))))], k));
    }
    if (card?.body) out.push(this.section("Description", [div().text_size(TEXT.sm).text_color(k.mutedFg).child(card.body.slice(0, 600))], k));
    out.push(this.section("From the inbox", [this.infoBlock(row, k)], k));
    return out;
  }

  ticketPanel(row, k, cx) {
    const t = (this.model?.tickets ?? []).find((x) => x.id === row.key) ?? {};
    const got = this.detail("ticket_card", { id: row.key }, row.key, cx);
    const card = got.value && !got.value.error ? got.value : null;
    const states = card?.states ?? [];
    const out = [];
    out.push(
      this.facts(
        [
          ["Status", h_flex().gap(6).items_center().child(Badge(card?.state?.name ?? t.status ?? "", "outline", { id: "status-badge", onClick: () => this.statusMenu(row), tooltip: "Change the status  i" })).child(Button("status-menu", { icon: "chevron-down", variant: "ghost", size: "icon-sm", tooltip: "Change the status  i", onClick: () => this.statusMenu(row) }))],
          ["Project", t.project ?? null],
          ["Assignee", card ? (card.assignee ? h_flex().gap(6).items_center().child(Avatar(card.assignee, { size: 18 })).child(div().text_size(TEXT.sm).child(card.mine ? `${card.assignee} (you)` : card.assignee)) : Button("assign-me", { label: "Assign me", icon: "user-plus", size: "sm", variant: "outline", onClick: (_e, cx) => cx.spawn(async (cx) => (await this.call(cx, { fn: "assign", args: [{ id: row.key }, "me"] }), this.forget(`ticket_card ${row.key}`))) })) : null],
          ["Priority", card?.priority && card.priority !== "No priority" ? card.priority : null],
          ["Branch", card?.branch ? Mono(card.branch, { color: k.foreground }) : null],
          ["Time", this.timeChip(row.key, k)],
          ["Agent cost", t.cost ? Mono(`~$${t.cost.toFixed(2)} estimated`, { color: k.foreground }) : null],
          ["Labels", card?.labels?.length ? h_flex().gap(4).flex_wrap().children(card.labels.map((l) => Chip(l.name, { color: l.color }))) : null],
        ],
        k,
      ),
    );
    if (states.length) out.push(this.section("Move to", [Pills("ticket-states", states.map((s) => [s.name, s.name]), card.state?.name, (name, cx) => (this.setState(cx, row.key, name), cx.notify()))], k));
    if (got.error || got.value?.error) out.push(div().text_size(TEXT.xs).text_color(k.dim).child(got.error ?? got.value.error));
    if (card?.description) out.push(this.section("Description", [div().text_size(TEXT.sm).text_color(k.mutedFg).child(card.description.slice(0, 700))], k));
    const prs = (row.children ?? []).filter((r) => r.kind === "pr");
    if (prs.length) out.push(this.section(`${prs.length} PR${prs.length === 1 ? "" : "s"}`, prs.map((p) => h_flex().id(`tpr-${p.path}`).gap(8).items_center().p(6).rounded(RADIUS.md).cursor_pointer().hover((s) => s.bg(k.accent)).on_click((_e, cx) => (this.goTo(p.key, cx), cx.notify())).children(p.cells.lead.map((l) => Icon(l.icon, { size: 13, color: this.tone(l.tone, k) ?? k.mutedFg }))).child(Mono(p.cells.ref)).child(div().flex_1().min_w(0).truncate().text_size(TEXT.sm).child(p.cells.title))), k));
    out.push(this.section("From the inbox", [this.infoBlock(row, k)], k));
    return out;
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Drawing: the dialogs

  dialogEl(k, cx) {
    const d = this.dialog;
    let title = d.title;
    let description = d.description;
    let body = null;
    // Cockpit Chat's dialogs draw no keys.
    const kbd = (key) => (shared("layout") === "cockpit-chat" ? undefined : key);
    let actions = [Button("dlg-cancel", { label: d.kind === "confirm" && !d.confirm && d.lines ? "Close" : "Cancel", variant: "outline", kbd: kbd("esc"), onClick: (_e, cx) => this.closeDialog(cx) })];
    const choiceList = (choices, onPick) =>
      v_flex().gap(4).children(
        choices.map((c, i) =>
          h_flex()
            .id(`dlg-choice-${i}`)
            .h(36)
            .px(10)
            .gap(10)
            .items_center()
            .rounded(RADIUS.md)
            .border_1()
            .border_color(k.border)
            .cursor_pointer()
            .hover((s) => s.bg(k.accent))
            .on_click((_e, cx) => onPick(c, cx))
            .child(ChoiceKey(i + 1))
            .child(div().flex_1().text_size(TEXT.base).child(c.label)),
        ),
      );
    if (d.kind === "confirm" && d.lines?.length) {
      body = v_flex().gap(4).children(d.lines.map((l, i) => div().id(`dlg-line-${i}`).text_size(TEXT.sm).text_color(l.tone ? k[l.tone] : k.foreground).child(l.text)));
    }
    if (d.kind === "confirm" && !d.confirm && d.lines) {
      // Nothing to run: the lines say why.
    } else if (d.kind === "confirm") {
      actions.push(Button("dlg-ok", { label: d.confirm ? d.confirm[0].toUpperCase() + d.confirm.slice(1) : "Continue", variant: d.destructive ? "destructive" : "default", kbd: kbd("⏎"), onClick: (_e, cx) => (this.closeDialog(cx), cx.spawn(async (cx) => d.run(cx))) }));
    } else if (d.kind === "pick") {
      body = choiceList(d.choices, (c, cx) => (this.closeDialog(cx), cx.spawn(async (cx) => c.run(cx))));
    } else if (d.kind === "merge") {
      const it = d.row.item;
      const got = this.details.get(`pr_merge ${d.row.key}`);
      title = `Merge ${it.repo}#${it.number}`;
      description = it.title;
      const choices = this.mergeChoices(d.row);
      body = v_flex()
        .gap(12)
        .child(got?.value?.ready ? this.readyLine(got.value.ready, k) : got?.loading ? h_flex().gap(8).items_center().child(Spinner({ size: 12 })).child(div().text_size(TEXT.sm).text_color(k.mutedFg).child("Asking GitHub whether it can merge…")) : div().text_size(TEXT.sm).text_color(k.mutedFg).child(got?.error ? `GitHub did not say (${got.error}): these are the usual methods` : ""))
        .when(choices.length > 0, (e) => e.child(choiceList(choices, (c, cx) => this.mergeChoice(cx, d.row, c))))
        .when(!choices.length && Boolean(got?.value?.why), (e) => e.child(div().text_size(TEXT.sm).text_color(k.mutedFg).child(got.value.why)));
    } else if (d.kind === "file") {
      title = "File an issue";
      description = "A new issue, assigned to you";
      body = v_flex().gap(8).child(TextField(this.issueTitle)).child(TextField(this.issueBody)).child(TextField(this.issueTeam));
      actions.push(Button("dlg-file", { label: "File it", icon: "file-plus", kbd: "⏎", onClick: (_e, cx) => this.fileIssue(cx) }));
    }
    return div()
      .id("inbox-dialog")
      .absolute()
      .inset_0()
      .bg("#00000066")
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .child(
        v_flex()
          .size_full()
          .items_center()
          .justify_center()
          .child(
            v_flex()
              .id("inbox-dialog-card")
              .w(460)
              .p(20)
              .gap(14)
              .rounded(RADIUS.lg)
              .border_1()
              .border_color(k.border)
              .bg(k.popover)
              .shadow_lg()
              .child(v_flex().gap(4).child(div().text_size(TEXT.lg).font_semibold().child(title ?? "")).when(Boolean(description), (e) => e.child(div().text_size(TEXT.sm).text_color(k.mutedFg).child(description))))
              .when(Boolean(body), (e) => e.child(body))
              .child(h_flex().justify_end().gap(8).children(actions)),
          ),
      );
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Drawing: the page

  /** The feed's error lines, the same one said twice (by the hub and the plugin) once. */
  errorsEl(errors, k) {
    const seen = new Set();
    const lines = errors.filter((x) => {
      const key = x.toLowerCase().replace(/[^a-z0-9]/g, "");
      return !seen.has(key) && seen.add(key);
    });
    return v_flex().mx(24).mt(12).px(12).py(8).gap(2).flex_none().rounded(RADIUS.md).bg(alpha(k.destructive, 0.1)).children(lines.map((x) => h_flex().gap(8).items_center().child(Icon("triangle-alert", { size: 13, color: k.destructive })).child(div().truncate().text_size(TEXT.sm).text_color(k.destructive).child(x))));
  }

  list(k, cx) {
    const m = this.model;
    if (!m) {
      if (this.status.startsWith("error")) return HubDownBody("inbox-hub-down-body", this, this.status, k);
      return v_flex().p(16).gap(12).children([0, 1, 2, 3, 4, 5].map((i) => h_flex().gap(10).items_center().child(Skeleton({ w: 16, h: 16, radius: RADIUS.sm })).child(Skeleton({ w: 200 + ((i * 89) % 240) }))));
    }
    if (m.state !== "ok") {
      // Another version's cache is read once this version's own hub writes it again.
      const other = m.state === "other_version";
      const title = m.state === "empty" ? "No inbox yet" : other ? "Written by another version of cockpit" : "Not readable yet";
      const description = other ? "This version reads it once its own hub writes it: after an update, or once the running hub restarts." : m.message;
      const refresh = Button("empty-refresh", { label: "Refresh", icon: "refresh-cw", kbd: "R", onClick: (_e, cx) => this.refresh(cx) });
      return Empty({ icon: other ? "circle-help" : "inbox", title, description, action: other ? undefined : refresh });
    }
    const vis = this.visible();
    if (this.filter.trim() && !vis.length) return Empty({ icon: "search", title: "No row matches", description: `Nothing has every word of “${this.filter}”.` });
    const at = vis.findIndex((v) => v.row.path === this.sel);
    // Rows are built only when the scroller draws them: a getter per row.
    const self = this;
    this.firstHeading = vis.find((v) => v.depth === 0);
    const rows = vis.map((v) => ({ height: this.height(v), get el() { return self.rowEl(v, k, cx); } }));
    return this.scroller.view("inbox-rows", rows, at);
  }

  render(cx) {
    const k = tokens();
    const m = this.model;
    const narrow = (this.width ?? 1200) < 980;
    const changed = m?.state === "ok" ? this.changedCount() : 0;
    const parts = [];
    if (m?.updated) parts.push(`updated ${m.updated}`);
    if (changed) parts.push(`${changed} changed since you looked`);
    const root = v_flex()
      .id("inbox")
      .track_focus(this.handle)
      .size_full()
      .relative()
      .bg(k.background)
      .text_color(k.foreground)
      .text_size(TEXT.base)
      .on_size_change((size, cx) => {
        const w = size.width / (settings().zoom ?? 1);
        if (Math.abs(w - (this.width ?? 0)) > 1) {
          this.width = w;
          cx.notify();
        }
      })
      .on_mouse_down("left", () => {
        // A click in the view makes the row the person's, whatever a command pointed at.
        this.pointed = false;
        if (!this.filtering && !this.palette && !this.dialog) this.handle.focus();
      })
      .on_key_down((e, cx) => {
        if (this.key(e, cx)) cx.stop_propagation();
      })
      .child(
        PageHeader({
          icon: "inbox",
          title: "Inbox",
          description: m ? parts.join(" · ") || "Nothing waiting" : "Loading…",
          sources: m?.sources,
          view: this,
          narrow,
          actions: [
            Button("details", { icon: "panel-right", variant: this.showDetails ? "secondary" : "ghost", size: "icon", tooltip: "Details beside the list  tab", onClick: (_e, cx) => ((this.showDetails = !this.showDetails), cx.notify()) }),
            Button("file-issue", { label: "File issue", icon: "file-plus", variant: "ghost", size: "sm", kbd: "I", onClick: (_e, cx) => this.openFile(cx) }),
            Button("commands", { icon: "command", variant: "ghost", size: "icon", tooltip: "Commands  ctrl+p", onClick: (_e, cx) => this.openPalette(cx) }),
            Button("refresh", { icon: "refresh-cw", variant: "ghost", size: "icon", tooltip: "Refresh  R", onClick: (_e, cx) => this.refresh(cx) }),
          ],
        }),
      )
      .when(this.status.startsWith("error") && Boolean(m), (e) => e.child(div().px(24).pb(8).child(HubDown("inbox-hub-down", this, this.status.replace(/^error: /, ""), k, { maxW: 100_000 }))))
      .when(Boolean(m?.errors?.length), (e) => e.child(this.errorsEl(m.errors, k)))
      .child(
        h_flex()
          .px(24)
          .py(12)
          .gap(8)
          .flex_none()
          .items_center()
          .child(h_flex().id("filter").flex_1().on_mouse_down("left", (_e, cx) => this.startFilter(cx)).child(SearchField(this.search, { active: this.filtering, kbd: "/" })))
          .when(this.picked.size > 0, (e) => e.child(Badge(`${this.picked.size} picked`, "info", { id: "picked-badge", onClick: (_e, cx) => (this.picked.clear(), cx.notify()), tooltip: "Drop the picks  esc" })))
          .when(changed > 0, (e) => e.child(Badge(`${changed} changed`, "secondary", { dot: k.ring })))
          .when(this.status === "connecting", (e) => e.child(Badge("connecting", "secondary", { dot: k.warning }))),
      )
      .child(
        (narrow ? v_flex() : h_flex())
          .flex_1()
          .min_h(0)
          .child(v_flex().flex_1().min_w(0).min_h(0).h_full().px(16).child(this.list(k, cx)))
          .when(m?.state === "ok" && Boolean((this.showDetails && this.current()) || this.picked.size), (e) => {
            const panel = this.panel(k, cx, { narrow });
            return panel ? e.child(panel) : e;
          }),
      )
      .child(KeyHints([["j k", "move"], ["⏎", "main"], ["space", "fold"], ["tab", "details"], ["/", "filter"], ["ctrl p", "commands"]]));
    let out = root;
    const toasts = this.toasts.render();
    if (toasts) out = out.child(toasts);
    if (this.dialog) out = out.child(this.dialogEl(k, cx));
    if (this.palette) {
      const groups = this.paletteGroups(cx);
      const all = groups.flatMap((g) => g.items);
      this.palette.at = Math.min(this.palette.at, Math.max(0, all.length - 1));
      const wrapped = groups.map((g) => ({ ...g, items: g.items.map((i) => ({ ...i, onSelect: (_e, cx) => this.runPalette(cx, i) })) }));
      out = out.child(
        div()
          .id("inbox-palette-backdrop")
          .absolute()
          .inset_0()
          .bg("#00000055")
          .on_mouse_down("left", (_e, cx) => this.closePalette(cx))
          .child(
            v_flex()
              .absolute()
              .top(72)
              .left(0)
              .right(0)
              .items_center()
              .child(v_flex().id("inbox-palette").w(600).max_h(440).rounded(RADIUS.lg).border_1().border_color(k.border).bg(k.popover).shadow_lg().overflow_hidden().on_mouse_down("left", (_e, cx) => cx.stop_propagation()).child(Command("inbox-commands", { state: this.query, groups: wrapped, selected: all[this.palette.at]?.id }))),
          ),
      );
    }
    return out;
  }
}

/** The icon of an action, by its label or its call. */
const ICON = {
  review: "eye",
  open: "external",
  open_url: "external",
  "mute repo": "volume-x",
  unmute: "volume-x",
  "fix ci": "wrench",
  "address review": "message-square",
  rerun: "refresh-cw",
  redeploy: "rocket",
  preview: "globe",
  deploy: "rocket",
  ArgoCD: "gauge",
  Dashboard: "gauge",
  Vercel: "gauge",
  merge: "git-merge",
  "auto-merge": "zap",
  "to draft": "git-pull-request-draft",
  "mark ready": "git-pull-request",
  "work on it": "play",
  start: "play",
  plan: "map",
  continue: "play",
  talk: "message-circle",
  status: "circle-dot",
  done: "check",
  dismiss: "x",
  "extend 2 days": "clock",
  stop: "square",
  "close space": "x",
  "close tab": "x",
  "remove worktree": "trash",
  remove: "trash",
  go: "chevron-right",
};
