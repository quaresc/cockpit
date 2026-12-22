// Project search's reading and writing: ripgrep's arguments for a query, its JSON read into files and matches (with
// `git grep` as the fallback where ripgrep is missing), and a replacement applied to a file's text only where each
// match still stands. Pure, for the panel and its tests.

/** The most matches kept from one search. */
export const CAP = 2000;

/** A query's JavaScript pattern, global; throws on a pattern that does not compile. */
export function pattern(query, { caseSensitive = false, word = false, regex = false } = {}) {
  let source = regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (word) source = `\\b(?:${source})\\b`;
  return new RegExp(source, `g${caseSensitive ? "" : "i"}m`);
}

/** Splits "src/**, !*.test.*" into globs. */
const globs = (text) => String(text ?? "").split(",").map((g) => g.trim()).filter(Boolean);

/** ripgrep's arguments for a query and its flags, run in the project's folder. */
export function args(query, { caseSensitive = false, word = false, regex = false, include = "", exclude = "", ignored = false } = {}) {
  const out = ["--json", "--hidden", "--max-count", "500", "--max-columns", "400", "--glob", "!.git/"];
  out.push(caseSensitive ? "--case-sensitive" : "--ignore-case");
  if (word) out.push("--word-regexp");
  if (!regex) out.push("--fixed-strings");
  if (ignored) out.push("--no-ignore");
  for (const g of globs(include)) out.push("--glob", g);
  for (const g of globs(exclude)) out.push("--glob", g.startsWith("!") ? g : `!${g}`);
  out.push("--regexp", query, "--", ".");
  return out;
}

/** `git grep`'s arguments for the same query, where ripgrep is missing. */
export function gitArgs(query, { caseSensitive = false, word = false, regex = false, include = "", exclude = "", ignored = false } = {}) {
  const out = ["grep", "-n", "-I", "--column", "--full-name", ignored ? "--no-index" : "--untracked"];
  if (!caseSensitive) out.push("-i");
  if (word) out.push("-w");
  out.push(regex ? "-E" : "-F", "-e", query, "--");
  const inc = globs(include);
  out.push(...(inc.length ? inc.map((g) => `:(glob)${g.includes("/") ? g : `**/${g}`}`) : ["."]));
  for (const g of globs(exclude)) out.push(`:(exclude,glob)${g.includes("/") ? g.replace(/^!/, "") : `**/${g.replace(/^!/, "")}`}`);
  return out;
}

/** The UTF-16 index of a UTF-8 byte offset in `text`. */
export function utf16At(text, bytes) {
  let b = 0;
  let i = 0;
  while (i < text.length && b < bytes) {
    const c = text.codePointAt(i);
    b += c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
    i += c > 0xffff ? 2 : 1;
  }
  return i;
}

/** A file of matches, kept in the order they came. */
function fileOf(files, path) {
  let f = files.get(path);
  if (!f) files.set(path, (f = { path, matches: [] }));
  return f;
}

/**
 * ripgrep's JSON lines read into `{files: [{path, matches: [{line, start, end, text}]}], total, more}`: `start`/`end`
 * index the line's text, `more` when matches were left out past `cap`.
 */
