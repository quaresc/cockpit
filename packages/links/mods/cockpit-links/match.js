// Go to file's ranking: every word of the query must match a path, in any order; a word with a "/" is matched against
// the whole path, any other against the file's name first and its folders after. Pure, for the popup and its tests.

/** Each word's tiers: the better the place a word matches, the higher a path ranks. */
const TIER = { whole: 1000, stem: 900, start: 800, word: 700, name: 600, folder: 400, letters: 200, scattered: 100 };

/** The words of a query and the line it names: "chat hub:12" is ["chat", "hub"] at line 12, "ui.js:40:3" adds a column. */
export function parseQuery(raw) {
  const text = String(raw ?? "").trim();
  const at = /:(\d+)(?::(\d+))?$/.exec(text);
  const rest = at ? text.slice(0, at.index) : text;
  return { words: rest.toLowerCase().split(/\s+/).filter(Boolean), line: at ? Number(at[1]) : null, col: at?.[2] ? Number(at[2]) : null };
}

/** Where the letters of `word` sit in order in `text`, preferring word starts; null when they don't. */
function letters(word, text) {
  const hits = [];
  let at = 0;
  for (const ch of word) {
    const i = text.indexOf(ch, at);
    if (i < 0) return null;
    hits.push(i);
    at = i + 1;
  }
  return hits;
}

const range = (from, n) => Array.from({ length: n }, (_, i) => from + i);
const isStart = (s, i) => i === 0 || /[\s\-_.]/.test(s[i - 1]);

/** How one word matches a path split as `dir` and `name` (both lowercased): {score, name: hits, dir: hits} or null. */
function wordMatch(word, dir, name, full) {
  if (word.includes("/")) {
    const i = full.indexOf(word);
    const hits = i >= 0 ? range(i, word.length) : letters(word, full);
    if (!hits) return null;
    const cut = dir.length ? dir.length + 1 : 0;
    return { score: i >= 0 ? TIER.folder + 100 : TIER.scattered, dir: hits.filter((h) => h < dir.length), name: hits.filter((h) => h >= cut).map((h) => h - cut) };
  }
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  if (name === word) return { score: TIER.whole, name: range(0, word.length), dir: [] };
  if (stem === word) return { score: TIER.stem, name: range(0, word.length), dir: [] };
  if (name.startsWith(word)) return { score: TIER.start, name: range(0, word.length), dir: [] };
  let i = name.indexOf(word);
  while (i > 0 && !isStart(name, i)) i = name.indexOf(word, i + 1);
  if (i > 0) return { score: TIER.word, name: range(i, word.length), dir: [] };
  i = name.indexOf(word);
  if (i >= 0) return { score: TIER.name, name: range(i, word.length), dir: [] };
  i = dir.indexOf(word);
  if (i >= 0) return { score: TIER.folder + (isStart(dir, i) || dir[i - 1] === "/" ? 50 : 0), name: [], dir: range(i, word.length) };
  const inName = letters(word, name);
  if (inName) return { score: TIER.letters - (inName.at(-1) - inName[0]), name: inName, dir: [] };
  const anywhere = letters(word, full);
  if (!anywhere) return null;
  const cut = dir.length ? dir.length + 1 : 0;
  return { score: TIER.scattered, dir: anywhere.filter((h) => h < dir.length), name: anywhere.filter((h) => h >= cut).map((h) => h - cut) };
}

/**
 * The paths that match every word of `raw`, best first, at most `limit`: [{path, score, name: hits, dir: hits}], and how
 * many matched in all. A recent file ranks higher, the most recent most. Nothing typed lists the recent files, then
 * every path by name. `lower` (the paths lowercased) can be given once per listing.
 */
export function rank(paths, raw, { recent = [], limit = 50, lower = null } = {}) {
  const { words } = parseQuery(raw);
  const bonus = new Map(recent.map((p, i) => [p, 80 - i]));
  if (!words.length) {
    const first = recent.filter((p) => paths.includes(p));
    const rest = paths.filter((p) => !bonus.has(p)).sort((a, b) => baseOf(a).localeCompare(baseOf(b)) || a.localeCompare(b));
    const all = [...first, ...rest];
    return { matches: all.slice(0, limit).map((path) => ({ path, score: 0, name: [], dir: [], recent: bonus.has(path) })), total: all.length };
  }
  const low = lower ?? paths.map((p) => p.toLowerCase());
  // Every word's letters must be in the path in order: a quick test before the careful one.
  const longest = [...words].sort((a, b) => b.length - a.length)[0];
  const out = [];
  for (let n = 0; n < paths.length; n++) {
    const full = low[n];
    if (!full.includes(longest) && !letters(longest, full)) continue;
    const slash = full.lastIndexOf("/");
    const dir = slash >= 0 ? full.slice(0, slash) : "";
    const name = full.slice(slash + 1);
    let score = 0;
    const nameHits = new Set();
    const dirHits = new Set();
    let ok = true;
    for (const w of words) {
      const m = wordMatch(w, dir, name, full);
      if (!m) {
        ok = false;
        break;
      }
      score += m.score;
      m.name.forEach((h) => nameHits.add(h));
      m.dir.forEach((h) => dirHits.add(h));
    }
    if (!ok) continue;
    const path = paths[n];
    out.push({ path, score: score + (bonus.get(path) ?? 0) - full.length * 0.1, name: [...nameHits].sort((a, b) => a - b), dir: [...dirHits].sort((a, b) => a - b), recent: bonus.has(path) });
  }
  out.sort((a, b) => b.score - a.score || a.path.length - b.path.length || a.path.localeCompare(b.path));
  return { matches: out.slice(0, limit), total: out.length };
}

const baseOf = (p) => p.slice(p.lastIndexOf("/") + 1).toLowerCase();

/** A text cut at its matched letters: [[text, matched]], for drawing the matches in another weight. */
export function pieces(text, hits) {
  const on = new Set(hits ?? []);
  const out = [];
  for (let i = 0; i < text.length; i++) {
    const m = on.has(i);
    if (out.length && out.at(-1)[1] === m) out.at(-1)[0] += text[i];
    else out.push([text[i], m]);
  }
  return out;
}

/** The recent files of a project with `path` first, at most 12; a list per project, at most 40 projects. */
export function pushRecent(all, root, path, { keep = 12, projects = 40 } = {}) {
  const was = all?.[root] ?? [];
  const next = { ...(all ?? {}), [root]: [path, ...was.filter((p) => p !== path)].slice(0, keep) };
  const roots = Object.keys(next);
  if (roots.length > projects) for (const r of roots.filter((r) => r !== root).slice(0, roots.length - projects)) delete next[r];
  return next;
}
