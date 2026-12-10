// Paths and links in what a conversation says, made clickable: a bare URL or file path in its words, or alone in a code
// span, becomes a Markdown link (a path as `file://`), and the images it names are listed to be drawn under it.

const SEGMENT = String.raw`[\w.@+%~-]+`;
// A path starts at ~, /, a drive or a UNC share; slash commands are excluded and :<line> is optional.
const NATIVE = String.raw`(?:[A-Za-z]:[\\/]|\\\\${SEGMENT}\\)${SEGMENT}(?:[\\/]${SEGMENT})+`;
const PATH = String.raw`(?:${NATIVE}|(?:~|\/${SEGMENT})(?:\/${SEGMENT})+)(?::\d+)?`;
const BARE_PATH = new RegExp(String.raw`(?<![\w:/.~@%+\-\]])${PATH}`, "g");
const BARE_URL = /(?<![\w/])https?:\/\/[^\s<>()[\]`"']+/g;
const ONLY_PATH = new RegExp(String.raw`^${PATH}\/?$`);
const ONLY_URL = /^https?:\/\/\S+$/;
const IMAGE = new RegExp(String.raw`(?<![\w:/.~@%+\-])(?:${NATIVE}|(?:~|\/${SEGMENT})(?:\/${SEGMENT})*)\.(?:png|jpe?g|gif|webp)(?![\w.])`, "gi");
// What Markdown already holds as code or links is left as it is. No part reads past the next bracket it could start
// on, so a line full of `[`, `[x](` or `<a:` takes one pass rather than one per bracket.
const KEPT = /(`[^`\n]+`|\[[^[\]\n]*\]\([^)[\]\n]*\)|<[a-z][a-z0-9+.-]*:[^<>\s]+>)/i;
// Sentence punctuation after a path or a URL is not part of it.
const TRAILING = /[.,;:!?'"]+$/;

const cut = (s) => {
  const tail = TRAILING.exec(s)?.[0] ?? "";
  return [s.slice(0, s.length - tail.length), tail];
};

/** The link a path or URL opens: the URL itself, or the path as `file://`. */
export const linkOf = (target) => {
  if (ONLY_URL.test(target)) return target;
  const path = /^[A-Za-z]:[\\/]|^\\\\/.test(target) ? target.replace(/\\/g, "/") : target;
  return `file://${/^[A-Za-z]:\//.test(path) ? "/" : ""}${encodeURI(path)}`;
};

/** The path a `file://` link opens, or null for any other link. */
export function pathOf(url) {
  if (!String(url ?? "").startsWith("file://")) return null;
  try {
    return decodeURI(url.slice(7)).replace(/^\/(?=[A-Za-z]:\/)/, "");
  } catch {
    return url.slice(7);
  }
}

/** `path:line` split: the file, and the line as a number when one is given. */
export function fileAndLine(path) {
  const m = /^(.*?)(?::(\d+))?$/.exec(path);
  return { file: m[1], line: m[2] ? Number(m[2]) : null };
}

/** `~/x` as the absolute path under `home`. */
export const expand = (path, home) => (path.startsWith("~/") ? `${home}${path.slice(1)}` : path);

/** The texts linked lately: a chat draws the same messages on every frame. */
const LINKED = new Map();
const LINKED_MAX = 600;

/** Markdown with its bare URLs and paths as links, and a code span holding only one wrapped in a link. */
export function linkify(text) {
  const source = String(text ?? "");
  const known = LINKED.get(source);
  if (known !== undefined) return known;
  const out = linked(source);
  if (LINKED.size >= LINKED_MAX) LINKED.delete(LINKED.keys().next().value);
  LINKED.set(source, out);
  return out;
}

function linked(source) {
  return source
    .split(KEPT)
    .map((part, i) => {
      if (i % 2 === 1) {
        if (!part.startsWith("`")) return part;
        const inner = part.slice(1, -1).trim();
        return ONLY_URL.test(inner) || ONLY_PATH.test(inner) ? `[${part}](${linkOf(inner.replace(/\/$/, "") || inner)})` : part;
      }
      return part
        .replace(BARE_URL, (url) => {
          const [clean, tail] = cut(url);
          return `[${clean}](${clean})${tail}`;
        })
        .replace(BARE_PATH, (path) => {
          const [clean, tail] = cut(path);
          return `[${clean}](${linkOf(clean)})${tail}`;
        });
    })
    .join("");
}

/** The images a text names by path, absolute (`~` under `home`), each once, at most `max`. */
export function imagesIn(text, home, max = 6) {
  const out = [];
  for (const m of String(text ?? "").matchAll(IMAGE)) {
    const path = expand(m[0], home);
    if ((path.startsWith("/") || /^[A-Za-z]:[\\/]|^\\\\/.test(path)) && !out.includes(path)) out.push(path);
    if (out.length >= max) break;
  }
  return out;
}
