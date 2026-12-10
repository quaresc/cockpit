import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";
import { test } from "node:test";
import { spawnSync } from "node:child_process";

/** One of the panels' modules on stand-ins for everything it imports: only its pure functions are called. */
async function load(name, stubs = {}) {
  stubs["./hub.js"] = { shellScript: (script) => script, ...stubs["./hub.js"] };
  stubs["gpui-base"] = { InputState: { new: () => ({ on() {}, value: () => "" }) }, ...stubs["gpui-base"] };
  stubs["herdr"] = { watchFolder: () => new Promise(() => {}), ...stubs["herdr"] };
  stubs["./ui.js"] = { Toaster: class {}, ...stubs["./ui.js"] };
  const context = createContext({ console });
  const source = await readFile(new URL(`../mods/cockpit/${name}`, import.meta.url), "utf8");
  const mod = new SourceTextModule(source, { context, identifier: name });
  const stub = (spec) => {
    const values = stubs[spec] ?? {};
    const names = [...new Set([...Object.keys(values), ...[...source.matchAll(new RegExp(`import \\{([^}]*)\\} from "${spec.replace(/[./]/g, "\\$&")}"`, "g"))].flatMap((m) => m[1].split(",").map((s) => s.trim().split(/\s+as\s+/)[0]).filter(Boolean))])];
    const star = new RegExp(`import \\* as \\w+ from "${spec.replace(/[./]/g, "\\$&")}"`).test(source);
    return new SyntheticModule(star ? [...names, "default"] : names, function () {
      for (const n of names) this.setExport(n, values[n] ?? (() => null));
      if (star) this.setExport("default", values);
    }, { context, identifier: spec });
  };
  await mod.link(async (spec) => {
    const m = stub(spec);
    await m.link(() => {});
    return m;
  });
  await mod.evaluate();
  return mod.namespace;
}

test("Files marks each changed file and counts the changes under every folder up to its repository", async () => {
  const files = await load("files.js");
  const { files: marks, under } = files.marksOf([{ root: "/w/api", files: [{ path: "lib/quota.ex", status: "M" }, { path: "lib/plans/free.ex", status: "A" }] }]);
  assert.equal(marks.get("/w/api/lib/quota.ex"), "M");
  assert.equal(under.get("/w/api/lib"), 2);
  assert.equal(under.get("/w/api/lib/plans"), 1);
  assert.equal(under.get("/w/api"), 2, "the repository's own row counts them all");
  assert.equal(under.get("/w"), undefined, "nothing above the repository");
});

test("Files opens the way from the root down to each repository the agent works in, and one outside it on its own", async () => {
  const files = await load("files.js");
  const repos = [{ path: "/w/apps/api" }, { path: "/elsewhere/web" }];
  assert.deepEqual([...files.pathsTo("/w", repos)], ["/w/apps", "/w/apps/api", "/elsewhere/web"]);
  assert.deepEqual(files.outside("/w", repos).map((r) => r.path), ["/elsewhere/web"], "listed above the folder's tree");
});

test("a status entry reads as one letter: conflicts, deletions, additions and new files, else a change", async () => {
  const projects = await load("projects.js");
  assert.deepEqual(["UU", " D", "??", "A ", " M", "AA"].map(projects.statusLetter), ["U", "D", "A", "A", "M", "U"]);
});

test("the Git panel shows the shown repository first, and a commit's page from its remote", async () => {
  const git = await load("git.js");
  const g = Object.create(git.default.prototype);
  g.repos = [{ path: "/w/api", name: "api" }, { path: "/w/web", name: "web" }];
  g.picked = null;
  assert.equal(g.root, "/w/api", "the one the agent touched last");
  g.picked = "/w/web";
  assert.equal(g.root, "/w/web");
  assert.equal(git.webOf("git@github.com:acme/api.git"), "https://github.com/acme/api");
  assert.equal(git.webOf("https://gitlab.example.com/acme/web.git\n"), "https://gitlab.example.com/acme/web");
  assert.equal(git.webOf("/srv/git/api"), null);
});

test("Files opens the folders down to a file, whichever spelling of /tmp it is given, and checks new names", async () => {
  const files = await load("files.js");
  assert.deepEqual([...files.foldersTo("/w/api", "/w/api/lib/acme/quota.ex")], ["/w/api/lib", "/w/api/lib/acme"]);
  assert.deepEqual([...files.foldersTo("/private/tmp/w", "/tmp/w/lib/q.ex")], ["/private/tmp/w/lib"]);
  assert.deepEqual([...files.foldersTo("/w/api", "/elsewhere/q.ex")], []);
  assert.deepEqual(["a.ex", "", ".", "..", "a/b"].map(files.validName), [true, false, false, false, false]);
  assert.deepEqual(["quota.ex", "logo.png", "mix.lock", "Makefile", "notes.md"].map(files.fileIcon), ["code", "image", "table", "terminal", "file-text"]);
});

