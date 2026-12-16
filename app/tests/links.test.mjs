import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";
import { test } from "node:test";

/**
 * link.js with what it imports, on stubbed Herdr natives: `files` is what readTextFile finds, `calls` every exec, `ran`
 * every Herdr command; `mods` is the folder it is read from (the layout's mod, or a package's) and `tree` the layout shown.
 */
async function load(files, exitCode = 0, platform = "macos", { mods = "../mods/cockpit/", tree = null } = {}) {
  const calls = [];
  const ran = [];
  const herdr = {
    appHome: () => "/herdr",
    window: () => ({ platform }),
    readTextFile: async (path) => files[path] ?? null,
    exec: async (...args) => (calls.push(args), { code: exitCode, stdout: "", stderr: "" }),
    layout: () => tree,
    run: (name, args) => ran.push([name, args]),
  };
  const context = createContext({ console });
  const modules = new Map();
  const source = async (name) => {
    if (modules.has(name)) return modules.get(name);
    const m = new SourceTextModule(await readFile(new URL(`${mods}${name}`, import.meta.url), "utf8"), { context, identifier: name });
    modules.set(name, m);
    return m;
  };
  const link = async (specifier) =>
    specifier === "herdr"
      ? new SyntheticModule(Object.keys(herdr), function () {
          for (const [key, value] of Object.entries(herdr)) this.setExport(key, value);
        }, { context })
      : source(specifier.replace("./", ""));
  const main = await source("link.js");
  await main.link(link);
  await main.evaluate();
  return { link: main.namespace, calls, ran };
}

const INSTALL = JSON.stringify({ bin: "/bin/cockpit", home: "/home/me", cache: "/home/me/.cache/cockpit", env: {} });
const click = (url, source = {}) => ({ link: { kind: "url", raw: url, url }, source: { terminal: "t7", machine: null, cwd: "/work", pane: "p1", tab: "tb", space: "sp", ...source } });

test("a web link opens in the person's browser unless links.open asks for the side browser", async () => {
  const plain = await load({ "/herdr/cockpit.json": INSTALL });
  assert.equal(await plain.link.handleLink(click("https://github.com/acme/api/pull/7")), "pass");
  assert.deepEqual(plain.calls, [], "Herdr opens it, cockpit runs nothing");

  const side = await load({ "/herdr/cockpit.json": INSTALL, "/home/me/.config/cockpit/config.json": JSON.stringify({ links: { open: "side" } }) });
  assert.equal(await side.link.handleLink(click("http://localhost:4000/admin")), "handled");
  assert.deepEqual(JSON.parse(JSON.stringify(side.calls)), [["env", ["HOME=/home/me", "HERDR_APP_HOME=/herdr", "COCKPIT_FRONTEND=app", "HC_TERMINAL_ID=t7", "/bin/cockpit", "browse", "http://localhost:4000/admin"], { timeout: 25_000 }]]);
});

test("the cache's config wins, and a failed browse hands the click back to Herdr", async () => {
  const files = {
    "/herdr/cockpit.json": INSTALL,
    "/home/me/.cache/cockpit/config.json": JSON.stringify({ links: { open: "side" } }),
    "/home/me/.config/cockpit/config.json": JSON.stringify({ links: { open: "browser" } }),
  };
  const failing = await load(files, 1);
  assert.equal(await failing.link.handleLink(click("https://acme.example")), "pass");
  assert.equal(failing.calls.length, 1);
});

test("files, other machines, remote installs and odd links stay Herdr's", async () => {
  const config = { links: { open: "side" } };
  const install = JSON.parse(INSTALL);
  const { link } = await load({});
  assert.equal(link.routeOf(click("https://acme.example"), config, install), "side");
  assert.equal(link.routeOf({ link: { kind: "file", raw: "/a.png", path: "/a.png" }, source: { terminal: "t7" } }, config, install), null);
  assert.equal(link.routeOf(click("https://acme.example", { machine: "box" }), config, install), null);
  assert.equal(link.routeOf(click("https://acme.example"), config, { ...install, machine: "runner" }), null);
  assert.equal(link.routeOf(click("vscode://file/a.rs"), config, install), null);
  assert.equal(link.routeOf(click("https://acme.example"), null, install), null, "no config: the browser");
  assert.equal(link.routeOf(click("https://acme.example"), config, null), null, "cockpit not installed");
});

test("Windows side links pass environment pairs directly to cockpit", async () => {
  const f = await load({ "/herdr/cockpit.json": INSTALL, "/home/me/.config/cockpit/config.json": JSON.stringify({ links: { open: "side" } }) }, 0, "windows");
  assert.equal(await f.link.handleLink(click("https://acme.example/a")), "handled");
  assert.deepEqual(JSON.parse(JSON.stringify(f.calls)), [["/bin/cockpit", ["--env", "HOME=/home/me", "--env", "HERDR_APP_HOME=/herdr", "--env", "COCKPIT_FRONTEND=app", "--env", "HC_TERMINAL_ID=t7", "browse", "https://acme.example/a"], { timeout: 25_000 }]]);
});

test("Windows side links hand a URL with &, % and quotes to cockpit as one untouched argument", async () => {
  const url = `https://acme.example/a?x=1&y=%20"q"&z=%PATH%`;
  const f = await load({ "/herdr/cockpit.json": INSTALL, "/home/me/.config/cockpit/config.json": JSON.stringify({ links: { open: "side" } }) }, 0, "windows");
  assert.equal(await f.link.handleLink(click(url)), "handled");
  const [program, args] = f.calls[0];
  assert.equal(program, "/bin/cockpit");
  assert.equal(args.at(-1), url);
  assert.equal(args.at(-2), "browse");
});

test("the browser package's click brings its block on screen, for the Chromium side browser only", async () => {
  const mods = "../../packages/browser/mods/cockpit-browser/";
  const layout = () => ({ id: "root", type: "row", children: [
    { id: "main", type: "block", content: { tab: "active" } },
    { id: "side", type: "stack", size: { px: 420 }, hidden: true, active: "notes", children: [{ id: "notes", type: "block", content: { mod: "notes" } }, { id: "pages", type: "block", content: { mod: "cockpit-browser" } }] },
  ] });
  const files = (config) => ({ "/herdr/cockpit.json": INSTALL, "/home/me/.config/cockpit/config.json": JSON.stringify(config) });
  const chromium = await load(files({ links: { open: "side" }, sideBrowser: "chromium" }), 0, "macos", { mods, tree: layout() });
  assert.equal(await chromium.link.handleLink(click("http://localhost:4000/admin")), "handled");
  assert.deepEqual(JSON.parse(JSON.stringify(chromium.ran)), [["layout.show", { id: "side" }], ["layout.select", { stack: "side", child: "pages" }], ["layout.resize", { id: "side", px: 640 }]]);
  assert.equal(chromium.calls.length, 1, "then cockpit opens the page");

  const terminal = await load(files({ links: { open: "side" } }), 0, "macos", { mods, tree: layout() });
  assert.equal(await terminal.link.handleLink(click("http://localhost:4000/admin")), "handled");
  assert.deepEqual(terminal.ran, [], "terminal-browser opens in a pane of its own");

  const own = await load(files({ links: { open: "side" }, sideBrowser: "chromium" }), 0, "macos", { tree: layout() });
  assert.equal(await own.link.handleLink(click("http://localhost:4000/admin")), "handled");
  assert.deepEqual(own.ran, [], "in cockpit's layouts the sidebar opens the panel");
});
