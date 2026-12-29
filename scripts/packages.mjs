// Writes packages/<name>/mods/<mod>/, the views of app/mods/cockpit listed in packages/packages.json as mods of their
// own for the Herdr gallery: each view's modules with every module they import, copied as they are, plus a mod.js
// naming the mod and its view, a views.js with its views and those they open, and a mod.json from the spec.
// packages.mjs [--check]

import { readFileSync, readdirSync, writeFileSync, mkdirSync, rmSync, statSync, existsSync, copyFileSync, renameSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const source = join(root, "app", "mods", "cockpit");
const specs = JSON.parse(readFileSync(join(root, "packages", "packages.json"), "utf8"));
const check = process.argv.includes("--check");

/** The modules a module imports from its own folder, by file name. */
function importsOf(file) {
  return [...readFileSync(join(source, file), "utf8").matchAll(/from "\.\/([\w-]+\.js)"/g)].map((m) => m[1]);
}

/** Every module reachable from these, themselves included, sorted. */
function closure(files) {
  const seen = new Set();
  const todo = [...files];
  while (todo.length) {
    const file = todo.pop();
    // views.js and mod.js are written per package, so the layout's own never count.
    if (seen.has(file) || file === "views.js" || file === "mod.js") continue;
    if (!existsSync(join(source, file))) throw new Error(`${file} is not in app/mods/cockpit`);
    seen.add(file);
    todo.push(...importsOf(file));
  }
  return [...seen].sort();
}

const VIEWS = readFileSync(join(source, "views.js"), "utf8");
const viewImports = new Map([...VIEWS.matchAll(/^import (.+) from "\.\/([\w-]+\.js)";$/gm)].map((m) => [m[2], m[1]]));
const viewEntries = new Map([...VIEWS.match(/export const VIEWS = \{([^}]+)\}/)[1].matchAll(/"?([\w-]+)"?\s*:\s*(\w+)/g)].map((m) => [m[1], m[2]]));
const classFile = new Map();
for (const [file, names] of viewImports) for (const name of names.match(/\w+/g)) classFile.set(name, file);

/** The files of one package, as {path: text | Buffer}. */
function build(name, spec) {
  const files = new Map();
  const view = (app) => {
    const cls = viewEntries.get(app);
    if (!cls) throw new Error(`${name}: ${app} is not a view of views.js`);
    return { app, cls, file: classFile.get(cls) };
  };
  // ui.js opens the menu by its view's name alone, so no import brings its module.
  const roots = ["main.js", ...[...spec.apps, "menu"].map((app) => view(app).file), ...(spec.link ? ["link.js"] : [])];
  for (const file of closure(roots)) {
    files.set(file, readFileSync(join(source, file)));
  }
  // Its own views first, then every other one its modules hold: the menus, dialogs and windows they open are drawn here.
  const views = [...new Set([...spec.apps, ...viewEntries.keys()])].map(view).filter((v) => files.has(v.file));
  const importLines = [...new Set(views.map((v) => v.file))].map((file) => `import ${viewImports.get(file)} from "./${file}";`);
  files.set("views.js", `// The views this mod draws, by \`props.app\`: written by scripts/packages.mjs from app/mods/cockpit/views.js.\n\n${importLines.join("\n")}\n\nexport const VIEWS = { ${views.map((v) => `${JSON.stringify(v.app)}: ${v.cls}`).join(", ")} };\n`);
  files.set("mod.js", `// This copy of the kit runs as the mod \`${spec.mod}\`, drawing \`${spec.apps[0]}\` when a block names no \`props.app\`.\n// Written by scripts/packages.mjs; the layout's mod has its own.\n\nexport const MOD = ${JSON.stringify(spec.mod)};\nexport const APP = ${JSON.stringify(spec.apps[0])};\n`);
  const manifest = { place: spec.place, ...(spec.size ? { size: spec.size } : {}), title: spec.title, ...(spec.focusable ? { focusable: true } : {}), ...(spec.link ? { link_handlers: [{ kind: "url", pattern: "(?i)^https?://" }] } : {}), ...(spec.palette?.length ? { palette: spec.palette } : {}) };
  files.set("mod.json", JSON.stringify(manifest, null, 2) + "\n");
  files.set("cockpit.svg", readFileSync(join(source, "cockpit.svg")));
  for (const icon of walk(join(source, "icons"))) files.set(join("icons", icon), readFileSync(join(source, "icons", icon)));
  for (const [file, text] of files) {
    if (!file.endsWith(".js") || file === "mod.js") continue;
    // A module only ever imports from its own folder, and names the mod through mod.js.
    for (const m of String(text).matchAll(/from "(\.[^"]+)"/g)) if (!files.has(m[1].slice(2))) throw new Error(`${name}: ${file} imports ${m[1]}, which is not in the package`);
    const code = String(text).split("\n").filter((line) => !/^\s*\/\//.test(line)).join("\n");
    if (/mod: "cockpit"|mods\/cockpit\//.test(code)) throw new Error(`${name}: ${file} names the layout's mod; use MOD from mod.js`);
  }
  return files;
}

/** The files under a folder, but what Herdr writes into a mod it checks (jsconfig.json, the .d.ts) and hidden ones. */
function walk(dir, prefix = "") {
  const out = [];
  for (const entry of readdirSync(dir).sort()) {
    if (entry.startsWith(".") || entry === "jsconfig.json" || entry.endsWith(".d.ts")) continue;
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out.push(...walk(path, join(prefix, entry)));
    else out.push(join(prefix, entry));
  }
  return out;
}

let stale = [];
for (const [name, spec] of Object.entries(specs)) {
  const files = build(name, spec);
  const dest = join(root, "packages", name, "mods", spec.mod);
  const current = existsSync(dest) ? walk(dest) : [];
  const differs = current.length !== files.size || [...files].some(([file, text]) => !existsSync(join(dest, file)) || !readFileSync(join(dest, file)).equals(Buffer.from(text)));
  if (!differs) continue;
  stale.push(name);
  if (check) continue;
  // Written whole, then swapped in, so a Herdr home linked to it never loads a half-written mod.
  const fresh = `${dest}.new`;
  rmSync(fresh, { recursive: true, force: true });
  for (const [file, text] of files) {
    mkdirSync(dirname(join(fresh, file)), { recursive: true });
    writeFileSync(join(fresh, file), text);
  }
  rmSync(dest, { recursive: true, force: true });
  renameSync(fresh, dest);
  console.log(`wrote packages/${name}/mods/${spec.mod} (${files.size} files)`);
}
if (check && stale.length) {
  console.error(`packages out of date: ${stale.join(", ")}. Run: node scripts/packages.mjs`);
  process.exit(1);
}
