// The editor's text work: offsets of lines, tab names told apart, find, the change strip's line diff, and the small
// edits typing makes (a pair around a selection, a list that continues, a comment toggled, a line moved). Pure, for
// code.js and its tests.

/** The UTF-16 offset of a 1-based line and column in `text`, kept inside it. */
export function offsetOf(text, line, col = 1) {
  let at = 0;
  for (let n = 1; n < Math.max(1, line); n++) {
    const i = text.indexOf("\n", at);
    if (i < 0) return text.length;
    at = i + 1;
  }
  const end = text.indexOf("\n", at);
  return Math.min(at + Math.max(0, col - 1), end < 0 ? text.length : end);
}

/** The 1-based line and column of an offset. */
export function lineAt(text, offset) {
  let line = 1;
  let start = 0;
  for (let i = text.indexOf("\n"); i >= 0 && i < offset; i = text.indexOf("\n", i + 1)) {
    line++;
    start = i + 1;
  }
  return { line, col: offset - start + 1 };
}

/** The start and end offsets of a 1-based line, its newline left out. */
export function lineSpan(text, line) {
  const start = offsetOf(text, line, 1);
  const end = text.indexOf("\n", start);
  return { start, end: end < 0 ? text.length : end };
}

/** Each tab's name: the file's, with its folder after it when another tab has the same name ("ui.js — mods/cockpit"). */
export function tabLabels(files) {
  const names = files.map((f) => f.slice(f.lastIndexOf("/") + 1));
  return files.map((f, i) => {
    const twins = files.filter((g, j) => names[j] === names[i] && g !== f);
    if (!twins.length) return { name: names[i], folder: null };
    // The shortest end of the folder that tells this file from its twins.
    const parts = f.split("/").slice(0, -1);
    for (let n = 1; n <= parts.length; n++) {
      const folder = parts.slice(-n).join("/");
      if (!twins.some((g) => g.split("/").slice(0, -1).slice(-n).join("/") === folder)) return { name: names[i], folder };
    }
    return { name: names[i], folder: parts.join("/") };
  });
}

/** Every match of `query` in `text` as {start, end}; throws on a pattern that does not compile. */
export function findAll(text, query, { caseSensitive = false, regex = false, word = false, cap = 10000 } = {}) {
  if (!query) return [];
  let source = regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (word) source = `\\b(?:${source})\\b`;
  const re = new RegExp(source, `g${caseSensitive ? "" : "i"}m`);
  const out = [];
  for (const m of text.matchAll(re)) {
    if (!m[0].length) continue;
    out.push({ start: m.index, end: m.index + m[0].length });
    if (out.length >= cap) break;
  }
  return out;
}

/** The match at or after `offset` (wrapping round), or before it with `back`: its index, -1 when there is none. */
export function nearest(matches, offset, back = false) {
  if (!matches.length) return -1;
  if (back) {
    for (let i = matches.length - 1; i >= 0; i--) if (matches[i].start < offset) return i;
    return matches.length - 1;
  }
  const i = matches.findIndex((m) => m.start >= offset);
  return i < 0 ? 0 : i;
}

/**
 * The lines changed from `before` to `after`, as the strip draws them: [{kind: add | change | del, line, count}], `line`
 * 1-based in `after` (a deletion sits before it). Null when the files are too far apart to compare quickly.
 */
export function lineChanges(before, after, maxEdits = 2000) {
  const a = before.split("\n");
  const b = after.split("\n");
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const A = a.slice(pre, a.length - suf);
  const B = b.slice(pre, b.length - suf);
  const script = myers(A, B, maxEdits);
  if (!script) return null;
  const out = [];
  let i = 0;
  let j = 0;
  let k = 0;
  while (k < script.length) {
    if (script[k] === "=") {
      i++;
      j++;
      k++;
      continue;
    }
    let dels = 0;
    let adds = 0;
    while (k < script.length && script[k] !== "=") {
      if (script[k] === "-") dels++;
      else adds++;
      k++;
    }
    const line = pre + j + 1;
    if (adds && dels) out.push({ kind: "change", line, count: adds });
    else if (adds) out.push({ kind: "add", line, count: adds });
    else out.push({ kind: "del", line, count: dels });
    i += dels;
    j += adds;
  }
  return out;
}

/** Myers' shortest edit script between two line lists: "=", "-" and "+" steps; null past `max` edits. */
function myers(a, b, max) {
  const n = a.length;
  const m = b.length;
  if (!n && !m) return [];
  if (!n) return Array(m).fill("+");
  if (!m) return Array(n).fill("-");
  const off = max + 1;
  let v = new Int32Array(2 * off + 1);
  const trace = [];
  for (let d = 0; d <= max; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[off + k] = x;
      if (x >= n && y >= m) return backtrack(trace, v, d, n, m, off);
    }
  }
  return null;
}

