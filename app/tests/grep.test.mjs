import assert from "node:assert/strict";
import { test } from "node:test";

import { args, gitArgs, parse, parseGit, apply, around, utf16At, pattern, patchOf } from "../mods/cockpit/grep.js";

const rgLine = (path, line, text, subs) =>
  JSON.stringify({ type: "match", data: { path: { text: path }, lines: { text: `${text}\n` }, line_number: line, submatches: subs.map(([start, end]) => ({ match: { text: "" }, start, end })) } });

test("ripgrep's arguments follow the flags: case, word, pattern, ignored files and globs", () => {
  const a = args("quota", {});
  assert.ok(a.includes("--fixed-strings") && a.includes("--ignore-case"));
  assert.deepEqual(a.slice(-4), ["--regexp", "quota", "--", "."]);
  const b = args("quo.a", { caseSensitive: true, word: true, regex: true, include: "lib/**, *.ex", exclude: "*_test.exs", ignored: true });
  assert.ok(b.includes("--case-sensitive") && b.includes("--word-regexp") && b.includes("--no-ignore"));
  assert.ok(!b.includes("--fixed-strings"));
  assert.deepEqual(b.filter((x, i) => b[i - 1] === "--glob"), ["!.git/", "lib/**", "*.ex", "!*_test.exs"]);
});

test("git grep's arguments as the fallback", () => {
  const a = gitArgs("quota", { include: "*.ex" });
  assert.deepEqual(a.slice(0, 6), ["grep", "-n", "-I", "--column", "--full-name", "--untracked"]);
  assert.ok(a.includes("-i") && a.includes("-F"));
  assert.equal(a.at(-1), ":(glob)**/*.ex");
});

test("ripgrep's byte offsets become indexes in the line, past wide characters", () => {
  assert.equal(utf16At("héllo quota", 7), 6);
  assert.equal(utf16At("a😀b", 5), 3);
  const out = parse([rgLine("./lib/quota.ex", 3, "  défaut quota quota", [[10, 15], [16, 21]]), '{"type":"summary"}', "garbage"].join("\n"));
  assert.equal(out.total, 2);
  assert.deepEqual(out.files.map((f) => f.path), ["lib/quota.ex"]);
  assert.deepEqual(out.files[0].matches.map((m) => [m.line, m.start, m.end]), [[3, 9, 14], [3, 15, 20]]);
  assert.equal(out.files[0].matches[0].text.slice(9, 14), "quota");
});

test("a search keeps at most its cap of matches and says there are more", () => {
  const lines = Array.from({ length: 5 }, (_, i) => rgLine("a.txt", i + 1, "x x", [[0, 1], [2, 3]]));
  const out = parse(lines.join("\n"), 7);
  assert.equal(out.total, 7);
  assert.ok(out.more);
});

test("git grep's lines are searched again for every match on them", () => {
  const out = parseGit("lib/quota.ex:4:3:a quota and a Quota\nREADME.md:1:1:quota", "quota", {});
  assert.deepEqual(out.files.map((f) => [f.path, f.matches.length]), [["lib/quota.ex", 2], ["README.md", 1]]);
  assert.deepEqual(out.files[0].matches.map((m) => m.start), [2, 14]);
});

test("a pattern that does not compile throws, a word search stays inside words", () => {
  assert.throws(() => pattern("(", { regex: true }));
  assert.equal("quota quotas".match(pattern("quota", { word: true })).length, 1);
});

test("a replacement applies where each match still stands, and skips one whose line moved", () => {
  const text = "a quota\nb quota quota\n";
  const matches = [
    { line: 1, start: 2, end: 7, text: "a quota" },
    { line: 2, start: 2, end: 7, text: "b quota quota" },
    { line: 2, start: 8, end: 13, text: "b quota quota" },
  ];
  const r = apply(text, matches, "quota", {}, "limit");
  assert.equal(r.text, "a limit\nb limit limit\n");
  assert.equal(r.applied, 3);
  const moved = apply("inserted\n" + text, matches, "quota", {}, "limit");
  assert.equal(moved.applied, 0);
  assert.equal(moved.skipped, 3);
});

test("a pattern replacement fills its groups", () => {
  const r = apply("let max_calls = 3\n", [{ line: 1, start: 4, end: 13, text: "let max_calls = 3" }], "max_(\\w+)", { regex: true }, "limit_$1");
  assert.equal(r.text, "let limit_calls = 3\n");
});

test("a match's line cut around it", () => {
  const m = { start: 40, end: 45, text: `${"x".repeat(40)}quota tail` };
  const a = around(m, 10);
  assert.equal(a.lead, `…${"x".repeat(10)}`);
  assert.equal(a.hit, "quota");
  assert.equal(a.tail, " tail");
});

test("a replacement's preview patch keeps the changed lines with one line of context", () => {
  const p = patchOf("lib/a.ex", "one\ntwo quota\nthree\nfour\nfive quota\n", "one\ntwo limit\nthree\nfour\nfive limit\n");
  assert.match(p, /^diff --git a\/lib\/a.ex b\/lib\/a.ex\n--- a\/lib\/a.ex\n\+\+\+ b\/lib\/a.ex\n/);
  assert.ok(p.includes("@@ -1,3 +1,3 @@\n one\n-two quota\n+two limit\n three\n"));
  assert.ok(p.includes("@@ -4,3 +4,3 @@\n four\n-five quota\n+five limit\n \n"));
});

test("a replacement's preview marks each matched line removed and its new text added", async () => {
  const { previewModel } = await import("../mods/cockpit/grep.js");
  const m = previewModel([{ path: "lib/q.ex", matches: [{ line: 3, start: 2, end: 7, text: "a quota b quota" }, { line: 3, start: 10, end: 15, text: "a quota b quota" }] }], () => "limit");
  const f = m.files[0];
  assert.equal(f.added, 1);
  assert.deepEqual(f.lines.map((l) => l[0]), ["@", "-", "+"]);
  assert.deepEqual(f.lines[2][3].map((p) => p[0]).join(""), "a limit b limit");
  assert.deepEqual(f.lines[1][3].filter((p) => p[2]).map((p) => p[0]), ["quota", "quota"]);
  assert.deepEqual(f.hunks[0], { id: "lib/q.ex:3", at: 0, end: 3, header: "line 3" });
});
