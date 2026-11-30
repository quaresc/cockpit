// The side panel's Git: the repositories the chat agent works in, one at a time. Work lists what is staged and what is
// not, each file's diff below it (a hunk staged or unstaged with a click on its header), and commits what is staged;
// History draws the branches as lanes, a commit's files and diff under it; Refs lists branches, remotes, tags and
// stashes. Fetch, pull (fast-forward only) and push sit in the header. Nothing here merges, rebases, resets or forces:
// a discard is a stash, and every write first checks that HEAD has not moved since the panel read it.

import { div, PathBuilder } from "gpui-kit";
import { h_flex, v_flex, Input, InputState, v_virtual_list, VirtualListScrollHandle, Scrollbar } from "gpui-base";
import { exec, readTextFile, settings, shared, setShared } from "herdr";
import * as hub from "./hub.js";
import { windowHidden } from "./front.js";
import { tokens, alpha, TEXT, RADIUS, Icon, Button, Spinner, Empty, Avatar, Hover, Toaster, AlertDialog, Skeleton, Overline, openMenu, followDrag, dragPaths } from "./ui.js";
import { Pills } from "./pills.js";
import { READ, where, whereKey, reposOf } from "./projects.js";
import { LOG_FORMAT, REF_FORMAT, parseLog, lanes, parseRefs, parseStatus, parseNumstat, hunkPatch, shortAgo, parseStashes, stamp } from "./gitlog.js";
import { DiffView } from "./diff.js";
import { openCode, openOutside } from "./code.js";
import { openUrl } from "./hub.js";
import { take } from "./person.js";

const ROW = 26;
const LANE = 14;
const MAX_LANES = 6;
/** How often the panel reads git while it shows, and how much longer after a slow read. */
const EVERY = 2000;
/** The split between the list and the diff, as a share of the panel's body. */
const SPLIT = "cockpit.git.split";
const MARK_TONE = { A: "success", "?": "success", D: "destructive", U: "warning", R: "info", M: "info" };

const mono = () => settings().font_family ?? "Menlo";
const zoom = () => settings().zoom ?? 1;
const nameOf = (p) => p.slice(p.lastIndexOf("/") + 1);
const folderOf = (p) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");

/** The web page of a remote URL: github.com/acme/api for git@github.com:acme/api.git. */
export function webOf(remote) {
  const m = /^(?:git@|ssh:\/\/git@|https?:\/\/)([^/:]+)[/:](.+?)(?:\.git)?\/?$/.exec(String(remote ?? "").trim());
  return m ? `https://${m[1]}/${m[2]}` : null;
}

export default class Git {
  init(_props, cx) {
    this.repos = [];
    this.picked = null;
    this.mode = "work";
    this.status = null;
    this.stats = { staged: {}, unstaged: {} };
    this.selected = null; // {side: staged | unstaged | conflict, path} in Work; a commit's {sha, path} in History
    this.commit = null;
    this.diff = new DiffView("git-diff", InputState.new({ placeholder: "A comment for the agent" }));
    this.diff.onOpen = (path) => this.root && openCode(`${this.root}/${path}`, { temporary: true });
    this.message = InputState.new({ placeholder: "Commit message" });
    this.message.on("submit", (_e, cx) => this.commitNow(cx));
    this.message.on("change", (_e, cx) => cx.notify());
    this.branchName = InputState.new({ placeholder: "New branch name" });
    this.branchName.on("submit", (_e, cx) => this.newBranch(cx));
    this.hover = new Hover();
    this.toasts = new Toaster();
    this.scroll = VirtualListScrollHandle.new();
    this.split = shared(SPLIT) ?? 0.45;
    this.every = EVERY;
    this.open = { staged: true, unstaged: true, conflicts: true, branches: true, tags: false, stashes: true };
    this.refresh(cx);
    cx.timer.every(EVERY, (cx) => {
      if (windowHidden() || Date.now() < (this.next ?? 0)) return;
      this.refresh(cx);
    });
  }

  /** The repository shown: the one picked, else the one the agent touched last. */
  get root() {
    return this.repos.find((r) => r.path === this.picked)?.path ?? this.repos[0]?.path ?? null;
  }

