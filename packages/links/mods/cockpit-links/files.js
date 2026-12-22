// The side panel's Files: the chat agent's folder as a tree, opened down to the repositories it works in, those marked
// (one outside the folder listed above it), every changed file marked by its git status and what git ignores dimmed;
// a filter that finds any file of the project, a menu to make, rename, duplicate and trash files, and the file shown in
// cockpit's editor marked. A single click opens a file in a temporary tab, a double click keeps it, ⌥-click opens it in
// the person's own editor.

import { div } from "gpui-kit";
import { h_flex, v_flex, Scrollbar, InputState, Input } from "gpui-base";
import { exec, watchFolder, shared, setShared, settings, window as win } from "herdr";
import * as hub from "./hub.js";
import { windowHidden } from "./front.js";
import { tokens, TEXT, RADIUS, Icon, Button, Empty, Skeleton, Toaster, AlertDialog, SearchField, openMenu, dragPaths, ownKeystroke } from "./ui.js";
import { openCode, openOutside, CODE_PANEL, REVEAL, askTarget } from "./code.js";
import { where, whereKey, reposOf, statusOf } from "./projects.js";
import { projectFiles, forgetListing } from "./goto.js";
import { rank, pieces } from "./match.js";
import { openPanel } from "./status.js";
import { take } from "./person.js";
import { hint } from "./keymap.js";

/** The most entries listed in one folder. */
const PER_FOLDER = 500;
const ROW = 28;
/** A folder Files asks Search to look in: {folder, at}. */
export const SEARCH_IN = "cockpit.search.in";

/** Windows folder names share separators and omit trailing separators except at a bare root. */
const folderPath = (path) => {
  if (win()?.platform !== "windows" || !path) return path;
  const slash = path.replace(/\\/g, "/");
  return /^(?:[a-z]:)?\/$/i.test(slash) ? slash : slash.replace(/\/+$/, "");
};

/** Windows path identity ignores case; displayed paths keep their spelling. */
const pathKey = (path) => win()?.platform === "windows" ? folderPath(path)?.toLowerCase() : path;
const below = (path) => path.endsWith("/") ? path : `${path}/`;

/** Lists a folder, folders first: [{name, dir}], `.git` left out; `full` when it held more than PER_FOLDER. */
async function listing(path) {
  const script =
    'n=0; for p in "$1"/* "$1"/.[!.]* "$1"/..?*; do [ -e "$p" ] || [ -L "$p" ] || continue; name=${p##*/}; [ "$name" = .git ] && continue; if [ -d "$p" ]; then kind=d; else kind=f; fi; printf "%s\\0%s\\0" "$kind" "$name"; n=$((n+1)); [ "$n" -ge ' +
    PER_FOLDER +
    ' ] && break; done; test -d "$1"';
  const r = await exec(await hub.tool("sh"), ["-c", hub.shellScript(script), "files", path]);
  if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
  const parts = r.stdout.split("\0");
  const out = [];
  for (let i = 0; i + 1 < parts.length; i += 2) out.push({ name: parts[i + 1], dir: parts[i] === "d" });
  out.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
  out.full = out.length >= PER_FOLDER;
  return out;
}

const CODE = /\.(js|mjs|cjs|jsx|ts|tsx|rs|go|py|rb|ex|exs|heex|java|kt|swift|c|h|cc|cpp|hpp|cs|php|lua|zig|dart|scala|clj|erl|hs|vue|svelte|css|scss|html|sql)$/i;
const IMAGE = /\.(png|jpe?g|gif|webp|svg|ico|bmp|avif)$/i;
const DATA = /\.(json|jsonc|ya?ml|toml|ini|env|lock|xml|csv|tsv)$/i;
const SHELL = /\.(sh|bash|zsh|fish)$|^(Makefile|Dockerfile|Justfile)$/i;

/** A file's icon by its name: code, picture, data, script or text. */
export function fileIcon(name) {
  if (IMAGE.test(name)) return "image";
  if (CODE.test(name)) return "code";
  if (SHELL.test(name)) return "terminal";
  if (DATA.test(name)) return "table";
  return "file-text";
}

/**
 * The marks of a tree from its repositories' changes: each changed file's status by its path, and how many changes sit
 * under each folder up to its repository's top.
 */