test("Windows panels normalize hub paths and use the installed shell for folder listing", async () => {
  const projects = await load("projects.js", { herdr: {
    window: () => ({ platform: "windows" }),
    shared: () => ({ cwd: "C:\\acme", repos: [{ path: "C:\\acme\\api", name: "api" }] }),
  } });
  assert.equal(projects.where().cwd, "C:/acme");
  assert.equal(projects.where().repos[0].path, "C:/acme/api");
  const calls = [];
  const files = await load("files.js", {
    herdr: { exec: async (...args) => { calls.push(args); return { code: 0, stdout: "d\0api\0f\0notes.txt\0" }; } },
    "./hub.js": { tool: async (name) => { assert.equal(name, "sh"); return "C:/Program Files/Git/usr/bin/sh.exe"; } },
    "./projects.js": { where: () => ({ cwd: "C:/acme", repos: [] }), whereKey: () => "acme", reposOf: async () => [] },
  });
  let pending;
  const cx = { spawn: (run) => { pending = run(cx); }, notify() {}, timer: { every() {} } };
  const tree = new files.default();
  tree.init({}, cx);
  await pending;
  assert.equal(calls[0][0], "C:/Program Files/Git/usr/bin/sh.exe");
  assert.equal(calls[0][1].at(-1), "C:/acme");
  assert.deepEqual(Array.from(tree.entries.get("C:/acme"), (e) => [e.name, e.dir]), [["api", true], ["notes.txt", false]]);
});

test("Windows path sources normalize drive, UNC, mixed and spaced paths while Unix spelling stays intact", async () => {
  for (const platform of ["windows", "linux", "macos"]) {
    for (const [path, windows] of [
      ["C:\\", "C:/"], ["c:/", "c:/"], ["\\\\server\\share\\acme\\", "//server/share/acme/"],
      ["C:\\acme/api\\", "C:/acme/api/"], ["C:\\acme work\\api", "C:/acme work/api"], ["/acme/back\\slash", "/acme/back/slash"],
    ]) {
      const projects = await load("projects.js", { herdr: {
        window: () => ({ platform }), shared: () => ({ cwd: path, repos: [{ path, name: "api" }] }),
      } });
      const expected = platform === "windows" ? windows : path;
      assert.equal(projects.where().cwd, expected);
      assert.equal(projects.where().repos[0].path, expected);
    }
  }
});

test("Windows pane, focus, space and git fallback paths share separators and trim CRLF", async () => {
  for (const source of ["pane", "focus", "space"]) {
    const path = "c:\\acme work\\api";
    const projects = await load("projects.js", { herdr: {
      window: () => ({ platform: "windows" }), shared: () => null,
      spaces: () => [{ active: true, folder: path }],
      focused: () => source === "pane" ? { pane: "p1" } : source === "focus" ? { cwd: path } : null,
      panes: () => [{ pane: "p1", cwd: path }],
      exec: async (program, args, options) => {
        assert.equal(program, "git");
        assert.equal(options.cwd, "c:/acme work/api");
        return { code: 0, stdout: "c:\\acme work\\api\r\n" };
      },
    } });
    assert.equal(projects.where().cwd, "c:/acme work/api");
    const repos = await projects.reposOf(projects.where());
    assert.equal(repos[0].path, "c:/acme work/api");
    assert.equal(repos[0].name, "api");
  }
});

test("Files awaits shell lookup, preserves path arguments and fails closed without Git tools", async () => {
  for (const missing of [false, true]) {
    for (const path of ["C:/", "c:/acme work/api/", "//server/share/acme", "C:/acme/api"]) {
      const calls = [];
      const hub = await load("hub.js", {
        net: { default: {} },
        herdr: {
          window: () => ({ platform: "windows" }), appHome: () => "C:/acme/herdr",
          readTextFile: async () => JSON.stringify(missing ? {} : { unixbin: "C:/Program Files/Git/usr/bin" }),
        },
      });
      const files = await load("files.js", {
        herdr: { exec: async (...args) => { calls.push(args); return { code: 0, stdout: "f\0notes.txt\0d\0api\0" }; } },
        "./hub.js": { tool: hub.tool },
        "./projects.js": { where: () => ({ cwd: path, repos: [] }), whereKey: () => path, reposOf: async () => [] },
      });
      let pending;
      const cx = { spawn: (run) => { pending = run(cx); }, notify() {}, timer: { every() {} } };
      const tree = new files.default();
      tree.init({}, cx);
      await pending;
      assert.equal(calls.length, missing ? 0 : 1);
      if (!missing) {
        assert.equal(calls[0][0], "C:/Program Files/Git/usr/bin/sh.exe");
        assert.equal(calls[0][1].at(-1), path);
        assert.deepEqual(Array.from(tree.entries.get(path), (e) => [e.name, e.dir]), [["api", true], ["notes.txt", false]]);
      }
    }
  }
  const unix = await load("hub.js", { net: { default: {} }, herdr: { window: () => ({ platform: "linux" }) } });
  assert.equal(await unix.tool("sh"), "sh");
});

