import assert from "node:assert/strict";
import { test } from "node:test";

import { paceOf, riskOf, when, forecastWords, overPace, sharesOf, costPerPercent, tokensWords } from "../mods/cockpit/pace.js";

const H = 3_600_000;
const DAY = 24 * H;
// Monday 30 November 2026 at noon, local time.
const NOW = new Date(2026, 10, 30, 12, 0).getTime();
const week = (percent, elapsedDays) => ({ percent, length: 7 * DAY, resets_at: NOW + (7 - elapsedDays) * DAY });

test("a window's pace: used, elapsed, where it heads and when it runs dry", () => {
  const easy = paceOf(week(20, 3.5), NOW);
  assert.equal(easy.elapsed, 0.5);
  assert.ok(Math.abs(easy.projected - 0.4) < 1e-9);
  assert.equal(easy.dryAt, null);
  const fast = paceOf(week(70, 3.5), NOW);
  assert.ok(fast.projected > 1);
  assert.equal(fast.dryAt, NOW - 3.5 * DAY + (3.5 * DAY) / 0.7, "the pace reaches 100 % before the reset");
  assert.equal(paceOf({ percent: 10 }, NOW), null, "no length, no pace");
  assert.equal(paceOf(week(1, 0.1), NOW).projected, null, "too early to say");
  assert.equal(paceOf({ ...week(100, 2), status: "rejected" }, NOW).dryAt, NOW);
});

test("risk: dry before the reset or past 90 % is red, past 70 % amber", () => {
  assert.equal(riskOf(paceOf(week(20, 3.5), NOW)), "success");
  assert.equal(riskOf(paceOf(week(40, 3.5), NOW)), "warning", "heading for 80 %");
  assert.equal(riskOf(paceOf(week(70, 3.5), NOW)), "destructive");
  assert.equal(riskOf(null), "success");
});

test("the forecast in words", () => {
  assert.equal(forecastWords(week(20, 3.5), NOW), "heading for 40% by Fri");
  assert.equal(forecastWords(week(70, 3.5), NOW), "dry Wed 00:00 at this pace");
  assert.equal(forecastWords(week(1, 0.1), NOW), "1% so far");
  assert.equal(forecastWords({ percent: 12 }, NOW), "12% so far");
  assert.equal(forecastWords({}, NOW), "no reading yet");
  assert.equal(when(NOW + 2 * H, NOW), "today 14:00");
  assert.equal(overPace(paceOf(week(70, 3.5), NOW)), 20);
});

test("a window's tokens split between projects over the days it covers", () => {
  const dates = ["2026-11-24", "2026-11-25", "2026-11-26", "2026-11-27", "2026-11-28", "2026-11-29", "2026-11-30"];
  const projects = [
    { name: "api", path: "/w/api", days: [0, 0, 0, 0, 0, 100, 300] },
    { name: "web", path: "/w/web", days: [500, 0, 0, 0, 0, 0, 100] },
    { name: "", path: "", days: [0, 0, 0, 0, 0, 0, 0] },
  ];
  const split = [{ name: "api", path: "/w/api", days: [0, 0, 0, 0, 0, 0, 300], agents: { claude: [0, 0, 0, 0, 0, 0, 100], codex: [0, 0, 0, 0, 0, 0, 200] } }, { name: "", path: "", days: [0, 0, 0, 0, 0, 0, 100], agents: { claude: [0, 0, 0, 0, 0, 0, 100] } }];
  assert.deepEqual(sharesOf(split, dates, { agent: "claude", length: 5 * H, resets_at: NOW + H }, NOW).map((s) => [s.name, s.share]), [["api", 0.5], ["no folder", 0.5]], "the window's own agent");
  const fiveHours = sharesOf(projects, dates, { length: 5 * H, resets_at: NOW + H }, NOW);
  assert.deepEqual(fiveHours.map((s) => [s.name, s.share]), [["api", 0.75], ["web", 0.25]], "today only");
  const days = sharesOf(projects, dates, week(30, 3), NOW);
  assert.deepEqual(days.map((s) => s.name), ["api", "web"]);
  assert.equal(days[0].tokens, 400, "from the window's start");
  const many = sharesOf(projects, dates, week(30, 7), NOW, 1);
  assert.deepEqual(many.map((s) => s.name), ["web", "other"]);
  assert.deepEqual(sharesOf([], dates, week(1, 1), NOW), []);
});

test("cost of a percent and token words", () => {
  assert.equal(costPerPercent({ percent: 40 }, 20), 0.5);
  assert.equal(costPerPercent({ percent: 0 }, 20), null);
  assert.deepEqual([950, 34_200, 1_240_000, 25_000_000].map(tokensWords), ["950 tokens", "34K tokens", "1.2M tokens", "25M tokens"]);
});