export function marksOf(changes) {
  const files = new Map();
  const under = new Map();
  for (const { root, files: list } of changes) {
    const base = folderPath(root);
    for (const f of list) {
      const path = `${below(base)}${f.path}`;
      files.set(pathKey(path), f.status);
      for (let dir = path; dir.length > base.length;) {
        dir = dir.slice(0, dir.lastIndexOf("/"));
        if (dir.length < base.length) dir = base;
        under.set(pathKey(dir), (under.get(pathKey(dir)) ?? 0) + 1);
      }
    }
  }
  return { files, under };
}

/** The folders to open for the repositories the agent works in: the way down from `root` to each under it, and each. */
export function pathsTo(root, repos) {
  const open = new Set();
  root = folderPath(root);
  const prefix = below(root);
  for (const repo of repos) {
    const path = folderPath(repo.path);
    if (!pathKey(path).startsWith(below(pathKey(root)))) {
      open.add(path);
      continue;
    }
    let dir = root;
    for (const part of path.slice(prefix.length).split("/")) {
      dir = `${below(dir)}${part}`;
      open.add(dir);
    }
  }
  return open;
}

/** The repositories the agent works in outside `root`: listed above its tree, each as a folder of its own. */
export function outside(root, repos) {
  return (repos ?? []).filter((r) => pathKey(r.path) !== pathKey(root) && !pathKey(r.path).startsWith(below(pathKey(root))));
}

/** The folders to open so a file shows: each folder between `root` and it. */
export function foldersTo(root, path) {
  root = folderPath(root);
  path = folderPath(path);
  // macOS names /tmp as /private/tmp too: either spelling finds the file.
  const bare = (p) => p.replace(/^\/private(?=\/)/, "");
  if (bare(path).startsWith(`${bare(root)}/`) && !path.startsWith(`${root}/`)) path = root + bare(path).slice(bare(root).length);
  const prefix = below(root);
  if (!pathKey(path).startsWith(below(pathKey(root)))) return [];
  const out = [];
  let dir = root;
  for (const part of path.slice(prefix.length).split("/").slice(0, -1)) {
    dir = `${below(dir)}${part}`;
    out.push(dir);
  }
  return out;
}

/** A name a file or folder can take: no slash, not empty, not "." or "..". */
export const validName = (name) => Boolean(name) && !name.includes("/") && !(win()?.platform === "windows" && /[\\:]/.test(name)) && name !== "." && name !== ".." && !name.includes("\0");

// Shell steps that write: each refuses to overwrite what is there (exit 3).
const MAKE_FILE = '[ -e "$1" ] && exit 3; : > "$1"';
const MAKE_DIR = '[ -e "$1" ] && exit 3; mkdir "$1"';
const MOVE = '[ -e "$2" ] && exit 3; mv "$1" "$2"';
const COPY = '[ -e "$2" ] && exit 3; cp -R "$1" "$2"';
const TRASH = 'if command -v osascript >/dev/null 2>&1; then osascript -e "on run argv" -e "tell application \\"Finder\\" to delete POSIX file (item 1 of argv)" -e "end run" "$1" >/dev/null; else mkdir -p "$HOME/.Trash" && mv "$1" "$HOME/.Trash/"; fi';
/** Windows' Recycle Bin, through .NET; the path goes in an environment variable, so no file name reaches PowerShell as code.
 *  Only fixed drives: elsewhere (network, USB) the shell deletes for good without asking. Its error dialogs can still appear. */
const RECYCLE = "P=\"$1\" powershell.exe -NoProfile -NonInteractive -Command 'try { Add-Type -AssemblyName Microsoft.VisualBasic; $d = [IO.DriveInfo]::new([IO.Path]::GetPathRoot([IO.Path]::GetFullPath($env:P))); if ($d.DriveType -ne \"Fixed\") { throw \"$($d.Name) has no Recycle Bin\" }; $f = [Microsoft.VisualBasic.FileIO.FileSystem]; $u = [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs; $r = [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin; if (Test-Path -LiteralPath $env:P -PathType Container) { $f::DeleteDirectory($env:P, $u, $r) } else { $f::DeleteFile($env:P, $u, $r) } } catch { [Console]::OutputEncoding = [Text.Encoding]::UTF8; [Console]::Error.WriteLine($_.Exception.Message); exit 1 }'";
/** Where a trashed file goes, as the menus and toasts name it. */
const bin = () => (win()?.platform === "windows" ? "the Recycle Bin" : "the Trash");