test("Windows Files treats repositories below a drive root as descendants", async () => {
  const projects = await load("projects.js", { herdr: {
    window: () => ({ platform: "windows" }), shared: () => ({ cwd: "C:\\", repos: [{ path: "C:\\acme\\api" }] }),
  } });
  const files = await load("files.js", { herdr: { window: () => ({ platform: "windows" }) } });
  const w = projects.where();
  assert.deepEqual(Array.from(files.pathsTo(w.cwd, w.repos)), ["C:/acme", "C:/acme/api"]);
  assert.equal(files.outside(w.cwd, w.repos).length, 0);
});

test("Windows Files compares drive letters and directory names without case sensitivity", async () => {
  const projects = await load("projects.js", { herdr: {
    window: () => ({ platform: "windows" }), shared: () => ({ cwd: "c:\\acme", repos: [{ path: "C:\\ACME\\apps\\api" }] }),
  } });
  const files = await load("files.js", { herdr: { window: () => ({ platform: "windows" }) } });
  const w = projects.where();
  assert.equal(files.outside(w.cwd, w.repos).length, 0);
  assert.equal(files.pathsTo(w.cwd, w.repos).size, 2);
});

test("Windows Files treats a trailing folder separator as the same root", async () => {
  const projects = await load("projects.js", { herdr: {
    window: () => ({ platform: "windows" }), shared: () => ({ cwd: "C:\\acme\\", repos: [{ path: "C:\\acme\\apps\\api" }] }),
  } });
  const files = await load("files.js", { herdr: { window: () => ({ platform: "windows" }) } });
  const w = projects.where();
  assert.equal(files.outside(w.cwd, w.repos).length, 0);
  assert.equal(files.pathsTo(w.cwd, w.repos).size, 2);
});


test("Windows Files opens listed folders across case differences and keeps their display spelling", async () => {
  const files = await load("files.js", { herdr: { window: () => ({ platform: "windows" }) } });
  const tree = new files.default();
  tree.root = "c:/Acme/";
  tree.repos = [{ path: "C:/ACME/Apps/API/" }, { path: "C:/Acme-other/web" }];
  tree.open = new Set(Array.from(files.pathsTo(tree.root, tree.repos), (path) => path.toLowerCase()));
  tree.entries = new Map([
    ["c:/acme", [{ name: "apps", dir: true }]],
    ["c:/acme/apps", [{ name: "Api", dir: true }]],
    ["c:/acme/apps/api", [{ name: "Quota.ex", dir: false }]],
  ]);
  assert.deepEqual(Array.from(tree.rows(), (row) => row.path), ["C:/Acme-other/web", "c:/Acme/apps", "c:/Acme/apps/Api", "c:/Acme/apps/Api/Quota.ex"]);
  const marks = files.marksOf([{ root: "C:/ACME/Apps/API", files: [{ path: "quota.ex", status: "M" }] }]);
  assert.equal(marks.files.get("c:/acme/apps/api/quota.ex"), "M");
  assert.equal(marks.under.get("c:/acme/apps/api"), 1);
  tree.toggle("c:/Acme/apps", { notify() {} });
  assert.equal(tree.open.has("c:/acme/apps/api"), false);
});

