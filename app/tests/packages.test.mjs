import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { test } from "node:test";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";

// packages/<name>/mods/<mod>/ is a view of the mod as a mod of its own, written by scripts/packages.mjs: every module
// it holds imports from its own folder only, and names the mod through mod.js.

const root = new URL("../../", import.meta.url);
const specs = JSON.parse(readFileSync(new URL("packages/packages.json", root), "utf8"));

test("every package is up to date with the mod, and generating it again changes nothing", () => {
  execFileSync("node", ["scripts/packages.mjs", "--check"], { cwd: root, stdio: "pipe" });
});

// UTF-8 read as Windows-1252 and saved again turns … into three odd letters: Â, Ã or â followed by a byte of the first.
test("no module of the mod holds text that was read in the wrong encoding", () => {
  const folder = new URL("app/mods/cockpit/", root);
  for (const file of readdirSync(folder).filter((f) => f.endsWith(".js"))) {
    const text = readFileSync(new URL(file, folder), "utf8");
    assert.doesNotMatch(text, /[ÂÃâ][\u0080-¿ŒœŠšŸŽžƒˆ˜–—‘-„†-•…‰‹›€™]/, file);
  }
});

for (const [name, spec] of Object.entries(specs)) {
  const folder = new URL(`packages/${name}/mods/${spec.mod}/`, root);
  const modules = readdirSync(folder).filter((f) => f.endsWith(".js"));
  test(`${name}: its modules import from the package only, and mod.js names its folder and view`, () => {
    for (const file of modules) {
      const text = readFileSync(new URL(file, folder), "utf8");
      for (const m of text.matchAll(/from "(\.[^"]+)"/g)) {
        assert.ok(m[1].startsWith("./") && !m[1].includes(".."), `${file} imports ${m[1]}`);
        assert.doesNotThrow(() => statSync(new URL(m[1].slice(2), folder)), `${file} imports ${m[1]}, missing`);
      }
      if (file !== "mod.js") assert.doesNotMatch(text.replace(/^\s*\/\/.*$/gm, ""), /mod: "cockpit"|mods\/cockpit\//, `${file} names the layout's mod`);
    }
    const mod = readFileSync(new URL("mod.js", folder), "utf8");
    assert.match(mod, new RegExp(`MOD = "${spec.mod}"`));
    assert.match(mod, new RegExp(`APP = "${spec.apps[0]}"`));
    const views = readFileSync(new URL("views.js", folder), "utf8");
    for (const app of spec.apps) assert.match(views, new RegExp(`"${app}": \\w+`));
    const manifest = JSON.parse(readFileSync(new URL("mod.json", folder), "utf8"));
    assert.equal(manifest.place, spec.place);
    assert.equal(manifest.title, spec.title);
  });
  test(`${name}: it draws the menus, dialogs and windows its views open`, () => {
    const views = readFileSync(new URL("views.js", folder), "utf8");
    for (const app of ["menu", "update", ...(name === "hub" ? ["start", "reader", "monitor-window"] : [])]) assert.match(views, new RegExp(`"${app}": \\w+`));
  });
  test(`${name}: a menu's pick runs on the package's mod, not the layout's`, async () => {
    const ran = [];
    const context = createContext({});
    const stub = (names) => new SyntheticModule(Object.keys(names), function () { for (const [k, v] of Object.entries(names)) this.setExport(k, v); }, { context });
    const source = (file) => new SourceTextModule(readFileSync(new URL(file, folder), "utf8"), { context });
    const kit = Object.fromEntries(["div", "h_flex", "v_flex", "tokens", "TEXT", "RADIUS", "Icon", "Kbd", "AgentLogo"].map((k) => [k, null]));
    const herdr = { props: () => ({ overlay: "o1" }), closeOverlay: () => null, run: (command) => ran.push(command) };
    const menu = source("menu.js");
    await menu.link((from) => (from === "./mod.js" ? source("mod.js") : stub(from === "herdr" ? herdr : kit)));
    await menu.evaluate();
    new menu.namespace.default().choose({ command: "link:https://a.test" });
    assert.deepEqual(ran, [`${spec.mod}.link:https://a.test`]);
  });
}