export function parse(stdout, cap = CAP) {
  const files = new Map();
  let total = 0;
  let more = false;
  for (const raw of String(stdout ?? "").split("\n")) {
    if (!raw.startsWith('{"type":"match"')) continue;
    let m;
    try {
      m = JSON.parse(raw).data;
    } catch {
      more = true;
      continue;
    }
    const path = m.path?.text;
    const text = m.lines?.text;
    if (typeof path !== "string" || typeof text !== "string") continue;
    const line = text.replace(/\r?\n$/, "");
    for (const s of m.submatches ?? []) {
      if (total >= cap) {
        more = true;
        break;
      }
      fileOf(files, path.replace(/^\.\//, "")).matches.push({ line: m.line_number, start: utf16At(line, s.start), end: utf16At(line, s.end), text: line });
      total++;
    }
  }
  return { files: [...files.values()], total, more };
}

/** `git grep -n --column` read the same way, every match on a line found again with the query's pattern. */
export function parseGit(stdout, query, flags = {}, cap = CAP) {
  const files = new Map();
  let total = 0;
  let more = false;
  const re = pattern(query, flags);
  for (const raw of String(stdout ?? "").split("\n")) {
    const m = /^(.+?):(\d+):(\d+):(.*)$/.exec(raw);
    if (!m) continue;
    const line = m[4];
    re.lastIndex = 0;
    for (const hit of line.matchAll(re)) {
      if (!hit[0].length) break;
      if (total >= cap) {
        more = true;
        break;
      }
      fileOf(files, m[1]).matches.push({ line: Number(m[2]), start: hit.index, end: hit.index + hit[0].length, text: line });
      total++;
    }
  }
  return { files: [...files.values()], total, more };
}

/** The UTF-16 offset where each line of `text` starts. */
export function lineStarts(text) {
  const out = [0];
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) out.push(i + 1);
  return out;
}

/** What replaces one match: `replacement` as typed, with `$1` groups filled in a pattern search. */
function replaced(found, query, flags, replacement) {
  if (!flags.regex) return replacement;
  const one = pattern(query, flags);
  return found.replace(new RegExp(`^(?:${one.source})$`, one.flags.replace("g", "")), replacement);
}

/**
 * `text` with `matches` replaced, last first: each is checked again where it was found (the same line, the same
 * characters, still matching the query), and left as it is when the file moved under it.
 */
export function apply(text, matches, query, flags, replacement) {
  const starts = lineStarts(text);
  const whole = pattern(query, flags);
  let out = text;
  let applied = 0;
  let skipped = 0;
  const sorted = [...matches].sort((a, b) => b.line - a.line || b.start - a.start);
  for (const m of sorted) {
    const at = starts[m.line - 1];
    // Checked against the text as it was: the matches after this one, replaced already, sit past it.
    const lineEnd = starts[m.line] !== undefined ? starts[m.line] - 1 : text.length;
    const line = at === undefined ? null : text.slice(at, lineEnd).replace(/\r$/, "");
    const found = line?.slice(m.start, m.end);
    whole.lastIndex = 0;
    const still = line !== null && line === m.text && found && [...line.matchAll(whole)].some((h) => h.index === m.start && h[0].length === m.end - m.start);
    if (!still) {
      skipped++;
      continue;
    }
    out = out.slice(0, at + m.start) + replaced(found, query, flags, replacement) + out.slice(at + m.end);
    applied++;
  }
  return { text: out, applied, skipped };
}

/** A match's line cut around it for a narrow row: about `before` characters ahead, the match, then the rest. */
export function around(m, before = 28) {
  const from = Math.max(0, m.start - before);
  const lead = m.text.slice(from, m.start).replace(/^\s+/, "");
  return { lead: (from > 0 ? "…" : "") + lead, hit: m.text.slice(m.start, m.end), tail: m.text.slice(m.end, m.end + 200) };
}

/** A unified patch of the change from `before` to `after` for one file, every changed line with a line of context. */
export function patchOf(path, before, after) {
  const a = before.split("\n");
  const b = after.split("\n");
  const out = [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`];
  // Lines of the same file keep their number: a replacement changes lines, never adds or removes them.
  if (a.length !== b.length) return [...out, `@@ -1,${a.length} +1,${b.length} @@`, ...a.map((l) => `-${l}`), ...b.map((l) => `+${l}`)].join("\n") + "\n";
  const changed = a.map((l, i) => l !== b[i]);
  let i = 0;
  while (i < a.length) {
    if (!changed[i]) {
      i++;
      continue;
    }
    const from = Math.max(0, i - 1);
    let end = i;
    while (end < a.length && (changed[end] || (changed[end + 1] && end + 1 < a.length))) end++;
    const to = Math.min(a.length, end + 1);
    const body = [];
    for (let j = from; j < to; j++) body.push(...(changed[j] ? [`-${a[j]}`, `+${b[j]}`] : [` ${a[j]}`]));
    out.push(`@@ -${from + 1},${to - from} +${from + 1},${to - from} @@`, ...body);
    i = to;
  }
  return out.join("\n") + "\n";
}

/**
 * What a replacement would do, as the diff view draws it: per file each matched line removed and its new text added,
 * the matched and the replacing words marked. `files`: [{path, matches}], `swap(found)` the text replacing a match.
 */
export function previewModel(files, swap) {
  let added = 0;
  const out = files.map(({ path, matches }) => {
    const byLine = new Map();
    for (const m of matches) byLine.set(m.line, [...(byLine.get(m.line) ?? []), m]);
    const lines = [];
    const hunks = [];
    for (const [n, ms] of [...byLine.entries()].sort((a, b) => a[0] - b[0])) {
      const text = ms[0].text;
      const sorted = [...ms].sort((a, b) => a.start - b.start);
      const before = [];
      const after = [];
      let at = 0;
      for (const m of sorted) {
        if (m.start < at) continue;
        if (m.start > at) before.push([text.slice(at, m.start), "", false]), after.push([text.slice(at, m.start), "", false]);
        before.push([text.slice(m.start, m.end), "", true]);
        after.push([swap(text.slice(m.start, m.end)), "", true]);
        at = m.end;
      }
      if (at < text.length) before.push([text.slice(at), "", false]), after.push([text.slice(at), "", false]);
      hunks.push({ id: `${path}:${n}`, at: lines.length, end: lines.length + 3, header: `line ${n}` });
      lines.push(["@", null, null, [[`line ${n}`, "", false]]], ["-", n, null, before], ["+", null, n, after]);
    }
    added += byLine.size;
    return { path, old_path: null, binary: false, large: false, total: lines.length, added: byLine.size, removed: byLine.size, hunks, lines, more: 0 };
  });
  return { files: out, added, removed: added };
}