  git(args, { write = false, timeout } = {}) {
    return exec("git", [...(write ? [] : READ), ...args], { cwd: this.root, ...(timeout ? { timeout } : {}) });
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Reading

  refresh(cx) {
    if (this.loading || this.busy) return;
    const w = where();
    const key = whereKey(w);
    if (key !== this.key) {
      this.key = key;
      this.picked = null;
      this.reset();
    }
    this.loading = true;
    const started = Date.now();
    cx.spawn(async (cx) => {
      try {
        const repos = await reposOf(w);
        if (whereKey(where()) !== key) return;
        this.repos = repos;
        await this.read(cx);
        this.error = null;
      } catch (e) {
        this.error = String(e?.message ?? e);
      } finally {
        this.loading = false;
        // A slow repository is read less often.
        const took = Date.now() - started;
        this.every = took > 600 ? Math.min(this.every * 4, 30_000) : EVERY;
        this.next = Date.now() + this.every - EVERY;
        cx.notify();
      }
    });
  }

  reset() {
    this.status = null;
    this.selected = null;
    this.commit = null;
    this.log = null;
    this.refs = null;
    this.stamped = null;
    this.diff.set(null);
  }

  /** Status, line counts, refs and stashes; the log again only when they moved. */
  async read(cx) {
    const root = this.root;
    if (!root) return;
    const [st, cached, plain, refs, stash, head] = await Promise.all([
      this.git(["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all"]),
      this.git(["diff", "--cached", "--numstat", "-z"]),
      this.git(["diff", "--numstat", "-z"]),
      this.git(["for-each-ref", `--format=${REF_FORMAT}`, "refs/heads", "refs/remotes", "refs/tags"]),
      this.git(["stash", "list", "--format=%gd%x1f%s%x1f%ct"]),
      this.git(["rev-parse", "HEAD"]),
    ]);
    if (root !== this.root) return;
    if (st.code !== 0) throw new Error(/not a git repository/i.test(st.stderr) ? "Not a git repository" : st.stderr.trim() || "git status failed");
    this.status = parseStatus(st.stdout);
    this.head = head.code === 0 ? head.stdout.trim() : null;
    this.stats = { staged: parseNumstat(cached.stdout), unstaged: parseNumstat(plain.stdout) };
    this.refs = parseRefs(refs.stdout);
    this.stashes = parseStashes(stash.stdout);
    const now = stamp(refs.stdout, this.head, stash.stdout);
    if (now !== this.stamped || !this.log) {
      this.stamped = now;
      await this.readLog();
    }
    // The selected file's diff follows its changes; a file no longer changed lets go.
    if (this.mode === "work") {
      const all = this.workFiles();
      if (this.selected && !all.some((f) => f.side === this.selected.side && f.path === this.selected.path)) this.selected = null;
      if (!this.selected && all.length) this.selected = { side: all[0].side, path: all[0].path };
      if (this.selected) await this.loadDiff(cx);
      else this.diff.set(null);
    }
  }

  async readLog() {
    const r = await this.git(["log", "--branches", "--tags", "--remotes", "HEAD", "--date-order", "-n", "1000", `--format=${LOG_FORMAT}`]);
    const commits = r.code === 0 ? parseLog(r.stdout) : [];
    const { rows, width } = lanes(commits);
    this.log = { commits, rows, width: Math.min(width, MAX_LANES) };
  }

  /** The files of Work: conflicts, then staged, then not staged, each with its line counts. */
  workFiles() {
    const s = this.status;
    if (!s) return [];
    const withStats = (side, list, stats) => list.map((f) => ({ ...f, side, ...(stats[f.path] ?? { add: 0, del: 0 }) }));
    return [...withStats("conflicts", s.conflicts, {}), ...withStats("staged", s.staged, this.stats.staged), ...withStats("unstaged", s.unstaged, this.stats.unstaged)];
  }

  /** The diff under the list: the selected file's staged or unstaged changes, or a commit's file. */
  async loadDiff() {
    const root = this.root;
    let args;
    if (this.mode === "history" && this.commit?.sha) args = { repo: root, scope: "commit", commit: this.commit.sha, paths: this.commit.path ? [this.commit.path] : [] };
    else if (this.selected) args = { repo: root, scope: this.selected.side === "staged" ? "staged" : "unstaged", paths: [this.selected.path] };
    else return this.diff.set(null);
    const want = JSON.stringify(args);
    const m = await hub.view("review", { ...args, since: this.diffFor === want ? this.diffHash : undefined }).catch((e) => ({ error: String(e?.message ?? e) }));
    if (root !== this.root) return;
    if (m?.same) return;
    this.diffFor = want;
    this.diffHash = m?.hash;
    this.diffError = m?.error ?? null;
    this.diff.set(m?.files ? m : null);
    this.diff.onHunk = this.mode === "work" && this.selected && this.selected.side !== "conflicts" ? (f, n) => this.stageHunk(n) : null;
    this.diff.hunkLabel = this.selected?.side === "staged" ? "Unstage hunk" : "Stage hunk";
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Writing, each behind the guard

  /** Refuses a write when HEAD moved since the panel read it, or git holds the index. */
  async guard() {
    if (!this.root) throw new Error("No repository");
    const head = await this.git(["rev-parse", "HEAD"]);
    if (head.code === 0 && this.head && head.stdout.trim() !== this.head) throw new Error("The branch moved since the panel read it: look again");
    const dir = await this.git(["rev-parse", "--git-dir"]);
    const lock = dir.code === 0 ? await readTextFile(`${dir.stdout.trim().startsWith("/") ? "" : `${this.root}/`}${dir.stdout.trim()}/index.lock`).catch(() => null) : null;
    if (lock !== null) throw new Error("Another git command is running here");
  }

  /** Runs git commands that write, one after the other, then reads everything again. */
  write(cx, steps, { done, guard = true } = {}) {
    if (this.busy) return;
    this.busy = typeof done === "string" ? done : "Working…";
    cx.spawn(async (cx) => {
      try {
        if (guard) await this.guard();
        for (const args of steps) {
          const r = await (typeof args === "function" ? args() : this.git(args, { write: true, timeout: 60_000 }));
          if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim().split("\n").slice(-3).join(" ") || `git ${args[0]} failed`);
        }
        this.error = null;
      } catch (e) {
        this.error = String(e?.message ?? e);
      } finally {
        this.busy = null;
        this.loading = false;
        this.refresh(cx);
        cx.notify();
      }
    });
    cx.notify();
  }

  stage(path, cx) {
    this.write(cx, [["add", "--", path]], { done: "Staging…" });
  }

  unstage(path, cx) {
    this.write(cx, [this.head ? ["restore", "--staged", "--", path] : ["rm", "--cached", "-q", "--", path]], { done: "Unstaging…" });
  }

  stageAll(cx) {
    this.write(cx, [["add", "-A"]], { done: "Staging…" });
  }

  unstageAll(cx) {
    this.write(cx, [this.head ? ["restore", "--staged", "."] : ["rm", "--cached", "-r", "-q", "."]], { done: "Unstaging…" });
  }

  /** A hunk of the selected file staged, or unstaged when it is staged. */
  stageHunk(n) {
    const sel = this.selected;
    if (!sel || !this.cx) return;
    const cx = this.cx;
    const staged = sel.side === "staged";
    this.write(cx, [
      async () => {
        const raw = await this.git(["diff", ...(staged ? ["--cached"] : []), "--no-color", "--no-ext-diff", "--", sel.path]);
        const patch = hunkPatch(raw.stdout, n);
        if (!patch) return { code: 1, stderr: "That hunk is gone: look again" };
        return exec("sh", ["-c", 'printf "%s" "$1" | git apply --cached $2 -', "apply", patch, staged ? "-R" : ""], { cwd: this.root });
      },
    ], { done: staged ? "Unstaging…" : "Staging…" });
  }

  /** Puts a file's changes aside in a stash of its own: nothing is lost, `git stash pop` brings them back. */
  discard(path, untracked, cx) {
    this.write(cx, [["stash", "push", ...(untracked ? ["--include-untracked"] : []), "-m", `cockpit: set aside ${path}`, "--", path]], { done: "Setting aside…" });
  }

  stashAll(cx) {
    this.write(cx, [["stash", "push", "--include-untracked", "-m", "cockpit: everything set aside"]], { done: "Stashing…" });
  }

  /** Commits what is staged; with nothing staged, everything. */
  commitNow(cx) {
    const message = this.message.value().trim();
    if (!message || !this.root) return;
    const all = !(this.status?.staged.length);
    this.write(cx, [...(all ? [["add", "-A"]] : []), ["commit", "-q", "-m", message]], { done: "Committing…" });
    this.message.set_value("");
    this.committed = true;
  }

  sync(cx, what) {
    const s = this.status;
    if (what === "fetch") return this.write(cx, [["fetch", "--prune", "--quiet"]], { done: "Fetching…", guard: false });
    if (what === "pull") return this.write(cx, [["pull", "--ff-only", "--quiet"]], { done: "Pulling…" });
    if (!s?.branch) return;
    this.write(cx, [s.upstream ? ["push", "--quiet"] : ["push", "--quiet", "-u", "origin", s.branch]], { done: "Pushing…", guard: false });
  }

  checkout(branch, cx) {
    const remote = !this.refs?.branches.some((b) => b.name === branch) && branch.includes("/");
    this.write(cx, [remote ? ["switch", "--track", branch] : ["switch", branch]], { done: `Switching to ${branch}…` });
  }

  newBranch(cx) {
    const name = this.branchName.value().trim();
    if (!name) return;
    const from = this.naming?.from;
    this.naming = null;
    this.branchName.set_value("");
    this.write(cx, [["switch", "-c", name, ...(from ? [from] : [])]], { done: `Making ${name}…` });
  }

  stashAct(action, ref, cx) {
    this.write(cx, [["stash", action, ...(action === "drop" ? ["-q"] : []), ref]], { done: action === "drop" ? "Dropping…" : "Applying…" });
  }

  /** A destructive act asks first, its button naming it. */
  confirm(title, description, label, run) {
    this.asking = { title, description, label, run };
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Commands from menus, keys

  /** A menu's picks, each by its key: a command from elsewhere only moves between Work, History and Refs. */
  command(c, cx, key = null) {
    const arg = (p) => (c.startsWith(p) ? c.slice(p.length) : null);
    let a;
    if ((a = arg("git:mode:"))) return this.show(a, cx);
    if ((a = arg("git:pick:"))) return this.pickCommit(this.log?.commits.find((x) => x.sha.startsWith(a))?.sha ?? a, cx);
    if (!c.startsWith("git:") || !take(c, key)) return;
    if ((a = arg("git:stage:"))) this.stage(a, cx);
    else if ((a = arg("git:unstage:"))) this.unstage(a, cx);
    else if ((a = arg("git:discard:"))) {
      const untracked = this.status?.unstaged.some((f) => f.path === a && f.mark === "?");
      this.confirm(`Set ${nameOf(a)} aside?`, "Its changes go to a stash of their own: git stash pop brings them back.", "Set aside", (cx) => this.discard(a, untracked, cx));
    } else if ((a = arg("git:open:"))) this.openFile(a);
    else if ((a = arg("git:outside:"))) this.outside(a);
    else if ((a = arg("git:copy:"))) this.copyText(a);
    else if ((a = arg("git:checkout:"))) this.askCheckout(a);
    else if ((a = arg("git:branch-from:"))) this.startBranch(a);
    else if (c === "git:new-branch") this.startBranch(null);
    else if ((a = arg("git:web:"))) this.openWeb(a, cx);
    cx.notify();
  }

  openFile(path) {
    openCode(`${this.root}/${path}`);
  }

  outside(path) {
    openOutside(`${this.root}/${path}`);
  }

  copyText(text) {
    exec("sh", ["-c", 'printf "%s" "$1" | pbcopy', "copy", text]).catch(() => {});
  }

  startBranch(from) {
    this.naming = { from };
    this.branchName.focus();
  }

  askCheckout(branch) {
    const dirty = (this.status?.staged.length ?? 0) + (this.status?.unstaged.filter((f) => f.mark !== "?").length ?? 0);
    if (!dirty) return this.write(this.cx, [this.refs?.branches.some((b) => b.name === branch) ? ["switch", branch] : ["switch", "--track", branch]], { done: `Switching to ${branch}…` });
    this.confirm(`Switch to ${branch}?`, `${dirty} file${dirty === 1 ? "" : "s"} changed here go with you; git refuses when they clash.`, `Switch to ${branch}`, (cx) => this.checkout(branch, cx));
  }

  openWeb(sha, cx) {
    cx.spawn(async () => {
      const r = await this.git(["remote", "get-url", "origin"]);
      const web = r.code === 0 ? webOf(r.stdout) : null;
      if (web) openUrl(`${web}/commit/${sha}`);
    });
  }

  show(mode, cx) {
    this.mode = mode;
    this.diff.set(null);
    this.diffFor = null;
    if (mode === "work") this.selected = null;
    this.refresh(cx);
    cx.notify();
  }

  pickCommit(sha, cx) {
    const c = this.log?.commits.find((x) => x.sha === sha);
    if (!c) return;
    this.mode = "history";
    this.commit = { ...c, path: null, files: null, body: null };
    this.diff.set(null);
    cx.spawn(async (cx) => {
      const [body, files] = await Promise.all([this.git(["show", "-s", "--format=%b", sha]), this.git(["diff-tree", "--no-commit-id", "-r", "--root", "-m", "--first-parent", "--name-status", sha])]);
      if (this.commit?.sha !== sha) return;
      this.commit.body = body.stdout.trim().slice(0, 1200);
      this.commit.files = files.stdout.split("\n").filter(Boolean).map((l) => {
        const [mark, ...rest] = l.split("\t");
        return { mark: mark[0], path: rest.at(-1) };
      });
      await this.loadDiff(cx);
      cx.notify();
    });
    cx.notify();
  }

  key(e, cx) {
    const k = e.keystroke;
    if (this.asking && k === "escape") return (this.asking = null), true;
    if (this.asking && k === "enter") {
      const run = this.asking.run;
      this.asking = null;
      return run(cx), true;
    }
    if (this.naming && k === "escape") return (this.naming = null), true;
    if (k === "cmd-enter") return this.commitNow(cx), true;
    if (this.diff.key(e)) return true;
    return false;
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Drawing

  header(k) {
    const s = this.status;
    const name = this.root ? nameOf(this.root) : "";
    const sync = (id, icon, count, tip) =>
      h_flex()
        .id(`git-${id}`)
        .h(26)
        .px(6)
        .gap(3)
        .flex_none()
        .items_center()
        .rounded(RADIUS.md)
        .cursor_pointer()
        .text_size(TEXT.xs)
        .font_family(mono())
        .text_color(count ? k.foreground : k.mutedFg)
        .hover((st) => st.bg(k.accent))
        .tooltip(tip)
        .on_click((_e, cx) => this.sync(cx, id))
        .child(this.busy && this.busy.toLowerCase().startsWith(id) ? Spinner({ size: 13 }) : Icon(icon, { size: 14 }))
        .when(count > 0, (e) => e.child(String(count)));
    return h_flex()
      .h(42)
      .flex_none()
      .pl(14)
      .pr(6)
      .gap(4)
      .items_center()
      .border_b_1()
      .border_color(k.border)
      .child(div().font_semibold().child("Git"))
      .child(div().flex_1().min_w(0).pl(4).truncate().text_size(TEXT.xs).text_color(k.dim).child(this.repos.length > 1 ? "" : name))
      .when(this.loading && !this.busy, (e) => e.child(Spinner({ size: 12, color: k.dim })))
      .child(sync("fetch", "refresh-cw", 0, "Fetch"))
      .child(sync("pull", "arrow-down", s?.behind ?? 0, s?.behind ? `Pull ${s.behind} commit${s.behind === 1 ? "" : "s"} (fast-forward only)` : "Pull (fast-forward only)"))
      .child(sync("push", "arrow-up", s?.ahead ?? 0, s?.upstream ? (s.ahead ? `Push ${s.ahead} commit${s.ahead === 1 ? "" : "s"}` : "Push") : "Push and track on origin"));
  }

  switcher(k) {
    if (this.repos.length < 2) return null;
    return Pills("git-repo", this.repos.map((r) => ({ value: r.path, label: r.name ?? nameOf(r.path), tooltip: r.path })), this.root, (path, cx) => {
      this.picked = path;
      this.reset();
      this.refresh(cx);
    })
      .flex_none()
      .px(10)
      .py(6)
      .border_b_1()
      .border_color(k.border);
  }

  branchRow(k) {
    const s = this.status;
    const branch = s?.branch ?? (this.head ? `detached at ${this.head.slice(0, 7)}` : "no commit yet");
    const items = [
      ...(this.refs?.branches ?? []).map((b) => ({ label: `${b.name}${b.ahead ? `  ↑${b.ahead}` : ""}${b.behind ? `  ↓${b.behind}` : ""}`, icon: b.head ? "check" : "git-branch", command: `git:checkout:${b.name}` })),
      "separator",
      { label: "New branch…", icon: "plus", command: "git:new-branch" },
    ];
    const mode = (v, label) => [v, label];
    return h_flex()
      .h(38)
      .flex_none()
      .px(8)
      .gap(6)
      .items_center()
      .border_b_1()
      .border_color(k.border)
      .child(
        h_flex()
          .id("git-branch")
          .h(28)
          .px(8)
          .gap(6)
          .min_w(0)
          .items_center()
          .rounded(RADIUS.md)
          .cursor_pointer()
          .hover((st) => st.bg(k.accent))
          .tooltip(s?.upstream ? `Tracks ${s.upstream}` : "Not tracking a remote branch")
          .on_click(() => openMenu(items, { width: 260 }))
          .child(Icon("git-branch", { size: 14, color: k.mutedFg }))
          .child(div().min_w(0).truncate().text_size(TEXT.sm).font_medium().child(branch))
          .child(Icon("chevron-down", { size: 12, color: k.mutedFg })),
      )
      .child(div().flex_1())
      .child(TabsLike(k, "git-mode", [mode("work", "Work"), mode("history", "History"), mode("refs", "Refs")], this.mode, (v, cx) => this.show(v, cx)));
  }

  fileRow(k, f) {
    const id = `git-f-${f.side}-${f.path}`;
    const on = this.selected?.side === f.side && this.selected?.path === f.path;
    const tone = k[MARK_TONE[f.mark]] ?? k.info;
    const folder = folderOf(f.path);
    const showing = this.hover.is(id);
    const staged = f.side === "staged";
    const act = staged
      ? Button(`${id}-unstage`, { icon: "minus", variant: "ghost", size: "icon-sm", tooltip: "Unstage", onClick: (_e, cx) => (cx.stop_propagation(), this.unstage(f.path, cx)) })
      : Button(`${id}-stage`, { icon: "plus", variant: "ghost", size: "icon-sm", tooltip: "Stage", onClick: (_e, cx) => (cx.stop_propagation(), this.stage(f.path, cx)) });
    let row = dragPaths(h_flex().id(id), f.mark === "D" || !this.root ? [] : [`${this.root}/${f.path}`])
      .h(28)
      .pl(8)
      .pr(4)
      .gap(8)
      .flex_none()
      .items_center()
      .relative()
      .rounded(RADIUS.md)
      .cursor_pointer()
      .when(on, (e) => e.bg(k.selected).child(div().absolute().left(0).top(5).bottom(5).w(2).rounded(1).bg(k.ring)))
      .when(!on, (e) => e.hover((st) => st.bg(k.accent)))
      .on_click((e, cx) => {
        if (e.click_count > 1) return openCode(`${this.root}/${f.path}`);
        this.selected = { side: f.side, path: f.path };
        this.diffFor = null;
        cx.spawn(async (cx) => (await this.loadDiff(cx), cx.notify()));
        cx.notify();
      })
      .on_mouse_down("right", (_e, cx) => {
        cx.stop_propagation();
        openMenu([
          staged ? { label: "Unstage", icon: "minus", command: `git:unstage:${f.path}` } : { label: "Stage", icon: "plus", command: `git:stage:${f.path}` },
          ...(f.side === "unstaged" ? [{ label: "Set aside…", icon: "archive", command: `git:discard:${f.path}`, destructive: true }] : []),
          "separator",
          { label: "Open", icon: "file-text", command: `git:open:${f.path}` },
          { label: "Open in your editor", icon: "external", command: `git:outside:${f.path}` },
          { label: "Copy path", icon: "copy", command: `git:copy:${this.root}/${f.path}` },
        ], { width: 220 });
      })
      .child(div().w(12).flex_none().text_size(TEXT.xs).font_family(mono()).font_semibold().text_color(tone).child(f.mark === "?" ? "U" : f.mark))
      .child(div().flex_none().max_w(180).truncate().text_size(TEXT.base).when(f.mark === "D", (e) => e.line_through().text_color(k.mutedFg)).child(nameOf(f.path)))
      .child(div().flex_1().min_w(0).truncate().text_size(TEXT.xs).text_color(k.dim).child(folder))
      .when(!showing && (f.add > 0 || f.del > 0), (e) =>
        e.child(
          h_flex()
            .gap(4)
            .flex_none()
            .text_size(TEXT.xs)
            .font_family(mono())
            .when(f.add > 0, (x) => x.child(div().text_color(k.success).child(`+${f.add}`)))
            .when(f.del > 0, (x) => x.child(div().text_color(k.destructive).child(`−${f.del}`))),
        ),
      )
      .when(showing && f.side !== "conflicts", (e) => e.child(act));
    return this.hover.track(row, id);
  }

  section(k, key, title, files, actions) {
    if (!files.length) return null;
    return v_flex()
      .gap(1)
      .child(
        h_flex()
          .id(`git-sec-${key}`)
          .h(26)
          .px(8)
          .gap(6)
          .items_center()
          .cursor_pointer()
          .on_click((_e, cx) => ((this.open[key] = !this.open[key]), cx.notify()))
          .child(Icon(this.open[key] ? "chevron-down" : "chevron-right", { size: 12, color: k.mutedFg }))
          .child(Overline(`${title} · ${files.length}`))
          .child(div().flex_1())
          .children(actions),
      )
      .when(this.open[key], (e) => e.children(files.map((f) => this.fileRow(k, f))));
  }

  work(k) {
    const s = this.status;
    if (!s) return v_flex().p(12).gap(8).children([1, 2, 3].map(() => Skeleton({ h: 20 })));
    const all = this.workFiles();
    const by = (side) => all.filter((f) => f.side === side);
    const link = (id, label, run, tip) =>
      div()
        .id(id)
        .px(4)
        .text_size(TEXT.xs)
        .text_color(k.mutedFg)
        .cursor_pointer()
        .hover((st) => st.text_color(k.foreground))
        .tooltip(tip ?? label)
        .on_click((_e, cx) => (cx.stop_propagation(), run(cx)))
        .child(label);
    if (!all.length)
      return Empty({
        icon: "circle-check",
        title: "Nothing to commit",
        description: s.upstream ? (s.ahead || s.behind ? `${s.ahead ? `${s.ahead} commit${s.ahead === 1 ? "" : "s"} to push` : ""}${s.ahead && s.behind ? ", " : ""}${s.behind ? `${s.behind} to pull` : ""}.` : `Up to date with ${s.upstream}.`) : "This branch tracks no remote branch yet.",
        action: s.ahead || !s.upstream ? Button("git-push-empty", { label: s.ahead ? `Push ↑${s.ahead}` : "Push", icon: "arrow-up", variant: "outline", size: "sm", onClick: (_e, cx) => this.sync(cx, "push") }) : null,
      });
    return v_flex()
      .id("git-work-list")
      .gap(4)
      .p(4)
      .children(
        [
          this.section(k, "conflicts", "Conflicts", by("conflicts"), []),
          this.section(k, "staged", "Staged", by("staged"), [link("git-unstage-all", "Unstage all", (cx) => this.unstageAll(cx))]),
          this.section(k, "unstaged", "Not staged", by("unstaged"), [
            link("git-stash-all", "Stash all", () => this.confirm("Stash every change?", "Staged, not staged and new files go to one stash; git stash pop brings them back.", "Stash all", (cx) => this.stashAll(cx))),
            link("git-stage-all", "Stage all", (cx) => this.stageAll(cx)),
          ]),
        ].filter(Boolean),
      );
  }

  commitBox(k) {
    const staged = this.status?.staged.length ?? 0;
    const any = this.workFiles().length;
    const ready = Boolean(this.message.value().trim()) && any > 0 && !this.busy;
    const ahead = this.status?.ahead ?? 0;
    if (!any && this.committed && ahead)
      return h_flex().flex_none().p(8).gap(8).border_t_1().border_color(k.border).child(div().flex_1().text_size(TEXT.sm).text_color(k.mutedFg).child("Committed.")).child(Button("git-push-now", { label: `Push ↑${ahead}`, icon: "arrow-up", size: "sm", onClick: (_e, cx) => this.sync(cx, "push") }));
    if (!any) return null;
    return h_flex()
      .flex_none()
      .p(8)
      .gap(6)
      .items_center()
      .border_t_1()
      .border_color(k.border)
      .child(h_flex().h(32).px(10).flex_1().min_w(0).items_center().rounded(RADIUS.md).border_1().border_color(k.input).bg(k.background).child(Input.new(this.message).flex_1().h_full().text_size(TEXT.sm)))
      .child(Button("git-commit", { label: this.busy === "Committing…" ? "Committing…" : staged ? "Commit" : "Commit all", size: "sm", disabled: !ready, tooltip: staged ? `Commit the ${staged} staged file${staged === 1 ? "" : "s"}  ⌘⏎` : "Stage everything and commit it  ⌘⏎", onClick: (_e, cx) => this.commitNow(cx) }));
  }

  /** One row's lanes: the lines through it and its node. */
  lanesCell(k, i) {
    const row = this.log.rows[i];
    const colours = [k.info, k.success, k.warning, k.destructive, k.t.ansi5, k.t.ansi6];
    const colour = (n) => colours[n % colours.length];
    const width = this.log.width * LANE + 6;
    const z = zoom();
    const x = (lane) => (Math.min(lane, MAX_LANES - 1) * LANE + LANE / 2) * z;
    const y = (f) => f * ROW * z;
    let cell = div().relative().w(width).h(ROW).flex_none();
    const byColour = new Map();
    for (const [x0, y0, x1, y1, c] of row.segs) {
      const p = byColour.get(c) ?? PathBuilder.stroke(1.5 * z);
      p.move_to(x(x0), y(y0)).line_to(x(x1), y(y1));
      byColour.set(c, p);
    }
    for (const [c, p] of byColour) cell = cell.child(globalThis.window.paint_path(p.build(), colour(c)).absolute().inset_0());
    const head = this.log.commits[i].sha === this.head;
    const size = head ? 10 : row.merge ? 8 : 7;
    const cx = Math.min(row.lane, MAX_LANES - 1) * LANE + LANE / 2;
    const node = div()
      .absolute()
      .left(cx - size / 2)
      .top(ROW / 2 - size / 2)
      .size(size)
      .rounded(size / 2)
      .when(head, (e) => e.border_2().border_color(k.ring).bg(k.background))
      .when(!head && row.merge, (e) => e.border_2().border_color(colour(row.colour)).bg(k.background))
      .when(!head && !row.merge, (e) => e.bg(colour(row.colour)));
    return cell.child(node);
  }

  refPill(k, ref, colour) {
    const base = h_flex().h(18).px(5).gap(3).flex_none().items_center().rounded(RADIUS.sm).text_size(TEXT.xs).max_w(120);
    if (ref.kind === "head") return base.bg(colour).text_color(k.background).font_semibold().child(div().truncate().child(ref.name));
    if (ref.kind === "branch") return base.border_1().border_color(colour).text_color(k.foreground).child(div().truncate().child(ref.name));
    if (ref.kind === "tag") return base.border_1().border_color(k.border).text_color(k.mutedFg).child(Icon("tag", { size: 10 })).child(div().truncate().child(ref.name));
    return base.border_1().border_color(k.border).text_color(k.mutedFg).child(div().truncate().child(ref.name));
  }

  historyRow(k, i) {
    const c = this.log.commits[i];
    const row = this.log.rows[i];
    const colours = [k.info, k.success, k.warning, k.destructive, k.t.ansi5, k.t.ansi6];
    const on = this.commit?.sha === c.sha;
    const refs = c.refs.slice(0, 2);
    return h_flex()
      .h(ROW)
      .w_full()
      .pr(8)
      .gap(6)
      .items_center()
      .cursor_pointer()
      .when(on, (e) => e.bg(k.selected))
      .hover((st) => st.bg(k.accent))
      .child(this.lanesCell(k, i))
      .children(refs.map((r) => this.refPill(k, r, colours[row.colour % colours.length])))
      .when(c.refs.length > 2, (e) => e.child(div().text_size(TEXT.xs).text_color(k.dim).child(`+${c.refs.length - 2}`)))
      .child(div().flex_1().min_w(0).truncate().text_size(TEXT.sm).text_color(row.merge ? k.mutedFg : k.foreground).child(c.subject))
      .child(Avatar(c.author, { size: 16 }))
      .child(div().w(30).flex_none().text_right().text_size(TEXT.xs).font_family(mono()).text_color(k.dim).child(shortAgo(c.at)));
  }

  history(k) {
    if (!this.log) return v_flex().p(12).gap(8).children([1, 2, 3, 4].map(() => Skeleton({ h: 18 })));
    if (!this.log.commits.length) return Empty({ icon: "git-commit", title: "No commits yet", description: "The first commit shows here." });
    const pending = this.workFiles().length;
    const n = this.log.commits.length;
    const list = v_virtual_list("git-history", n + 1, ROW, (i) => (i === 0 ? "uncommitted" : this.log.commits[i - 1].sha), (range) => {
      const out = [];
      for (let i = range.start; i < range.end; i++) {
        if (i === 0)
          out.push(
            h_flex()
              .h(ROW)
              .px(8)
              .gap(8)
              .items_center()
              .cursor_pointer()
              .hover((st) => st.bg(k.accent))
              .text_size(TEXT.sm)
              .text_color(k.mutedFg)
              .child(div().w(LANE - 4).flex_none().child(div().size(8).rounded(4).border_1().border_color(k.mutedFg)))
              .child(pending ? `Uncommitted changes (${pending})` : "No uncommitted change"),
          );
        else out.push(this.historyRow(k, i - 1));
      }
      return out;
    })
      .track_scroll(this.scroll)
      .size_full()
      .on_item_click((key, cx) => (key === "uncommitted" ? this.show("work", cx) : this.pickCommit(key, cx)));
    return div().size_full().relative().child(list).child(Scrollbar.vertical("git-history").absolute().inset_0());
  }

  commitDetail(k) {
    const c = this.commit;
    if (!c) return Empty({ icon: "git-commit", title: "Select a commit", description: "Its message, files and diff show here." });
    const mark = (m) => k[MARK_TONE[m]] ?? k.info;
    return v_flex()
      .id("git-commit-detail")
      .gap(6)
      .p(10)
      .child(
        h_flex()
          .gap(6)
          .items_start()
          .child(div().flex_1().min_w(0).text_size(TEXT.base).font_semibold().child(c.subject))
          .child(
            h_flex()
              .id("git-sha")
              .h(20)
              .px(6)
              .gap(4)
              .flex_none()
              .items_center()
              .rounded(RADIUS.sm)
              .bg(k.muted)
              .cursor_pointer()
              .text_size(TEXT.xs)
              .font_family(mono())
              .tooltip("Copy the sha")
              .on_click((_e, cx) => {
                exec("sh", ["-c", 'printf "%s" "$1" | pbcopy', "copy", c.sha]).catch(() => {});
                this.toasts.push(cx, "Sha copied", { kind: "success", ms: 1500 });
              })
              .child(c.sha.slice(0, 7))
              .child(Icon("copy", { size: 11 })),
          )
          .child(
            Button("git-commit-more", {
              icon: "more",
              variant: "ghost",
              size: "icon-sm",
              tooltip: "More",
              onClick: () =>
                openMenu([
                  { label: "Check out this commit's branch…", icon: "git-branch", command: `git:checkout:${c.refs.find((r) => r.kind === "branch" || r.kind === "head")?.name ?? c.sha}` },
                  { label: "New branch here…", icon: "plus", command: `git:branch-from:${c.sha}` },
                  { label: "Copy the sha", icon: "copy", command: `git:copy:${c.sha}` },
                  { label: "Open on the web", icon: "external", command: `git:web:${c.sha}` },
                ], { width: 260 }),
            }),
          ),
      )
      .when(Boolean(c.body), (e) => e.child(div().text_size(TEXT.xs).font_family(mono()).text_color(k.mutedFg).whitespace_normal().child(c.body)))
      .child(h_flex().gap(6).items_center().text_size(TEXT.xs).text_color(k.mutedFg).child(Avatar(c.author, { size: 16 })).child(`${c.author} · ${shortAgo(c.at)} ago${c.files ? ` · ${c.files.length} file${c.files.length === 1 ? "" : "s"}` : ""}`))
      .when(Boolean(c.files), (e) =>
        e.child(
          h_flex()
            .gap(4)
            .flex_wrap()
            .children(
              c.files.slice(0, 40).map((f) =>
                h_flex()
                  .id(`git-cf-${f.path}`)
                  .h(22)
                  .px(6)
                  .gap(4)
                  .items_center()
                  .rounded(RADIUS.sm)
                  .cursor_pointer()
                  .text_size(TEXT.xs)
                  .when(c.path === f.path, (x) => x.bg(k.selected))
                  .hover((st) => st.bg(k.accent))
                  .tooltip(f.path)
                  .on_click((_e, cx) => {
                    this.commit.path = this.commit.path === f.path ? null : f.path;
                    cx.spawn(async (cx) => (await this.loadDiff(cx), cx.notify()));
                  })
                  .child(div().font_family(mono()).text_color(mark(f.mark)).child(f.mark))
                  .child(nameOf(f.path)),
              ),
            ),
        ),
      );
  }

  refsView(k) {
    const r = this.refs;
    if (!r) return Skeleton({ h: 18 });
    const row = (id, icon, name, aside, onClick, tone) =>
      h_flex()
        .id(id)
        .h(26)
        .px(8)
        .gap(8)
        .flex_none()
        .items_center()
        .rounded(RADIUS.md)
        .cursor_pointer()
        .hover((st) => st.bg(k.accent))
        .when(Boolean(onClick), (e) => e.on_click(onClick))
        .child(Icon(icon, { size: 13, color: tone ?? k.mutedFg }))
        .child(div().flex_1().min_w(0).truncate().text_size(TEXT.sm).child(name))
        .child(div().flex_none().text_size(TEXT.xs).text_color(k.dim).child(aside));
    const sec = (key, title, items) =>
      v_flex()
        .child(
          h_flex()
            .id(`git-refsec-${key}`)
            .h(26)
            .px(8)
            .gap(6)
            .items_center()
            .cursor_pointer()
            .on_click((_e, cx) => ((this.open[key] = !this.open[key]), cx.notify()))
            .child(Icon(this.open[key] ? "chevron-down" : "chevron-right", { size: 12, color: k.mutedFg }))
            .child(Overline(`${title} · ${items.length}`)),
        )
        .when(this.open[key] !== false, (e) => e.children(items));
    const branches = r.branches.map((b) =>
      row(`git-ref-${b.name}`, b.head ? "check" : "git-branch", b.name, [b.gone ? "upstream gone" : "", b.ahead ? `↑${b.ahead}` : "", b.behind ? `↓${b.behind}` : "", shortAgo(b.at)].filter(Boolean).join("  "), b.head ? null : () => this.askCheckout(b.name), b.head ? k.success : null),
    );
    const remotes = Object.entries(r.remotes).map(([remote, list]) => sec(`remote-${remote}`, remote, list.map((b) => row(`git-ref-${b.name}`, "globe", b.name.slice(remote.length + 1), shortAgo(b.at), () => this.askCheckout(b.name)))));
    const tags = r.tags.slice(0, this.allTags ? undefined : 50).map((t) => row(`git-tag-${t.name}`, "tag", t.name, shortAgo(t.at)));
    const stashes = (this.stashes ?? []).map((s) =>
      h_flex()
        .id(`git-stash-${s.ref}`)
        .min_h(26)
        .px(8)
        .gap(6)
        .items_center()
        .rounded(RADIUS.md)
        .hover((st) => st.bg(k.accent))
        .child(Icon("archive", { size: 13, color: k.mutedFg }))
        .child(div().flex_1().min_w(0).truncate().text_size(TEXT.sm).child(s.subject))
        .child(Button(`git-stash-apply-${s.ref}`, { label: "Apply", variant: "ghost", size: "sm", onClick: (_e, cx) => this.stashAct("apply", s.ref, cx) }))
        .child(Button(`git-stash-pop-${s.ref}`, { label: "Pop", variant: "ghost", size: "sm", onClick: (_e, cx) => this.stashAct("pop", s.ref, cx) }))
        .child(Button(`git-stash-drop-${s.ref}`, { icon: "trash", variant: "ghost", size: "icon-sm", tooltip: "Drop", onClick: () => this.confirm(`Drop ${s.ref}?`, `"${s.subject}" is deleted for good.`, "Drop the stash", (cx) => this.stashAct("drop", s.ref, cx)) })),
    );
    return v_flex()
      .id("git-refs")
      .p(4)
      .gap(4)
      .child(sec("branches", "Branches", branches))
      .children(remotes)
      .child(sec("tags", "Tags", tags))
      .when(stashes.length > 0, (e) => e.child(sec("stashes", "Stashes", stashes)));
  }

  /** The list above and the diff (or a commit) below, the line between them dragged to share the room. */
  body(k, cx) {
    const total = this.bodyH ?? 600;
    const top = this.mode === "refs" ? total : Math.max(90, Math.min(total - 90, total * this.split));
    const list = this.mode === "work" ? this.work(k) : this.mode === "history" ? this.history(k) : this.refsView(k);
    const upper = div()
      .id("git-upper")
      .h(top)
      .flex_none()
      .relative()
      .child(this.mode === "history" ? list : v_flex().id("git-upper-scroll").absolute().inset_0().overflow_y_scrollbar().child(list));
    let el = v_flex()
      .id("git-body")
      .flex_1()
      .min_h(0)
      .on_size_change((size, cx) => {
        const h = size.height / zoom();
        if (Math.abs(h - (this.bodyH ?? 0)) > 1) (this.bodyH = h), cx.notify();
      })
      .child(upper);
    if (this.mode === "refs") return el;
    const handle = followDrag(
      div()
        .id("git-split")
        .h(6)
        .flex_none()
        .cursor_row_resize()
        .border_t_1()
        .border_color(k.border)
        .hover((st) => st.bg(alpha(k.ring, 0.3)))
        .on_mouse_down("left", (e, cx) => {
          this.dragging = { y: e.position.y / zoom(), split: this.split };
          cx.stop_propagation();
        })
        .on_click((e, cx) => {
          if (e.click_count > 1) (this.split = 0.45), setShared(SPLIT, this.split), cx.notify();
        }),
      (e, cx) => {
        if (!this.dragging) return;
        const dy = e.position.y / zoom() - this.dragging.y;
        this.split = Math.max(0.15, Math.min(0.85, this.dragging.split + dy / total));
        cx.notify();
      },
      (cx) => {
        if (!this.dragging) return;
        this.dragging = null;
        setShared(SPLIT, this.split);
        cx.notify();
      },
    );
    const detail = this.mode === "history" ? this.commitDetail(k) : null;
    const files = this.diff.files();
    const lower = v_flex()
      .flex_1()
      .min_h(0)
      .when(Boolean(detail), (e) => e.child(div().flex_none().max_h(220).child(v_flex().id("git-detail-scroll").max_h(220).overflow_y_scrollbar().child(detail))))
      .child(
        this.diffError
          ? Empty({ icon: "triangle-alert", title: "No diff", description: this.diffError })
          : files.length
            ? this.diff.render(cx, { narrow: true })
            : this.mode === "work"
              ? Empty({ icon: "file-diff", title: this.selected ? "Nothing changed here" : "Select a file", description: this.selected ? "A binary file, or a change of mode only." : "Its diff shows here." })
              : this.commit
                ? Empty({ icon: "file-diff", title: this.commit.files ? "Pick a file above, or read them all" : "Reading the commit…", description: "" })
                : div(),
      );
    return el.child(handle).child(lower);
  }

  render(cx) {
    this.cx = cx;
    const k = tokens();
    let body;
    if (!this.root) body = Empty({ icon: "folder-git", title: this.loading ? "Reading the repository…" : "Not in a git repository", description: this.loading ? "" : "Git follows the folder of the agent in front: start one in a repository." });
    else if (this.error && !this.status) body = Empty({ icon: "folder-git", title: "Not a git repository", description: this.error });
    else body = this.body(k, cx);
    const banner = this.error && this.status
      ? h_flex()
          .flex_none()
          .px(10)
          .py(6)
          .gap(8)
          .items_center()
          .bg(alpha(k.destructive, 0.15))
          .text_size(TEXT.sm)
          .child(Icon("triangle-alert", { size: 14, color: k.destructive }))
          .child(div().flex_1().min_w(0).whitespace_normal().child(this.error))
          .child(Button("git-error-x", { icon: "x", variant: "ghost", size: "icon-sm", onClick: (_e, cx) => ((this.error = null), cx.notify()) }))
      : this.busy
        ? h_flex().flex_none().px(10).py(4).gap(8).items_center().bg(alpha(k.info, 0.12)).text_size(TEXT.xs).text_color(k.mutedFg).child(Spinner({ size: 12 })).child(this.busy)
        : null;
    const naming = this.naming
      ? h_flex()
          .flex_none()
          .p(8)
          .gap(6)
          .items_center()
          .border_b_1()
          .border_color(k.border)
          .child(Icon("git-branch", { size: 14, color: k.mutedFg }))
          .child(h_flex().h(28).px(8).flex_1().items_center().rounded(RADIUS.md).border_1().border_color(k.ring).bg(k.background).child(Input.new(this.branchName).flex_1().h_full().text_size(TEXT.sm)))
          .child(Button("git-branch-ok", { label: "Create", size: "sm", onClick: (_e, cx) => this.newBranch(cx) }))
          .child(Button("git-branch-cancel", { icon: "x", variant: "ghost", size: "icon-sm", onClick: (_e, cx) => ((this.naming = null), cx.notify()) }))
      : null;
    return v_flex()
      .id("cockpit-git")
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
      .child(this.header(k))
      .when(Boolean(this.switcher(k)), (e) => e.child(this.switcher(k)))
      .when(Boolean(this.root && this.status), (e) => e.child(this.branchRow(k)))
      .when(Boolean(naming), (e) => e.child(naming))
      .when(Boolean(banner), (e) => e.child(banner))
      .child(body)
      .when(this.mode === "work" && Boolean(this.status), (e) => e.child(this.commitBox(k)))
      .when(Boolean(this.asking), (e) =>
        e.child(
          AlertDialog("git-confirm", {
            title: this.asking.title,
            description: this.asking.description,
            confirmLabel: this.asking.label,
            destructive: true,
            onCancel: (_e, cx) => ((this.asking = null), cx.notify()),
            onConfirm: (_e, cx) => {
              const run = this.asking.run;
              this.asking = null;
              run(cx);
              cx.notify();
            },
          }),
        ),
      )
      .when(Boolean(this.toasts.items.length), (e) => e.child(this.toasts.render()));
  }
}

/** A segmented choice of a few values, shadcn's tabs at the panel's size. */
function TabsLike(k, id, options, value, onPick) {
  return h_flex()
    .id(id)
    .h(26)
    .p(2)
    .gap(2)
    .flex_none()
    .items_center()
    .rounded(RADIUS.md)
    .bg(k.muted)
    .children(
      options.map(([v, label]) =>
        h_flex()
          .id(`${id}-${v}`)
          .h_full()
          .px(8)
          .items_center()
          .rounded(RADIUS.sm)
          .cursor_pointer()
          .text_size(TEXT.xs)
          .font_medium()
          .text_color(v === value ? k.foreground : k.mutedFg)
          .when(v === value, (e) => e.bg(k.background).shadow_sm())
          .when(v !== value, (e) => e.hover((s) => s.text_color(k.foreground)))
          .on_click((_e, cx) => onPick(v, cx))
          .child(label),
      ),
    );
}