export default class Files {
  init(_props, cx) {
    this.entries = new Map();
    this.open = new Set();
    this.ignored = new Set();
    this.marks = { files: new Map(), under: new Map() };
    this.filter = InputState.new({ placeholder: "Find a file" });
    this.filter.on("change", (_e, cx) => (this.filtered(cx), cx.notify()));
    this.naming = null; // {kind: file | folder | rename | duplicate, dir, path}
    this.name = InputState.new({ placeholder: "Name" });
    this.name.on("submit", (_e, cx) => this.finishNaming(cx));
    this.toasts = new Toaster();
    this.refresh(cx);
    // A watch tells when the tree changes; the slow timer covers a folder no watch can follow.
    cx.timer.every(15_000, (cx) => windowHidden() || this.refresh(cx));
  }

  /** Lists the open folders again and the repositories' changes; a new place starts the tree over. */
  refresh(cx) {
    const w = where();
    const key = whereKey(w);
    if (key !== this.key) {
      const same = w.cwd === this.root;
      this.key = key;
      this.root = w.cwd;
      this.repos = w.repos;
      if (!same) {
        this.entries = new Map();
        this.open = new Set();
        this.watch(cx);
      }
      // The way to each repository the agent works in opens, its own folder too.
      for (const dir of pathsTo(w.cwd ?? "", w.repos)) this.open.add(pathKey(dir));
    }
    if (!this.root || this.loading) return;
    this.loading = true;
    const root = this.root;
    cx.spawn(async (cx) => {
      try {
        for (const dir of [root, ...this.open]) {
          const list = await listing(dir).catch(() => null);
          if (this.root !== root) return;
          if (list) this.entries.set(pathKey(dir), list);
          else if (dir !== root) this.open.delete(pathKey(dir));
        }
        const repos = await reposOf({ cwd: root, repos: this.repos });
        this.top = repos[0]?.path ?? null;
        const changes = [];
        for (const r of repos) {
          const s = await statusOf(r.path, 2000);
          if (s) changes.push({ root: r.path, files: s.files });
        }
        await this.readIgnored();
        if (this.root === root) {
          this.marks = marksOf(changes);
          this.error = null;
        }
      } catch (e) {
        this.error = String(e?.message ?? e);
      } finally {
        this.loading = false;
        cx.notify();
      }
    });
  }

  /** Which of the entries listed git ignores, asked of the repository they sit in. */
  async readIgnored() {
    const paths = [...this.entries.entries()].flatMap(([dir, list]) => list.map((e) => `${below(folderPath(dir))}${e.name}`));
    if (!paths.length || !this.top) return;
    const r = await exec(await hub.tool("sh"), ["-c", hub.shellScript('cd "$1" && shift && printf "%s\\0" "$@" | git check-ignore -z --stdin'), "ignored", this.top, ...paths.slice(0, 3000)]).catch(() => null);
    this.ignored = new Set(String(r?.stdout ?? "").split("\0").filter(Boolean).map(pathKey));
  }

  /** Follows changes under the folder: a burst of them reads the tree once. */
  watch(cx) {
    const root = this.root;
    this.watching?.cancel?.();
    if (!root) return;
    cx.spawn(async (cx) => {
      for (;;) {
        const pending = watchFolder(root);
        this.watching = pending;
        const changed = await pending.catch(() => null);
        if (this.root !== root || !changed?.length) return;
        forgetListing(this.top ?? root);
        await new Promise((resolve) => cx.timer.after(300, resolve));
        if (!windowHidden()) this.refresh(cx);
      }
    });
  }

  close() {
    this.watching?.cancel?.();
  }

  /** Opens or closes a folder, by its full path; an opened one is listed now. */
  toggle(dir, cx) {
    if (this.open.has(pathKey(dir))) {
      for (const f of [...this.open]) if (f === pathKey(dir) || f.startsWith(below(pathKey(dir)))) this.open.delete(f);
      return cx.notify();
    }
    this.load(dir, cx);
  }

  load(dir, cx) {
    this.open.add(pathKey(dir));
    const root = this.root;
    cx.spawn(async (cx) => {
      const list = await listing(dir).catch(() => null);
      if (this.root !== root) return;
      if (list) this.entries.set(pathKey(dir), list);
      else this.open.delete(pathKey(dir));
      await this.readIgnored();
      cx.notify();
    });
    cx.notify();
  }

