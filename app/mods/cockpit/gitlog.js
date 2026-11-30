// The Git panel's reading of git: the log and its lane graph, the refs, `status --porcelain=v2`, line counts, and one
// hunk of a patch cut out to stage it. Pure, for the panel and its tests.

const US = "\x1f";
const RS = "\x1e";

/** The log's format: sha, parents, author, time, subject, the refs on it. */
export const LOG_FORMAT = "%H%x1f%P%x1f%an%x1f%at%x1f%s%x1f%D%x1e";

/** `git log --format=LOG_FORMAT` read into commits: [{sha, parents, author, at (ms), subject, refs}]. */
export function parseLog(stdout) {
  const out = [];
  for (const rec of String(stdout ?? "").split(RS)) {
    const f = rec.replace(/^\n/, "").split(US);
    if (f.length < 5 || !/^[0-9a-f]{7,64}$/.test(f[0])) continue;
    out.push({ sha: f[0], parents: f[1] ? f[1].split(" ") : [], author: f[2], at: Number(f[3]) * 1000, subject: f[4], refs: refsOf(f[5] ?? "") });
  }
  return out;
}

/** `%D` read into refs: [{name, kind: head | branch | remote | tag}], the checked-out branch marked `head`. */
export function refsOf(decoration) {
  const out = [];
  for (const raw of decoration.split(", ").map((s) => s.trim()).filter(Boolean)) {
    if (raw === "HEAD") continue;
    if (raw.startsWith("HEAD -> ")) out.push({ name: raw.slice(8), kind: "head" });
    else if (raw.startsWith("tag: ")) out.push({ name: raw.slice(5), kind: "tag" });
    else if (raw.endsWith("/HEAD")) continue;
    else if (raw.includes("/")) out.push({ name: raw, kind: "remote" });
    else out.push({ name: raw, kind: "branch" });
  }
  return out;
}

/**
 * The graph's rows: per commit its lane, colour and the segments drawn in its row, each `[x0, y0, x1, y1, colour]` in
 * lanes and row heights (0 top, 0.5 the node, 1 bottom), and `width` the lanes in use. A lane that ends stays empty
 * below, so lines passing it stay straight; a merge opens a lane for each parent not already on one.
 */
export function lanes(commits) {
  const active = []; // the sha each lane waits for, null when free
  const colour = []; // each lane's colour, kept while it lives
  let next = 0;
  let width = 0;
  const free = () => {
    const i = active.indexOf(null);
    return i < 0 ? active.length : i;
  };
  const rows = [];
  for (const c of commits) {
    let lane = active.indexOf(c.sha);
    // A commit no lane waits for (a branch's tip) starts its line at its node.
    const came = lane >= 0;
    if (!came) {
      lane = free();
      active[lane] = c.sha;
      colour[lane] = next++;
    }
    const segs = [];
    const mine = colour[lane];
    // Above the node: lanes waiting for this commit come in to it, the others pass by.
    for (let j = 0; j < active.length; j++) {
      if (active[j] === null) continue;
      if (active[j] !== c.sha) segs.push([j, 0, j, 1, colour[j]]);
      else {
        if (came) segs.push([j, 0, lane, 0.5, colour[j]]);
        if (j !== lane) active[j] = null;
      }
    }
    const [first, ...others] = c.parents;
    active[lane] = first ?? null;
    if (first) segs.push([lane, 0.5, lane, 1, mine]);
    for (const p of others) {
      let at = active.indexOf(p);
      if (at < 0) {
        at = free();
        active[at] = p;
        colour[at] = next++;
      }
      segs.push([lane, 0.5, at, 1, colour[at]]);
    }
    while (active.length && active.at(-1) === null) active.pop();
    width = Math.max(width, lane + 1, ...segs.map((s) => Math.max(s[0], s[2]) + 1));
    rows.push({ sha: c.sha, lane, colour: mine, merge: c.parents.length > 1, segs });
  }
  return { rows, width };
}

/** `for-each-ref --format=REF_FORMAT` fields. */
export const REF_FORMAT = "%(refname)%1f%(upstream:short)%1f%(upstream:track)%1f%(committerdate:unix)%1f%(subject)%1f%(HEAD)%1e";

/** `for-each-ref` read into {branches, remotes: {name: [...]}, tags}: each {name, upstream, ahead, behind, gone, at, subject, head}. */
export function parseRefs(stdout) {
  const out = { branches: [], remotes: {}, tags: [] };
  for (const rec of String(stdout ?? "").split(RS)) {
    const f = rec.replace(/^\n/, "").split(US);
    if (f.length < 6) continue;
    const [ref, upstream, track, at, subject, head] = f;
    const ahead = Number(/ahead (\d+)/.exec(track)?.[1] ?? 0);
    const behind = Number(/behind (\d+)/.exec(track)?.[1] ?? 0);
    const row = { name: "", upstream: upstream || null, ahead, behind, gone: track.includes("gone"), at: Number(at) * 1000, subject, head: head.trim() === "*" };
    if (ref.startsWith("refs/heads/")) out.branches.push({ ...row, name: ref.slice(11) });
    else if (ref.startsWith("refs/tags/")) out.tags.push({ ...row, name: ref.slice(10) });
    else if (ref.startsWith("refs/remotes/") && !ref.endsWith("/HEAD")) {
      const name = ref.slice(13);
      const remote = name.slice(0, name.indexOf("/"));
      (out.remotes[remote] ??= []).push({ ...row, name });
    }
  }
  out.tags.sort((a, b) => b.at - a.at);
  return out;
}