test("Files preserves Unix path case and Windows UNC ancestry boundaries", async () => {
  const unix = await load("files.js", { herdr: { window: () => ({ platform: "linux" }) } });
  assert.equal(unix.outside("/acme", [{ path: "/ACME/api" }]).length, 1);
  assert.deepEqual(Array.from(unix.pathsTo("/acme", [{ path: "/ACME/api" }])), ["/ACME/api"]);
  const windows = await load("files.js", { herdr: { window: () => ({ platform: "windows" }) } });
  const tree = new windows.default();
  tree.root = "C:/";
  tree.repos = [{ path: "C:/Acme/API" }];
  tree.open = new Set(Array.from(windows.pathsTo(tree.root, tree.repos), (p) => p.toLowerCase()));
  tree.entries = new Map([["c:/", [{ name: "Acme", dir: true }]], ["c:/acme", [{ name: "API", dir: true }]]]);
  assert.deepEqual(Array.from(tree.rows(), (r) => r.path), ["C:/Acme", "C:/Acme/API"]);
  assert.equal(windows.marksOf([{ root: "C:/", files: [{ path: "Quota.ex", status: "M" }] }]).under.get("c:/"), 1);
  tree.root = null;
  tree.repos = [];
  assert.deepEqual(Array.from(tree.rows()), []);
  const repos = [{ path: "//SERVER/Share/Acme/API/" }, { path: "//server/share-other/api" }];
  assert.deepEqual(Array.from(windows.pathsTo("//server/share/", repos)), ["//server/share/Acme", "//server/share/Acme/API", "//server/share-other/api"]);
  assert.deepEqual(Array.from(windows.outside("//server/share/", repos), (r) => r.path), ["//server/share-other/api"]);
});

test("the Git header uses a Windows basename when no repository name is given", async () => {
  const drawn = [];
  const element = () => new Proxy({}, { get: (_, method) => (...args) => { drawn.push([method, ...args]); return element(); } });
  const git = await load("git.js", {
    herdr: { settings: () => ({}) },
    "gpui-base": { h_flex: element }, "gpui-kit": { div: element },
    "./ui.js": { Icon: () => null, Spinner: () => null, TEXT: {}, RADIUS: {} },
  });
  const panel = Object.create(git.default.prototype);
  panel.repos = [{ path: String.raw`C:\acme\api` }];
  panel.header({});
  assert.ok(drawn.some(([method, value]) => method === "child" && value === "api"));
});

test("Windows Files reveals native paths across case differences and refuses path separators in new names", async () => {
  const files = await load("files.js", { herdr: { window: () => ({ platform: "windows" }) } });
  assert.deepEqual([...files.foldersTo("c:/", String.raw`C:\Acme\api\quota.ex`)], ["c:/Acme", "c:/Acme/api"]);
  assert.deepEqual([...files.foldersTo("//server/share/", String.raw`\\SERVER\SHARE\api\quota.ex`)], ["//server/share/api"]);
  assert.deepEqual([...files.foldersTo("C:/acme", "C:/acme-other/quota.ex")], []);
  assert.deepEqual(["quota.ex", String.raw`..\quota.ex`, "C:quota.ex"].map(files.validName), [true, false, false]);
  const tree = new files.default();
  tree.root = "c:/";
  tree.open = new Set(["c:/acme", "c:/acme/api"]);
  tree.reveal(String.raw`C:\Acme\api\quota.ex`, { notify() {} });
  assert.equal(tree.picked, "c:/Acme/api/quota.ex");
});

test("Windows editor tabs normalize native paths and give Git and watchers their folder, including a drive root", async () => {
  for (const [file, folder] of [[String.raw`C:\Acme\api\quota.ex`, "C:/Acme/api"], [String.raw`C:\quota.ex`, "C:/"]]) {
    const calls = [], watched = [];
    const code = await load("code.js", { herdr: {
      window: () => ({ platform: "windows" }),
      shared: (key) => key === "cockpit.code.tabs" ? { "pane:none": [{ file }] } : null,
      exec: async (...args) => { calls.push(args); return { code: 0, stdout: "acme" }; },
      watchFolder: (path) => { watched.push(path); return new Promise(() => {}); },
    } });
    const editor = new code.default();
    editor.init({ file });
    assert.equal(editor.tabs.length, 1, "the restored tab and incoming native path name the same file");
    assert.equal(editor.active, file.replaceAll("\\", "/"));
    let pending;
    const cx = { spawn: (run) => { pending = run(cx); }, notify() {} };
    editor.readHead(editor.doc(editor.active), cx);
    await pending;
    assert.equal(calls[0][1][1], folder);
    editor.watch(cx);
    assert.deepEqual(watched, [folder]);
  }
});