  /** Shows a file in the tree: its folders opened and its row marked. */
  reveal(path, cx) {
    path = folderPath(path);
    const dirs = foldersTo(this.root ?? "", path);
    for (const dir of dirs) if (!this.open.has(pathKey(dir))) this.load(dir, cx);
    this.picked = dirs.length ? `${dirs.at(-1)}/${path.slice(path.lastIndexOf("/") + 1)}` : path;
    cx.notify();
  }

  /** The filter's matches among every file of the project. */
  filtered(cx) {
    const q = this.filter.value().trim();
    if (!q) return (this.found = null);
    const base = this.top ?? this.root;
    if (!base) return;
    if (this.listing?.root !== base) {
      this.listing = { root: base, paths: null };
      cx.spawn(async (cx) => {
        const files = await projectFiles(base).catch(() => null);
        if (this.listing?.root === base) this.listing = { root: base, ...files };
        this.filtered(cx);
        cx.notify();
      });
      return;
    }
    if (this.listing.paths) this.found = { base, ...rank(this.listing.paths, q, { limit: 200, lower: this.listing.lower }) };
  }

  /**
   * The tree's rows as drawn, depth first through the open folders: the repositories outside the folder first, as
   * folders named by their place, then the folder's own entries; a name being typed for a new entry in its folder.
   */
  rows() {
    const out = [];
    const making = this.naming && (this.naming.kind === "file" || this.naming.kind === "folder") ? this.naming.dir : null;
    const walk = (dir, depth) => {
      if (making && pathKey(making) === pathKey(dir)) out.push({ naming: true, depth, path: `${dir}/` });
      const list = this.entries.get(pathKey(dir)) ?? [];
      for (const e of list) {
        const path = `${below(folderPath(dir))}${e.name}`;
        out.push({ ...e, path, depth });
        if (e.dir && this.open.has(pathKey(path))) walk(path, depth + 1);
      }
      if (list.full) out.push({ more: true, depth, path: `${dir}/…` });
    };
    const home = this.root?.match(/^\/(Users|home)\/[^/]+/)?.[0];
    for (const r of outside(this.root, this.repos)) {
      out.push({ name: home && r.path.startsWith(`${home}/`) ? `~${r.path.slice(home.length)}` : r.path, dir: true, path: r.path, depth: 0 });
      if (this.open.has(pathKey(r.path))) walk(r.path, 1);
    }
    walk(this.root, 0);
    return out;
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Making, renaming, trashing

  startNaming(kind, path, cx) {
    const making = kind === "file" || kind === "folder";
    const dir = making && this.isDir(path) ? path : path.slice(0, path.lastIndexOf("/"));
    if (making && dir !== this.root && !this.open.has(pathKey(dir))) this.load(dir, cx);
    this.naming = { kind, dir, path };
    const name = path.slice(path.lastIndexOf("/") + 1);
    this.name.set_value(kind === "rename" ? name : kind === "duplicate" ? name.replace(/(\.[^.]*)?$/, " copy$1") : "");
    this.name.focus();
    cx.notify();
  }

  isDir(path) {
    const dir = path.slice(0, path.lastIndexOf("/"));
    return path === this.root || Boolean((this.entries.get(pathKey(dir)) ?? []).find((e) => `${below(folderPath(dir))}${e.name}` === path)?.dir);
  }

  finishNaming(cx) {
    const n = this.naming;
    const name = this.name.value().trim();
    if (!n) return;
    if (!validName(name)) return this.toasts.push(cx, "Not a name a file can take", { kind: "error" });
    const target = `${n.dir}/${name}`;
    const [script, args] = n.kind === "file" ? [MAKE_FILE, [target]] : n.kind === "folder" ? [MAKE_DIR, [target]] : n.kind === "rename" ? [MOVE, [n.path, target]] : [COPY, [n.path, target]];
    this.naming = null;
    cx.spawn(async (cx) => {
      const r = await exec(await hub.tool("sh"), ["-c", hub.shellScript(script), "files", ...args]).catch((e) => ({ code: 1, stderr: String(e) }));
      if (r.code === 3) this.toasts.push(cx, `${name} is already there`, { kind: "error" });
      else if (r.code !== 0) this.toasts.push(cx, "Not done", { kind: "error", description: (r.stderr ?? "").trim() });
      else {
        if (n.kind === "file") openCode(target);
        this.picked = target;
      }
      this.refresh(cx);
    });
    cx.notify();
  }

  trash(path, cx) {
    cx.spawn(async (cx) => {
      const r = await exec(await hub.tool("sh"), ["-c", hub.shellScript(win()?.platform === "windows" ? RECYCLE : TRASH), "files", path]).catch((e) => ({ code: 1, stderr: String(e) }));
      if (r.code !== 0) this.toasts.push(cx, `Not moved to ${bin()}`, { kind: "error", description: (r.stderr ?? "").trim() });
      else this.toasts.push(cx, `${path.split("/").pop()} is in ${bin()}`, { kind: "success", description: win()?.platform === "windows" ? "Put it back from the Recycle Bin." : "Put it back from the Trash in Finder." });
      this.refresh(cx);
    });
  }

  relative(path) {
    const base = this.top ?? this.root;
    return base && path.startsWith(`${base}/`) ? path.slice(base.length + 1) : path;
  }

  menu(e) {
    const p = e.path;
    openMenu([
      { label: "New file…", icon: "file-plus", command: `files:new-file:${p}` },
      { label: "New folder…", icon: "folder", command: `files:new-folder:${p}` },
      "separator",
      { label: "Rename…", icon: "pencil", command: `files:rename:${p}` },
      { label: "Duplicate…", icon: "copy", command: `files:duplicate:${p}` },
      { label: "Copy path", icon: "copy", command: `files:copy:${p}` },
      { label: "Copy relative path", icon: "copy", command: `files:copy:${this.relative(p)}` },
      { label: "Reveal in Finder", icon: "folder", command: `files:finder:${p}` },
      e.dir ? { label: "Find in this folder…", icon: "search", command: `files:find-in:${p}` } : { label: "Open in your editor", icon: "external", command: `files:outside:${p}` },
      { label: "Ask the agent about this", icon: "message-square", command: `files:ask:${p}` },
      "separator",
      { label: `Move to ${bin()}…`, icon: "trash", command: `files:trash:${p}`, destructive: true },
    ], { width: 230 });
  }

  /** A row's menu picks, each by its key: a command from elsewhere only filters the tree or opens Search. */
  command(c, cx, key = null) {
    const arg = (p) => (c.startsWith(p) ? c.slice(p.length) : null);
    let a;
    if ((a = arg("files:find-in:"))) {
      setShared(SEARCH_IN, { folder: this.relative(a), at: Date.now() });
      openPanel("search");
    } else if ((a = arg("files:filter:")) !== null) {
      this.filter.set_value(a);
      this.filtered(cx);
    } else if (!c.startsWith("files:") || !take(c, key)) return;
    else if ((a = arg("files:new-file:"))) this.startNaming("file", a, cx);
    else if ((a = arg("files:new-folder:"))) this.startNaming("folder", a, cx);
    else if ((a = arg("files:rename:"))) this.startNaming("rename", a, cx);
    else if ((a = arg("files:duplicate:"))) this.startNaming("duplicate", a, cx);
    else if ((a = arg("files:copy:"))) cx.write_to_clipboard(a);
    else if ((a = arg("files:finder:"))) this.finder(a);
    else if ((a = arg("files:outside:"))) this.outside(a);
    else if ((a = arg("files:ask:"))) this.ask(a, cx);
    else if ((a = arg("files:trash:"))) this.askTrash(a);
    cx.notify();
  }

  finder(path) {
    exec(win()?.platform === "windows" ? "explorer.exe" : "open", win()?.platform === "windows" ? ["/select,", path.replace(/\//g, "\\")] : ["-R", path]).catch(() => {});
  }

  outside(path) {
    openOutside(path);
  }

  askTrash(path) {
    this.asking = { path };
  }

  ask(path, cx) {
    cx.spawn(async (cx) => {
      const target = await askTarget();
      const rel = this.relative(path);
      const review = { scope: "file", repo: this.top ?? this.root, comments: [{ path: rel, line: 1, code: "", text: `About ${rel}:` }], ...(target.name ? { to: target.name } : {}) };
      const r = await hub.act("review", "send", [target.handle, review]).catch((e) => ({ error: String(e?.message ?? e) }));
      this.toasts.push(cx, r?.error ? "Not sent" : `Sent to ${target.name ?? "the agent"}`, { kind: r?.error ? "error" : "success" });
    });
  }

  key(e) {
    const k = e.keystroke;
    if (k === "escape" && this.naming) return (this.naming = null), true;
    if (k === "escape" && this.filter.value()) return this.filter.set_value(""), (this.found = null), true;
    if (k === "escape" && this.asking) return (this.asking = null), true;
    if (ownKeystroke(k) === "cmd-f") return this.filter.focus(), true;
    return false;
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Drawing

  render(cx) {
    const k = tokens();
    const reveal = shared(REVEAL);
    if (reveal?.at && reveal.at !== this.revealed) {
      this.revealed = reveal.at;
      cx.timer.after(0, (cx) => this.reveal(reveal.path, cx));
    }
    const bare = (p) => pathKey(p?.replace(/^\/private(?=\/)/, "")) ?? null;
    const shown = bare(shared(CODE_PANEL)?.file);
    const repos = new Set((this.repos ?? []).map((r) => pathKey(r.path)));
    const colour = { A: k.success, M: k.info, D: k.destructive, U: k.destructive };
    const openFile = (abs, ev) => (ev.modifiers?.alt ? openOutside(abs) : openCode(abs, { temporary: ev.click_count < 2 }));
    const namingRow = (depth) =>
      h_flex()
        .h(ROW)
        .flex_none()
        .pl(8 + depth * 16 + 18)
        .pr(8)
        .gap(6)
        .items_center()
        .child(Icon(this.naming.kind === "folder" ? "folder" : "file-text", { size: 14, color: k.mutedFg }))
        .child(h_flex().h(24).px(6).flex_1().items_center().rounded(RADIUS.sm).border_1().border_color(k.ring).bg(k.background).child(Input.new(this.name).flex_1().h_full().text_size(TEXT.sm)));
    const row = (e) => {
      if (e.naming) return namingRow(e.depth);
      if (e.more) return div().h(24).pl(8 + e.depth * 16 + 18).text_size(TEXT.xs).text_color(k.dim).child(`Only the first ${PER_FOLDER} entries of this folder show`);
      const abs = e.path;
      if (this.naming && (this.naming.kind === "rename" || this.naming.kind === "duplicate") && this.naming.path === abs) return namingRow(e.depth);
      const status = this.marks.files.get(pathKey(abs));
      const changed = this.marks.under.get(pathKey(abs)) ?? 0;
      const worked = e.dir && repos.has(pathKey(abs));
      const on = bare(abs) === shown || pathKey(abs) === pathKey(this.picked);
      return dragPaths(h_flex().id(`file-${abs}`), [abs])
        .h(ROW)
        .flex_none()
        .pl(8 + e.depth * 16)
        .pr(8)
        .gap(6)
        .items_center()
        .relative()
        .rounded(RADIUS.md)
        .cursor_pointer()
        .text_size(TEXT.base)
        .text_color(status ? colour[status] : k.foreground)
        .when(this.ignored.has(pathKey(abs)), (el) => el.opacity(0.45))
        .when(on, (el) => el.bg(k.selected).child(div().absolute().left(0).top(5).bottom(5).w(2).rounded(1).bg(k.ring)))
        .when(!on, (el) => el.hover((s) => s.bg(k.accent)))
        .tooltip(worked ? `${abs} — the agent works here` : abs)
        .on_click((ev, cx) => {
          this.picked = abs;
          if (e.dir) this.toggle(abs, cx);
          else openFile(abs, ev);
          cx.notify();
        })
        .on_mouse_down("right", (_ev, cx) => {
          cx.stop_propagation();
          this.menu(e);
        })
        .child(div().w(12).flex_none().when(e.dir, (el) => el.child(Icon(this.open.has(pathKey(abs)) ? "chevron-down" : "chevron-right", { size: 12, color: k.dim }))))
        .child(Icon(e.dir ? (worked ? "folder-git" : "folder") : fileIcon(e.name), { size: 14, color: worked ? k.foreground : k.mutedFg }))
        .child(div().flex_1().min_w(0).truncate().when(worked, (el) => el.font_medium()).child(e.name))
        .when(e.dir && changed > 0, (el) => el.child(div().id(`file-${abs}-n`).flex_none().size(6).rounded(3).bg(k.info).tooltip(`${changed} change${changed === 1 ? "" : "s"} inside`)))
        .when(Boolean(status), (el) => el.child(div().flex_none().w(12).text_size(TEXT.xs).font_family(settings().font_family ?? "Menlo").font_semibold().child(status)));
    };
    const found = this.filter.value().trim() ? this.found : null;
    const foundRow = (m, i) => {
      const abs = `${found.base}/${m.path}`;
      const slash = m.path.lastIndexOf("/");
      const name = m.path.slice(slash + 1);
      return dragPaths(h_flex().id(`found-${i}`), [abs])
        .h(ROW)
        .flex_none()
        .px(8)
        .gap(6)
        .items_center()
        .rounded(RADIUS.md)
        .cursor_pointer()
        .hover((s) => s.bg(k.accent))
        .on_click((ev, cx) => (openFile(abs, ev), cx.notify()))
        .child(Icon(fileIcon(name), { size: 14, color: k.mutedFg }))
        .child(h_flex().flex_none().text_size(TEXT.base).children(pieces(name, m.name).map(([t, hit]) => div().when(hit, (x) => x.text_color(k.ring).font_semibold()).child(t))))
        .child(div().flex_1().min_w(0).truncate().text_size(TEXT.xs).text_color(k.dim).child(slash >= 0 ? m.path.slice(0, slash) : ""));
    };
    const rows = found ? [] : this.rows();
    const list = found ? found.matches.map(foundRow) : rows.map(row);
    const empty = !this.root
      ? Empty({ icon: "folder", title: "No folder", description: "Files follow the agent's folder: start an agent in one." })
      : this.loading && !rows.length && !found
        ? v_flex().p(12).gap(8).children([0.5, 0.7, 0.4, 0.6].map((w) => Skeleton({ w: `${w * 100}%`, h: 14 })))
        : found && !found.matches.length
          ? Empty({ icon: "search", title: "No file matches", description: "" })
          : !list.length
            ? Empty({ icon: "folder", title: this.error ? "Cannot list this folder" : "No files", description: this.error ?? "" })
            : null;
    return v_flex()
      .id("cockpit-files")
      .size_full()
      .min_h(0)
      .relative()
      .bg(k.canvas)
      .text_color(k.foreground)
      .on_key_down((e, cx) => {
        if (this.key(e)) {
          cx.stop_propagation();
          cx.notify();
        }
      })
      .child(
        h_flex()
          .h(42)
          .flex_none()
          .pl(14)
          .pr(6)
          .gap(4)
          .items_center()
          .border_b_1()
          .border_color(k.border)
          .child(div().font_semibold().child("Files"))
          .child(div().flex_1().min_w(0).pl(4).truncate().text_size(TEXT.xs).text_color(k.dim).child(this.root ? this.root.split("/").pop() : ""))
          .child(Button("files-new", { icon: "file-plus", variant: "ghost", size: "icon-sm", tooltip: "New file", onClick: (_e, cx) => this.root && this.startNaming("file", this.root, cx) }))
          .child(Button("files-reveal", { icon: "scan-eye", variant: "ghost", size: "icon-sm", tooltip: "Show the file open in the editor", onClick: (_e, cx) => shown && this.reveal(shown, cx) }))
          .child(Button("files-search", { icon: "search", variant: "ghost", size: "icon-sm", tooltip: hint("Search the project", "cockpit.search"), onClick: () => openPanel("search") })),
      )
      .child(h_flex().flex_none().px(8).py(6).child(SearchField(this.filter, { active: Boolean(this.filter.value()) })))
      .child(
        div()
          .flex_1()
          .min_h(0)
          .relative()
          .when(Boolean(empty), (el) => el.child(empty))
          .when(!empty, (el) => el.child(v_flex().id("cockpit-files-list").absolute().inset_0().overflow_y_scroll().px(4).pb(8).children(list)).child(Scrollbar.vertical("cockpit-files-list").absolute().inset_0())),
      )
      .when(Boolean(this.asking), (el) =>
        el.child(
          AlertDialog("files-trash", {
            title: `Move ${this.asking.path.split("/").pop()} to ${bin()}?`,
            description: win()?.platform === "windows" ? "The Recycle Bin keeps it until it is emptied." : "Finder's Trash keeps it until it is emptied.",
            confirmLabel: `Move to ${bin()}`,
            destructive: true,
            onCancel: (_e, cx) => ((this.asking = null), cx.notify()),
            onConfirm: (_e, cx) => {
              const path = this.asking.path;
              this.asking = null;
              this.trash(path, cx);
              cx.notify();
            },
          }),
        ),
      )
      .when(Boolean(this.toasts.items.length), (el) => el.child(this.toasts.render()));
  }
}
