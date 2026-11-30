import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createContext, SourceTextModule, SyntheticModule } from "node:vm";
import { test } from "node:test";

/** One of the panels' modules on stand-ins for everything it imports: only its pure functions are called. */
async function load(name, stubs = {}) {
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
