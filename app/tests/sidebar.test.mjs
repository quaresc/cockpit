// The sidebar on a stand-in Herdr with many agents and spaces: one render reads the host's terminals and focus once,
// however many rows it draws (each row asking again ran the render past its deadline: "interrupted").
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";
import { test } from "node:test";

const element = () => {
  const el = new Proxy(function () {}, { get: (_t, name) => (name === "then" ? undefined : () => el), apply: () => el });
  return el;
};

async function load(entry, natives) {
  const context = createContext({ console });
  const imports = { ...natives };
  const sources = new Map(), modules = new Map();
  const folder = new URL("../mods/cockpit/", import.meta.url);
  for (const name of await readdir(folder)) {
    if (!name.endsWith(".js")) continue;
    const text = await readFile(new URL(name, folder), "utf8");
    sources.set(`./${name}`, text);
    for (const match of text.matchAll(/import\s*\{([^}]+)\}\s*from\s*"(herdr|gpui-kit|gpui-base)"/g)) {
      const exports = (imports[match[2]] ??= {});
      for (const word of match[1].split(",")) {
        const key = word.trim().split(/\s+as\s+/)[0];
        // gpui's builders draw nothing here: any of them answers with an element that takes every call.
        exports[key] ??= match[2] === "herdr" ? () => { throw new Error(`unexpected native call: ${key}`); } : element();
      }
    }
  }
  function link(name) {
    if (modules.has(name)) return modules.get(name);
    const native = imports[name];
    const module = native
      ? new SyntheticModule(Object.keys(native), function () {
          for (const [key, value] of Object.entries(native)) this.setExport(key, value);
        }, { context })
      : new SourceTextModule(sources.get(name), { context, identifier: name });
    modules.set(name, module);
    return module;
  }
  const module = new SourceTextModule(`export { default } from "${entry}"; export { Hover, Flashes } from "./ui.js";`, { context });
  await module.link(link);
  await module.evaluate();
  return module.namespace;
}


test("one render reads the host's terminals and focus once and builds each space's lines once, with 60 agents and 60 spaces", async () => {
  const N = 60;
  const reads = { terminals: 0, focused: 0 };
  const spaces = Array.from({ length: N }, (_, i) => ({ id: `s${i}`, name: `space ${i}`, tabs: [{ id: `tb${i}`, name: "main" }] }));
  const panes = spaces.map((s, i) => ({ pane: `p${i}`, tab: s.tabs[0].id, terminal: `t${i}`, title: `agent ${i}`, program: { name: "Claude Code", agent: true } }));
  const rows = spaces.map((s, i) => ({ address: `t${i}`, terminal: `t${i}`, title: `agent ${i}`, stage: i % 3 ? "idle" : "working", space: { id: s.id, name: s.name }, program: { name: "Claude Code" } }));
  const { default: Sidebar, Hover, Flashes } = await load("./sidebar.js", {
    net: { default: { connect: async () => { throw new Error("no hub here"); } } },
    herdr: {
      terminals: () => (reads.terminals++, panes.map((p) => ({ address: p.terminal, state: "live", parent: null }))),
      focused: () => (reads.focused++, { space: "s0", tab: "tb0", terminal: "t0" }),
      spaces: () => spaces,
      panes: () => panes,
      agents: () => [],
      machines: () => [],
      shared: () => null,
      setShared: () => null,
      setAgentOrder: () => null,
      run: () => null,
      window: () => ({ platform: "linux", titlebar: "none", fullscreen: false }),
      theme: () => ({ foreground: "#ededed", background: "#1e1e1e", hover: "#2a2a2a", muted: "#a0a0a0", dim: "#707070", border: "#333333" }),
      settings: () => ({}),
      props: () => ({}),
      keys: () => [],
    },
  });
  const built = [];
  const termRows = Sidebar.prototype.termRows;
  Sidebar.prototype.termRows = function (k, space, ...rest) {
    built.push(space.id);
    return termRows.call(this, k, space, ...rest);
  };
  const sidebar = Object.create(Sidebar.prototype);
  Object.assign(sidebar, { spaces: [], counts: {}, place: null, width: 268, folded: new Set(), repos: new Map(), machineList: [], drag: null, update: null, web: null });
  sidebar.agents = { rows, pins: [], value: { rows, tickets: [] }, state: "live", down: false, mode: "stage", hover: null, go() {} };
  sidebar.hover = new Hover();
  sidebar.flashes = new Flashes();
  const cx = { notify() {}, timer: { after() {}, every() {} }, spawn() {} };
  sidebar.render(cx);
  assert.equal(reads.terminals, 1, "terminals() once per render");
  assert.equal(reads.focused, 1, "focused() once per render");
  assert.equal(built.length, new Set(built).size, "each space's terminal lines built once");
  assert.equal(built.length, N);
});

test("a worktree's space is drawn once, under the first of the spaces on its main checkout", async () => {
  const folders = { main1: "/src/api", main2: "/src/api", other: "/src/web", tree: "/src/api-quotas" };
  const spaces = Object.entries(folders).map(([id, folder]) => ({ id, name: id, folder, tabs: [] }));
  const drawn = [];
  const { default: Sidebar } = await load("./sidebar.js", {
    net: { default: { connect: async () => { throw new Error("no hub here"); } } },
    "gpui-base": {
      h_flex: () => {
        const el = new Proxy({}, { get: (_t, name) => (...args) => (name === "id" && drawn.push(args[0]), el) });
        return el;
      },
    },
    herdr: {
      terminals: () => [],
      focused: () => ({}),
      spaces: () => spaces,
      panes: () => [],
      agents: () => [],
      machines: () => [],
      shared: () => null,
      setShared: () => null,
      window: () => ({ platform: "linux" }),
      theme: () => ({}),
      settings: () => ({}),
      keys: () => [],
    },
  });
  const sidebar = Object.create(Sidebar.prototype);
  const api = { common: "/src/api/.git", linked: false };
  const repos = new Map([["/src/api", api], ["/src/web", { common: "/src/web/.git", linked: false }], ["/src/api-quotas", { ...api, linked: true }]]);
  Object.assign(sidebar, { folded: new Set(), repos, machineList: [], drag: null });
  sidebar.agents = { rows: [], pins: [], value: { rows: [], tickets: [] } };
  sidebar.spaceRows({}, { notify() {}, spawn() {} });
  const ids = spaces.map((s) => `space-${s.id}`);
  assert.deepEqual(drawn.filter((id) => ids.includes(id)), ["space-main1", "space-tree", "space-main2", "space-other"]);
});
