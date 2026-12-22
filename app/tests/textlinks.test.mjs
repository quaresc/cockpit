import assert from "node:assert/strict";
import { test } from "node:test";
import { linkify, linkOf, imagesIn, pathOf, fileAndLine, expand } from "../mods/cockpit/textlinks.js";

test("bare paths and URLs become links, their sentence's punctuation left outside", () => {
  assert.equal(
    linkify("See /tmp/acme/shot.png and ~/code/api/lib/quota.ex:12."),
    "See [/tmp/acme/shot.png](file:///tmp/acme/shot.png) and [~/code/api/lib/quota.ex:12](file://~/code/api/lib/quota.ex:12).",
  );
  assert.equal(
    linkify("Open https://github.com/acme/api/pull/12, then (https://linear.app/acme/issue/ENG-412)."),
    "Open [https://github.com/acme/api/pull/12](https://github.com/acme/api/pull/12), then ([https://linear.app/acme/issue/ENG-412](https://linear.app/acme/issue/ENG-412)).",
  );
});

test("a code span holding only a path or a URL is linked, and what Markdown already links stays as written", () => {
  assert.equal(linkify("In `~/code/api` run `mix test`."), "In [`~/code/api`](file://~/code/api) run `mix test`.");
  const kept = "Read [the docs](https://acme.example/a/b), <https://acme.example/c> and `/tmp/a b`.";
  assert.equal(linkify(kept), kept);
});

test("a slash command, a relative path and a URL's own path are no path", () => {
  const plain = "Type /plan, then edit lib/quota.ex.";
  assert.equal(linkify(plain), plain);
  assert.equal(linkify("https://acme.example/a/b"), "[https://acme.example/a/b](https://acme.example/a/b)");
});

test("the images a text names are found once each, under home, never a web picture", () => {
  const text = "Before ~/shots/before.png, after /tmp/acme/after.webp and /tmp/acme/after.webp again; https://acme.example/x/y.png is a page.";
  assert.deepEqual(imagesIn(text, "/Users/me"), ["/Users/me/shots/before.png", "/tmp/acme/after.webp"]);
  assert.deepEqual(imagesIn("a /tmp/1.png b /tmp/2.png c /tmp/3.png", "/h", 2), ["/tmp/1.png", "/tmp/2.png"]);
});

test("a clicked path is read back whole, with its line", () => {
  assert.equal(pathOf("file:///tmp/acme%20notes/plan.md"), "/tmp/acme notes/plan.md");
  assert.equal(pathOf("https://acme.example"), null);
  assert.deepEqual(fileAndLine("/r/api/lib/quota.ex:42"), { file: "/r/api/lib/quota.ex", line: 42 });
  assert.deepEqual(fileAndLine("/r/api/README.md"), { file: "/r/api/README.md", line: null });
  assert.equal(expand("~/code/api", "/Users/me"), "/Users/me/code/api");
});

test("Windows drive and UNC paths link and images remain local", () => {
  assert.equal(linkify(String.raw`Read C:\acme\api\README.md:12.`), String.raw`Read [C:\acme\api\README.md:12](file:///C:/acme/api/README.md:12).`);
  assert.equal(linkify("Read `C:/acme/api/README.md`."), "Read [`C:/acme/api/README.md`](file:///C:/acme/api/README.md).");
  assert.equal(pathOf("file:///C:/acme/api/README.md:12"), "C:/acme/api/README.md:12");
  assert.deepEqual(fileAndLine(String.raw`C:\acme\api\README.md:12`), { file: String.raw`C:\acme\api\README.md`, line: 12 });
  assert.equal(pathOf("file://C:/acme/api/README.md"), "C:/acme/api/README.md");
  assert.deepEqual(imagesIn(String.raw`C:\acme\before.png C:/acme/after.webp \\acme\api\shot.png`, "C:/acme"), [String.raw`C:\acme\before.png`, "C:/acme/after.webp", String.raw`\\acme\api\shot.png`]);
  assert.equal(linkify(String.raw`Read \\acme\api\README.md`), String.raw`Read [\\acme\api\README.md](file:////acme/api/README.md)`);
});

test("prose with a drive word, a ratio, a time or a URL holding a drive path stays text", () => {
  for (const prose of [
    "Is the C: drive full?",
    String.raw`Open the C:\ drive`,
    "a 3/4 cup, a/b and 12:30",
    "see http://acme.example/C:/api/README.md",
    "the ratio is 4:3/2",
    "x:/y",
  ]) {
    const out = linkify(prose);
    assert.ok(!out.includes("file://"), `${prose} -> ${out}`);
  }
  assert.equal(linkify("see https://acme.example/C:/api"), "see [https://acme.example/C:/api](https://acme.example/C:/api)");
  assert.deepEqual(imagesIn("http://acme.example/C:/shot.png"), []);
});

test("a Windows path with spaces, a dot-dot or a trailing slash links only its first segment run", () => {
  assert.equal(linkify(String.raw`C:\acme\api\ now`), String.raw`[C:\acme\api](file:///C:/acme/api)\ now`);
  assert.equal(linkOf(String.raw`C:\acme api\a b.md`), "file:///C:/acme%20api/a%20b.md");
});

test("a long line of brackets links in one pass, and what it keeps is unchanged", () => {
  for (const unit of ["[", "[x](", "<a:b"]) {
    const line = unit.repeat(Math.ceil(40_000 / unit.length));
    const started = performance.now();
    assert.equal(linkify(line), line);
    assert.ok(performance.now() - started < 50, `${unit} × ${line.length} took ${Math.round(performance.now() - started)} ms`);
  }
  const kept = "[a [b](https://acme.example/b) and [c](https://en.wikipedia.org/wiki/Foo_(bar)) <https://acme.example/c>";
  assert.equal(linkify(kept), kept);
});
