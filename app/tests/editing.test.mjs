import assert from "node:assert/strict";
import { test } from "node:test";

import { offsetOf, lineAt, lineSpan, tabLabels, findAll, nearest, lineChanges, continueList, commentOf, toggleComment, moveLines, facts, editorconfig } from "../mods/cockpit/editing.js";

const TEXT = "defmodule Quota do\n  def limit, do: 3\nend\n";

test("a line and column become an offset and back, kept inside the text", () => {
  assert.equal(offsetOf(TEXT, 2, 3), 21);
  assert.equal(TEXT.slice(21, 24), "def");
  assert.deepEqual(lineAt(TEXT, 21), { line: 2, col: 3 });
  assert.equal(offsetOf(TEXT, 2, 400), TEXT.indexOf("\nend"), "a column past the end stops at the line's end");
  assert.equal(offsetOf(TEXT, 99), TEXT.length);
  assert.deepEqual(lineSpan(TEXT, 3), { start: TEXT.indexOf("end"), end: TEXT.indexOf("end") + 3 });
});

test("two tabs with the same name add the end of their folder that tells them apart", () => {
  const labels = tabLabels(["/w/app/mods/cockpit/ui.js", "/w/app/mods/other/ui.js", "/w/README.md"]);
  assert.deepEqual(labels, [{ name: "ui.js", folder: "cockpit" }, { name: "ui.js", folder: "other" }, { name: "README.md", folder: null }]);
  assert.deepEqual(tabLabels(["/a/x/lib/q.ex", "/b/x/lib/q.ex"]).map((l) => l.folder), ["a/x/lib", "b/x/lib"]);
});

test("find follows case, whole words and patterns, and a bad pattern throws", () => {
  assert.equal(findAll("Quota quota quotas", "quota").length, 3);
  assert.equal(findAll("Quota quota quotas", "quota", { caseSensitive: true }).length, 2);
  assert.equal(findAll("Quota quota quotas", "quota", { word: true }).length, 2);
  assert.deepEqual(findAll("a1 b22", "\\d+", { regex: true }), [{ start: 1, end: 2 }, { start: 4, end: 6 }]);
  assert.throws(() => findAll("x", "(", { regex: true }));
  const m = findAll("x x x", "x");
  assert.equal(nearest(m, 1), 1);
  assert.equal(nearest(m, 5), 0, "past the last wraps to the first");
  assert.equal(nearest(m, 2, true), 0);
  assert.equal(nearest(m, 0, true), 2);
});

test("the change strip marks added, changed and deleted lines in the new text", () => {
  const before = "a\nb\nc\nd\ne";
  assert.deepEqual(lineChanges(before, before), []);
  assert.deepEqual(lineChanges(before, "a\nb\nX\nY\nc\nd\ne"), [{ kind: "add", line: 3, count: 2 }]);
  assert.deepEqual(lineChanges(before, "a\nB\nc\nd\ne"), [{ kind: "change", line: 2, count: 1 }]);
  assert.deepEqual(lineChanges(before, "a\nb\ne"), [{ kind: "del", line: 3, count: 2 }]);
  assert.deepEqual(lineChanges("1\n2\n3\n4\n5\n6", "0\n1\n2\n3\nfour\n5"), [{ kind: "add", line: 1, count: 1 }, { kind: "change", line: 5, count: 1 }, { kind: "del", line: 7, count: 1 }]);
  assert.equal(lineChanges(Array.from({ length: 50 }, (_, i) => `a${i}`).join("\n"), Array.from({ length: 50 }, (_, i) => `b${i}`).join("\n"), 10), null);
});

test("a Markdown list continues on ⏎ and an empty item ends it", () => {
  assert.deepEqual(continueList("  - item"), { next: "  - " });
  assert.deepEqual(continueList("3. third"), { next: "4. " });
  assert.deepEqual(continueList("- [x] done"), { next: "- [ ] " });
  assert.deepEqual(continueList("- "), { end: true });
  assert.equal(continueList("plain"), null);
});

test("⌘/ comments lines out at their common indent, and back", () => {
  assert.equal(commentOf("js"), "//");
  assert.equal(commentOf("ex"), "#");
  assert.equal(commentOf("md"), null);
  const out = toggleComment(["  a()", "", "    b()"], "//");
  assert.deepEqual(out, ["  // a()", "", "  //   b()"]);
  assert.deepEqual(toggleComment(out, "//"), ["  a()", "", "    b()"]);
});

test("lines move up and down, and not past an edge", () => {
  assert.deepEqual(moveLines("a\nb\nc", 2, 2, -1), { text: "b\na\nc", from: 1, to: 1 });
  assert.deepEqual(moveLines("a\nb\nc", 1, 2, 1), { text: "c\na\nb", from: 2, to: 3 });
  assert.equal(moveLines("a\nb", 1, 1, -1), null);
});

test("a file's size, lines and line ends", () => {
  assert.deepEqual(facts("é\r\nb\n"), { bytes: 6, lines: 2, eol: "CRLF" });
  assert.deepEqual(facts(""), { bytes: 0, lines: 0, eol: "LF" });
});

test(".editorconfig's indent for a file", () => {
  const cfg = "root = true\n[*]\nindent_style = space\nindent_size = 2\n[*.{go,mk}]\nindent_style = tab\nindent_size = 4\n[Makefile]\nindent_style = tab\n";
  assert.deepEqual(editorconfig(cfg, "lib/quota.ex"), { size: 2, tabs: false });
  assert.deepEqual(editorconfig(cfg, "cmd/main.go"), { size: 4, tabs: true });
  assert.deepEqual(editorconfig(cfg, "Makefile"), { size: 2, tabs: true });
  assert.equal(editorconfig("", "a.js"), null);
});
