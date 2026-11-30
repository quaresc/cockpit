import assert from "node:assert/strict";
import { test } from "node:test";

import { parseLog, refsOf, lanes, parseRefs, parseStatus, parseNumstat, splitPatch, hunkPatch, shortAgo, initials, stamp, parseStashes } from "../mods/cockpit/gitlog.js";

const US = "\x1f";
const RS = "\x1e";
const rec = (sha, parents, subject, refs = "", author = "Maya Singh", at = 1_700_000_000) => [sha, parents.join(" "), author, at, subject, refs].join(US) + RS;
const c = (sha, ...parents) => ({ sha, parents });

test("the log reads into commits with their parents, author, time and refs", () => {
  const out = parseLog(`${rec("a".repeat(40), ["b".repeat(40)], "Enforce daily quotas", "HEAD -> main, origin/main, tag: v1.2")}\n${rec("b".repeat(40), [], "First")}\n`);
  assert.equal(out.length, 2);
  assert.deepEqual(out[0].parents, ["b".repeat(40)]);
  assert.equal(out[0].at, 1_700_000_000_000);
  assert.deepEqual(out[0].refs, [{ name: "main", kind: "head" }, { name: "origin/main", kind: "remote" }, { name: "v1.2", kind: "tag" }]);
  assert.deepEqual(out[1].parents, []);
});

test("refs leave out HEAD alone and a remote's HEAD", () => {
  assert.deepEqual(refsOf("HEAD, origin/HEAD, feature/goto"), [{ name: "feature/goto", kind: "remote" }]);
  assert.deepEqual(refsOf("eng-412"), [{ name: "eng-412", kind: "branch" }]);
});

test("a straight history keeps one lane", () => {
  const { rows, width } = lanes([c("3", "2"), c("2", "1"), c("1")]);
  assert.equal(width, 1);
  assert.deepEqual(rows.map((r) => r.lane), [0, 0, 0]);
  assert.deepEqual(rows[0].segs, [[0, 0.5, 0, 1, 0]], "the tip starts at its node");
  assert.deepEqual(rows[1].segs, [[0, 0, 0, 0.5, 0], [0, 0.5, 0, 1, 0]]);
  assert.deepEqual(rows[2].segs, [[0, 0, 0, 0.5, 0]], "the root ends at its node");
});

test("a branch opens a second lane that comes back into its fork", () => {
  // main: M (merge of 3 and F) ← 3 ← 1; feature: F ← 1.
  const { rows, width } = lanes([c("M", "3", "F"), c("3", "1"), c("F", "1"), c("1")]);
  assert.equal(width, 2);
  assert.deepEqual(rows.map((r) => r.lane), [0, 0, 1, 0]);
  assert.ok(rows[0].merge);
  assert.ok(rows[0].segs.some((s) => s[0] === 0 && s[2] === 1 && s[1] === 0.5), "the merge opens the feature lane");
  assert.ok(rows[1].segs.some((s) => s[0] === 1 && s[2] === 1 && s[1] === 0 && s[3] === 1), "the feature lane passes by 3");
  const last = rows[3].segs.filter((s) => s[3] === 0.5);
  assert.deepEqual(last.map((s) => s[0]).sort(), [0, 1], "both lanes come into the fork");
});

test("an octopus merge opens a lane per parent, and lanes ending leave the others straight", () => {
  const { rows, width } = lanes([c("O", "a", "b", "c"), c("a", "r"), c("b", "r"), c("c", "r"), c("r")]);
  assert.equal(width, 3);
  assert.deepEqual(rows.map((r) => r.lane), [0, 0, 1, 2, 0]);
  assert.equal(rows[0].segs.filter((s) => s[1] === 0.5).length, 3);
  // b's row: lane 0 (waiting for r) and lane 2 (waiting for c) pass by straight.
  assert.ok(rows[2].segs.some((s) => s[0] === 2 && s[2] === 2));
});

test("two branch tips each start their own lane", () => {
  const { rows } = lanes([c("x", "r"), c("y", "r"), c("r")]);
  assert.deepEqual(rows.map((r) => r.lane), [0, 1, 0]);
  assert.notEqual(rows[0].colour, rows[1].colour);
});

test("refs read into local branches with their tracking, remotes by name, and tags newest first", () => {
  const line = (...f) => f.join(US) + RS;
  const out = parseRefs(
    line("refs/heads/main", "origin/main", "[ahead 3]", "1700000000", "Quotas", "*") +
      line("refs/heads/eng-412", "origin/eng-412", "[gone]", "1700000100", "WIP", " ") +
      line("refs/remotes/origin/HEAD", "", "", "1700000000", "", " ") +
      line("refs/remotes/origin/main", "", "", "1700000000", "Quotas", " ") +
      line("refs/tags/v1.0", "", "", "1600000000", "1.0", " ") +
      line("refs/tags/v1.1", "", "", "1650000000", "1.1", " "),
  );
  assert.deepEqual(out.branches.map((b) => [b.name, b.ahead, b.gone, b.head]), [["main", 3, false, true], ["eng-412", 0, true, false]]);
  assert.deepEqual(Object.keys(out.remotes), ["origin"]);
  assert.deepEqual(out.remotes.origin.map((r) => r.name), ["origin/main"]);
  assert.deepEqual(out.tags.map((t) => t.name), ["v1.1", "v1.0"]);
});