function backtrack(trace, last, d, n, m, off) {
  const out = [];
  let x = n;
  let y = m;
  for (let dd = d; dd > 0; dd--) {
    const v = trace[dd];
    const k = x - y;
    const down = k === -dd || (k !== dd && v[off + k - 1] < v[off + k + 1]);
    const pk = down ? k + 1 : k - 1;
    const px = v[off + pk];
    const py = px - pk;
    while (x > px + (down ? 0 : 1) && y > py + (down ? 1 : 0)) {
      out.push("=");
      x--;
      y--;
    }
    out.push(down ? "+" : "-");
    x = px;
    y = py;
  }
  while (x > 0 && y > 0) {
    out.push("=");
    x--;
    y--;
  }
  return out.reverse();
}

/** The closing character of a pair typed over a selection, or null. */
export const PAIRS = { "(": ")", "[": "]", "{": "}", '"': '"', "'": "'", "`": "`" };

/**
 * What ⏎ types at the end of a Markdown list item: the next item's start ("- ", "2. ", "- [ ] "), or `end: true` on an
 * empty item, which ends the list; null outside a list.
 */
export function continueList(line) {
  const m = /^(\s*)([-*+]|(\d+)[.)])(\s+)(\[[ xX]\]\s+)?(.*)$/.exec(line);
  if (!m) return null;
  if (!m[6].trim()) return { end: true };
  const bullet = m[3] ? `${Number(m[3]) + 1}${m[2].slice(-1)}` : m[2];
  return { next: `${m[1]}${bullet}${m[4]}${m[5] ? "[ ] " : ""}` };
}

/** The line comment of a language, by the file's extension; null when it has none. */
export function commentOf(ext) {
  if (/^(js|mjs|cjs|jsx|ts|tsx|rs|go|c|h|cc|cpp|hpp|java|kt|swift|scss|less|php|dart|zig|proto|jsonc)$/.test(ext)) return "//";
  if (/^(py|rb|sh|bash|zsh|fish|ex|exs|toml|yaml|yml|r|pl|conf|ini|mk|dockerfile|nix|tf)$/.test(ext) || ext === "") return "#";
  if (/^(sql|lua|hs|elm)$/.test(ext)) return "--";
  if (/^(clj|cljs|lisp|el|scm)$/.test(ext)) return ";;";
  if (/^(erl|hrl|tex)$/.test(ext)) return "%";
  if (/^(vim)$/.test(ext)) return '"';
  return null;
}

/** Comments out the lines (or uncomments them when every non-blank one is commented): the new text of those lines. */
export function toggleComment(lines, mark) {
  const filled = lines.filter((l) => l.trim());
  const on = filled.length > 0 && filled.every((l) => l.trimStart().startsWith(mark));
  if (on) return lines.map((l) => l.replace(new RegExp(`^(\\s*)${mark.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")} ?`), "$1"));
  const indent = Math.min(...filled.map((l) => /^\s*/.exec(l)[0].length));
  return lines.map((l) => (l.trim() ? `${l.slice(0, indent)}${mark} ${l.slice(indent)}` : l));
}

/** The text with lines `from`..`to` (1-based) moved one up (-1) or down (1): {text, from, to}, or null at an edge. */
export function moveLines(text, from, to, by) {
  const lines = text.split("\n");
  if ((by < 0 && from <= 1) || (by > 0 && to >= lines.length)) return null;
  const block = lines.splice(from - 1, to - from + 1);
  lines.splice(from - 1 + by, 0, ...block);
  return { text: lines.join("\n"), from: from + by, to: to + by };
}

/** A file's facts for the status row: size, lines, line ends. */
export function facts(text) {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    bytes += c < 0x80 ? 1 : c < 0x800 ? 2 : c >= 0xd800 && c < 0xdc00 ? (i++, 4) : 3;
  }
  const lines = text ? text.split("\n").length - (text.endsWith("\n") ? 1 : 0) : 0;
  return { bytes, lines, eol: text.includes("\r\n") ? "CRLF" : "LF" };
}

/** `.editorconfig`'s indent for a file name: {size, tabs} from the sections that match it, else null. */
export function editorconfig(text, name) {
  let applies = false;
  let size = null;
  let tabs = null;
  for (const raw of String(text ?? "").split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const section = /^\[(.*)\]$/.exec(line);
    if (section) {
      applies = globMatch(section[1], name);
      continue;
    }
    if (!applies) continue;
    const [key, value] = line.split("=").map((s) => s.trim().toLowerCase());
    if (key === "indent_style") tabs = value === "tab";
    if (key === "indent_size" && /^\d+$/.test(value)) size = Number(value);
    if (key === "tab_width" && /^\d+$/.test(value) && size === null) size = Number(value);
  }
  return size === null && tabs === null ? null : { size, tabs };
}

/** An editorconfig section's glob against a file name: `*`, `*.js`, `*.{js,ts}`, `Makefile`. */
function globMatch(glob, name) {
  const alts = /^(.*)\{([^}]*)\}(.*)$/.exec(glob);
  if (alts) return alts[2].split(",").some((a) => globMatch(`${alts[1]}${a}${alts[3]}`, name));
  const re = new RegExp(`^${glob.replace(/[.+^$()|[\]\\]/g, "\\$&").replace(/\*\*/g, "\0").replace(/\*/g, "[^/]*").replace(/\0/g, ".*").replace(/\?/g, ".")}$`);
  return re.test(name) || re.test(name.slice(name.lastIndexOf("/") + 1));
}