/**
 * `git status --porcelain=v2 --branch -z` read into {branch, upstream, ahead, behind, staged, unstaged, conflicts}: each
 * file {path, from, mark}, `mark` one letter (M, A, D, R, U, ?).
 */
export function parseStatus(stdout) {
  const out = { branch: null, oid: null, upstream: null, ahead: 0, behind: 0, staged: [], unstaged: [], conflicts: [] };
  const parts = String(stdout ?? "").split("\0");
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i];
    if (!e) continue;
    if (e.startsWith("# branch.head ")) out.branch = e.slice(14) === "(detached)" ? null : e.slice(14);
    else if (e.startsWith("# branch.oid ")) out.oid = e.slice(13) === "(initial)" ? null : e.slice(13);
    else if (e.startsWith("# branch.upstream ")) out.upstream = e.slice(18);
    else if (e.startsWith("# branch.ab ")) {
      const m = /\+(\d+) -(\d+)/.exec(e);
      if (m) [out.ahead, out.behind] = [Number(m[1]), Number(m[2])];
    } else if (e[0] === "1" || e[0] === "2") {
      const f = e.split(" ");
      const xy = f[1];
      const path = f.slice(e[0] === "1" ? 8 : 9).join(" ");
      const from = e[0] === "2" ? parts[++i] : null;
      if (xy[0] !== ".") out.staged.push({ path, from, mark: e[0] === "2" ? "R" : xy[0] });
      if (xy[1] !== ".") out.unstaged.push({ path, from: null, mark: xy[1] });
    } else if (e[0] === "u") out.conflicts.push({ path: e.split(" ").slice(10).join(" "), from: null, mark: "U" });
    else if (e[0] === "?") out.unstaged.push({ path: e.slice(2), from: null, mark: "?" });
  }
  return out;
}

/** Lines added and removed per path from `git diff --numstat -z`: {path: {add, del, binary}}. */
export function parseNumstat(stdout) {
  const out = {};
  const parts = String(stdout ?? "").split("\0");
  for (let i = 0; i < parts.length; i++) {
    const m = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(parts[i]);
    if (!m) continue;
    // A rename names no path on its own line: the old and new ones follow.
    const path = m[3] === "" ? ((i += 2), parts[i]) : m[3];
    out[path] = { add: Number(m[1]) || 0, del: Number(m[2]) || 0, binary: m[1] === "-" };
  }
  return out;
}

/** A file's patch cut in its header and its hunks: {head: [lines], hunks: [[lines]]}. */
export function splitPatch(patch) {
  const lines = String(patch ?? "").replace(/\n$/, "").split("\n");
  const head = [];
  const hunks = [];
  for (const l of lines) {
    if (l.startsWith("@@")) hunks.push([l]);
    else if (hunks.length) hunks.at(-1).push(l);
    else head.push(l);
  }
  return { head, hunks };
}

/** The patch of the `n`th hunk alone, for `git apply --cached`; null when there is no such hunk. */
export function hunkPatch(patch, n) {
  const { head, hunks } = splitPatch(patch);
  if (!hunks[n] || !head.some((l) => l.startsWith("+++ ") || l.startsWith("--- "))) return null;
  return [...head, ...hunks[n]].join("\n") + "\n";
}

/** "now", "5m", "3h", "2d", "6w", "4mo", "2y": how long ago, in as little room as it takes. */
export function shortAgo(at, now = Date.now()) {
  const s = Math.max(0, (now - at) / 1000);
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  if (s < 86400 * 14) return `${Math.floor(s / 86400)}d`;
  if (s < 86400 * 60) return `${Math.floor(s / 604800)}w`;
  if (s < 86400 * 365) return `${Math.floor(s / 2592000)}mo`;
  return `${Math.floor(s / 31536000)}y`;
}

/** A person's two letters: "Maya Singh" MS, "priya" PR. */
export function initials(name) {
  const words = String(name ?? "").trim().split(/[\s._-]+/).filter(Boolean);
  if (!words.length) return "?";
  return (words.length > 1 ? words[0][0] + words.at(-1)[0] : words[0].slice(0, 2)).toUpperCase();
}

/** What says the log must be read again: the refs, HEAD and the stash, as one string. */
export function stamp(refs, head, stash) {
  return `${String(head ?? "").trim()}|${String(stash ?? "").trim()}|${String(refs ?? "").trim()}`;
}

/** `git stash list --format=%gd%x1f%s%x1f%ct` read into [{ref, subject, at}]. */
export function parseStashes(stdout) {
  return String(stdout ?? "")
    .split("\n")
    .map((l) => l.split(US))
    .filter((f) => f.length >= 3 && f[0])
    .map(([ref, subject, at]) => ({ ref, subject, at: Number(at) * 1000 }));
}