test("porcelain v2 status reads the branch, its tracking and the staged, unstaged, renamed and conflicted files", () => {
  const z = [
    "# branch.oid abc",
    "# branch.head eng-412",
    "# branch.upstream origin/eng-412",
    "# branch.ab +2 -1",
    "1 M. N... 100644 100644 100644 a b lib/quota.ex",
    "1 .M N... 100644 100644 100644 a b lib/plans.ex",
    "1 MM N... 100644 100644 100644 a b README.md",
    "2 R. N... 100644 100644 100644 a b R100 lib/limit.ex",
    "lib/old_limit.ex",
    "u UU N... 100644 100644 100644 100644 a b c lib/conflict.ex",
    "? notes with space.md",
    "",
  ].join("\0");
  const s = parseStatus(z);
  assert.equal(s.branch, "eng-412");
  assert.deepEqual([s.upstream, s.ahead, s.behind], ["origin/eng-412", 2, 1]);
  assert.deepEqual(s.staged.map((f) => [f.mark, f.path, f.from]), [["M", "lib/quota.ex", null], ["M", "README.md", null], ["R", "lib/limit.ex", "lib/old_limit.ex"]]);
  assert.deepEqual(s.unstaged.map((f) => [f.mark, f.path]), [["M", "lib/plans.ex"], ["M", "README.md"], ["?", "notes with space.md"]]);
  assert.deepEqual(s.conflicts.map((f) => f.path), ["lib/conflict.ex"]);
});

test("numstat counts lines per path, a binary file marked, a rename under its new name", () => {
  const out = parseNumstat(["12\t3\tlib/quota.ex", "-\t-\tlogo.png", "4\t0\t", "lib/old.ex", "lib/new.ex", ""].join("\0"));
  assert.deepEqual(out["lib/quota.ex"], { add: 12, del: 3, binary: false });
  assert.equal(out["logo.png"].binary, true);
  assert.deepEqual(out["lib/new.ex"], { add: 4, del: 0, binary: false });
});

test("one hunk of a patch cut out with the file's header, to stage it alone", () => {
  const patch = ["diff --git a/q.ex b/q.ex", "index 1..2 100644", "--- a/q.ex", "+++ b/q.ex", "@@ -1,2 +1,2 @@", "-a", "+b", " c", "@@ -10,1 +10,2 @@", " x", "+y", ""].join("\n");
  assert.equal(splitPatch(patch).hunks.length, 2);
  assert.equal(hunkPatch(patch, 1), ["diff --git a/q.ex b/q.ex", "index 1..2 100644", "--- a/q.ex", "+++ b/q.ex", "@@ -10,1 +10,2 @@", " x", "+y", ""].join("\n"));
  assert.equal(hunkPatch(patch, 2), null);
  assert.equal(hunkPatch("@@ -1 +1 @@\n-a\n+b\n", 0), null, "no header, no patch");
});

test("short ages, initials, the log's stamp and the stashes", () => {
  const now = 1_700_000_000_000;
  assert.deepEqual([0, 5 * 60, 3 * 3600, 2 * 86400, 20 * 86400, 90 * 86400, 800 * 86400].map((s) => shortAgo(now - s * 1000, now)), ["now", "5m", "3h", "2d", "2w", "3mo", "2y"]);
  assert.deepEqual(["Maya Singh", "priya", "", "omar.leo"].map(initials), ["MS", "PR", "?", "OL"]);
  assert.notEqual(stamp("refs a", "h", ""), stamp("refs b", "h", ""));
  assert.deepEqual(parseStashes(`stash@{0}${US}On main: wider rulers${US}1700000000\n`), [{ ref: "stash@{0}", subject: "On main: wider rulers", at: 1_700_000_000_000 }]);
});

test("log parse and lanes take less than 50 ms on 1 000 commits", () => {
  let out = "";
  for (let i = 0; i < 1000; i++) {
    const parents = i % 50 === 0 && i + 2 < 1000 ? [`${i + 1}`.padStart(40, "0"), `${i + 2}`.padStart(40, "0")] : i + 1 < 1000 ? [`${i + 1}`.padStart(40, "0")] : [];
    out += rec(`${i}`.padStart(40, "0"), parents, `Commit ${i}`);
  }
  const t0 = performance.now();
  const { rows } = lanes(parseLog(out));
  const took = performance.now() - t0;
  assert.equal(rows.length, 1000);
  assert.ok(took < 50, `took ${took.toFixed(1)} ms`);
});