test("Windows shell scripts find Git utilities even when usr/bin is absent from PATH", { skip: process.platform !== "win32" }, async () => {
  const hub = await load("hub.js", { net: { default: {} }, herdr: { window: () => ({ platform: "windows" }) } });
  const shell = spawnSync("where.exe", ["sh"], { encoding: "utf8" }).stdout.trim().split(/\r?\n/)[0];
  const result = spawnSync(shell, ["-c", hub.shellScript("command -v head && command -v mkdir")], {
    encoding: "utf8", env: { ...process.env, PATH: `${process.env.SystemRoot}/System32` },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /head/);
  assert.match(result.stdout, /mkdir/);
});

test("Files reveals a file in Explorer on Windows with its backslash path, and in Finder elsewhere", async () => {
  for (const [platform, program, args] of [["windows", "explorer.exe", ["/select,", String.raw`C:\Acme\api\quota.ex`]], ["macos", "open", ["-R", "C:/Acme/api/quota.ex"]]]) {
    const calls = [];
    const files = await load("files.js", { herdr: { window: () => ({ platform }), exec: async (...call) => { calls.push(call); return { code: 0 }; } } });
    files.default.prototype.finder.call({}, "C:/Acme/api/quota.ex");
    assert.equal(JSON.stringify(calls), JSON.stringify([[program, args]]), platform); // the module runs in its own realm
  }
});

test("an editor's .cmd shim runs by name on Windows, never through cmd, and the plain program is the fallback; elsewhere it is the program", async () => {
  for (const [platform, shim, expected] of [["windows", true, ["code.cmd"]], ["windows", false, ["code.cmd", "code"]], ["macos", false, ["code"]]]) {
    const calls = [];
    const exec = async (name, args) => { calls.push(name); if (shim === false && name === "code.cmd") throw new Error("not found"); return { code: 0, args }; };
    const hub = await load("hub.js", { net: { default: {} }, herdr: { window: () => ({ platform }), exec } });
    const result = await hub.execCommand("code", ["-g", "C:/Acme/api/quota.ex:3"]);
    assert.deepEqual(calls, expected, `${platform} ${shim}`);
    assert.deepEqual(result.args, ["-g", "C:/Acme/api/quota.ex:3"]);
  }
});

test("every shell the mod runs goes through hub.tool, so Windows finds Git's sh", async () => {
  const { readdir } = await import("node:fs/promises");
  const folder = new URL("../mods/cockpit/", import.meta.url);
  for (const name of (await readdir(folder)).filter((n) => n.endsWith(".js"))) {
    const text = await readFile(new URL(name, folder), "utf8");
    assert.doesNotMatch(text, /exec\(\s*["'](?:sh|bash)["']/, name);
  }
});

test("Files trashes into Windows' Recycle Bin, and into Finder's Trash elsewhere", async () => {
  for (const platform of ["windows", "macos"]) {
    const calls = [];
    const files = await load("files.js", {
      herdr: { window: () => ({ platform }), exec: async (...args) => { calls.push(args); return { code: 0 }; } },
      "./hub.js": { tool: async () => "sh", shellScript: (s) => s },
    });
    const tree = new files.default();
    const said = [];
    tree.toasts = { push: (_cx, title, o) => said.push([title, o.description]) };
    tree.refresh = () => {};
    let pending;
    tree.trash("C:/acme/it's $(x).txt", { spawn: (run) => { pending = run({}); } });
    await pending;
    const [, [, script, , path]] = calls[0];
    assert.equal(path, "C:/acme/it's $(x).txt");
    if (platform === "windows") {
      assert.match(script, /SendToRecycleBin/);
      assert.match(script, /^P="\$1" powershell\.exe /);
      assert.match(script, /DriveType -ne "Fixed"/);
      assert.doesNotMatch(script.split("-Command '")[1].slice(0, -1), /'/, "the PowerShell body stays inside sh's single quotes");
      assert.deepEqual(said, [["it's $(x).txt is in the Recycle Bin", "Put it back from the Recycle Bin."]]);
    } else {
      assert.match(script, /osascript/);
      assert.deepEqual(said, [["it's $(x).txt is in the Trash", "Put it back from the Trash in Finder."]]);
    }
  }
});

test("Files says why a file stayed out of the Recycle Bin", async () => {
  const files = await load("files.js", {
    herdr: { window: () => ({ platform: "windows" }), exec: async () => ({ code: 1, stderr: "E:\\ has no Recycle Bin\r\n" }) },
    "./hub.js": { tool: async () => "sh", shellScript: (s) => s },
  });
  const tree = new files.default();
  const said = [];
  tree.toasts = { push: (_cx, title, o) => said.push([title, o.kind, o.description]) };
  tree.refresh = () => {};
  let pending;
  tree.trash("E:/a.txt", { spawn: (run) => { pending = run({}); } });
  await pending;
  assert.deepEqual(said, [["Not moved to the Recycle Bin", "error", "E:\\ has no Recycle Bin"]]);
});
