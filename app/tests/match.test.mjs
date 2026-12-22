import assert from "node:assert/strict";
import { test } from "node:test";

import { parseQuery, rank, pieces, pushRecent } from "../mods/cockpit/match.js";

const PATHS = [
  "app/mods/cockpit/chat.js",
  "app/mods/cockpit/chat-top.js",
  "app/mods/cockpit/chatstart.js",
  "app/mods/cockpit/hub.js",
  "app/mods/cockpit/ui.js",
  "docs/chat.md",
  "lib/acme/quota.ex",
  "lib/acme/plans/free.ex",
  "test/acme/quota_test.exs",
];

test("a query's words and the line it names", () => {
  assert.deepEqual(parseQuery("chat hub:12"), { words: ["chat", "hub"], line: 12, col: null });
  assert.deepEqual(parseQuery("  UI.js:40:3 "), { words: ["ui.js"], line: 40, col: 3 });
  assert.deepEqual(parseQuery(""), { words: [], line: null, col: null });
});

test("the whole name ranks above a name that starts with the word, above a word inside a name, above folders", () => {
  const { matches } = rank(PATHS, "chat");
  assert.deepEqual(matches.slice(0, 3).map((m) => m.path), ["docs/chat.md", "app/mods/cockpit/chat.js", "app/mods/cockpit/chat-top.js"]);
  const quota = rank(PATHS, "quota").matches.map((m) => m.path);
  assert.equal(quota[0], "lib/acme/quota.ex", "the stem whole before a longer name");
});

test("every word must match, in any order, and a word with a slash looks at the whole path", () => {
  assert.deepEqual(rank(PATHS, "acme free").matches.map((m) => m.path), ["lib/acme/plans/free.ex"]);
  assert.deepEqual(rank(PATHS, "free acme").matches.map((m) => m.path), ["lib/acme/plans/free.ex"]);
  assert.deepEqual(rank(PATHS, "test/ quota").matches.map((m) => m.path), ["test/acme/quota_test.exs"]);
  assert.equal(rank(PATHS, "nothing-like-this").total, 0);
});

test("letters in order still find a file, below every better match", () => {
  const { matches } = rank(PATHS, "cht");
  assert.ok(matches.some((m) => m.path === "app/mods/cockpit/chat.js"));
  assert.deepEqual(matches[0].name, [0, 1, 3], "the letters matched in the name");
});

test("recent files rank higher, and nothing typed lists them first", () => {
  const recent = ["app/mods/cockpit/chatstart.js"];
  assert.equal(rank(PATHS, "chat", { recent }).matches[0].path, "docs/chat.md", "a whole name still wins");
  assert.equal(rank(PATHS, "chats", { recent }).matches[0].path, "app/mods/cockpit/chatstart.js");
  const none = rank(PATHS, "", { recent, limit: 3 });
  assert.equal(none.total, PATHS.length);
  assert.deepEqual(none.matches.map((m) => m.path), ["app/mods/cockpit/chatstart.js", "app/mods/cockpit/chat-top.js", "app/mods/cockpit/chat.js"]);
  assert.ok(none.matches[0].recent);
});

test("the ranking takes less than 100 ms on 30 000 paths", () => {
  const many = [];
  for (let i = 0; i < 30000; i++) many.push(`src/module_${i % 97}/part_${i % 13}/file_${i}.${["js", "ts", "ex", "md"][i % 4]}`);
  const lower = many.map((p) => p.toLowerCase());
  rank(many, "part 12", { lower });
  // The fastest of five runs: the test files run side by side, so one run can wait for a CPU (it took 185 ms so),
  // while a ranking that grew slower makes every run slow.
  let took = Infinity;
  for (let i = 0; i < 5; i++) {
    const t0 = performance.now();
    const r = rank(many, "mod 42 file", { lower });
    took = Math.min(took, performance.now() - t0);
    assert.ok(r.total > 0);
  }
  assert.ok(took < 100, `took ${took.toFixed(1)} ms at best`);
});

test("a name cut at its matched letters", () => {
  assert.deepEqual(pieces("chat.js", [0, 1, 2, 3]), [["chat", true], [".js", false]]);
  assert.deepEqual(pieces("ab", []), [["ab", false]]);
});

test("recent files keep 12 per project, the newest first, and 40 projects", () => {
  let all = {};
  for (let i = 0; i < 14; i++) all = pushRecent(all, "/w/api", `f${i}.js`);
  assert.equal(all["/w/api"].length, 12);
  assert.equal(all["/w/api"][0], "f13.js");
  all = pushRecent(all, "/w/api", "f5.js");
  assert.equal(all["/w/api"][0], "f5.js");
  assert.equal(all["/w/api"].filter((p) => p === "f5.js").length, 1);
  for (let i = 0; i < 45; i++) all = pushRecent(all, `/w/p${i}`, "a.js");
  assert.equal(Object.keys(all).length, 40);
  assert.ok(all["/w/p44"]);
});
