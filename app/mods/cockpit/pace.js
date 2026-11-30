// Usage's forecast: where each limit window is heading at the pace it is used, when it would run dry, how tight that
// is, and how its use splits between projects. Pure, for usage.js and its tests.

const DAY = 86_400_000;
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/**
 * A window's pace: `used` and `elapsed` (0 to 1), `projected` (the share used by its reset at this pace) and `dryAt`
 * (when it would be full, null when not before its reset); null without a percent, a length and a reset.
 */
export function paceOf(q, now = Date.now()) {
  if (q?.percent === null || q?.percent === undefined || !q.length || !q.resets_at) return null;
  const start = q.resets_at - q.length;
  const elapsed = Math.max(0, Math.min(1, (now - start) / q.length));
  const used = Math.max(0, q.percent / 100);
  if (q.status === "rejected" || used >= 1) return { used: Math.max(used, 1), elapsed, projected: Math.max(used, 1), dryAt: now };
  // Too early in the window for its pace to say much.
  if (elapsed < 0.05 || used === 0) return { used, elapsed, projected: null, dryAt: null };
  const projected = used / elapsed;
  const dry = start + (now - start) / used;
  return { used, elapsed, projected, dryAt: dry < q.resets_at ? dry : null };
}

/** How tight a window is: destructive when it runs dry before its reset or past 90 %, warning past 70 %, else success. */
export function riskOf(p) {
  if (!p) return "success";
  if (p.dryAt || p.used >= 0.9 || (p.projected ?? 0) >= 0.9) return "destructive";
  if (p.used >= 0.7 || (p.projected ?? 0) >= 0.7) return "warning";
  return "success";
}

/** "Sun", "today 18:30", "Tue 14:30": a moment as near as it is. */
export function when(at, now = Date.now(), { hour = true } = {}) {
  const d = new Date(at);
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  const today = new Date(now).toDateString() === d.toDateString();
  if (today) return `today ${hm}`;
  if (at - now < 7 * DAY) return hour ? `${WEEKDAYS[d.getDay()]} ${hm}` : WEEKDAYS[d.getDay()];
  return d.toISOString().slice(0, 10);
}

/** The forecast in words: "dry Tue 14:30 at this pace", "heading for 78% by Sun", "62% so far". */
export function forecastWords(q, now = Date.now()) {
  const p = paceOf(q, now);
  if (!p) return q?.percent !== null && q?.percent !== undefined ? `${Math.round(q.percent)}% so far` : "no reading yet";
  if (p.used >= 1) return `full until ${when(q.resets_at, now)}`;
  if (p.dryAt) return `dry ${when(p.dryAt, now)} at this pace`;
  if (p.projected === null) return `${Math.round(p.used * 100)}% so far`;
  return `heading for ${Math.round(Math.min(p.projected, 1) * 100)}% by ${when(q.resets_at, now, { hour: q.length <= DAY })}`;
}

/** How far ahead of an even pace a window is, in points: positive when it is used faster than time passes. */
export function overPace(p) {
  return p ? Math.round((p.used - p.elapsed) * 100) : 0;
}

/**
 * How a window's tokens split between projects, from the count's projects ([{path, name, days, agents}]) and dates: the
 * window's agent's tokens over the days it covers (today alone for one shorter than a day), the largest `keep` named and
 * the rest as "other".
 */
export function sharesOf(projects, dates, q, now = Date.now(), keep = 5) {
  const from = q?.resets_at && q?.length ? q.resets_at - q.length : now - 7 * DAY;
  const firstDay = new Date(from).toISOString().slice(0, 10);
  const today = new Date(now).toISOString().slice(0, 10);
  const span = (q?.length ?? 7 * DAY) <= DAY ? [today] : dates.filter((d) => d >= firstDay);
  const idx = span.map((d) => dates.indexOf(d)).filter((i) => i >= 0);
  const per = (p) => (q?.agent && p.agents ? (p.agents[q.agent] ?? []) : (p.days ?? []));
  const rows = (projects ?? []).map((p) => ({ name: p.name || "no folder", path: p.path, tokens: idx.reduce((s, i) => s + (per(p)[i] ?? 0), 0) })).filter((r) => r.tokens > 0);
  const total = rows.reduce((s, r) => s + r.tokens, 0);
  if (!total) return [];
  rows.sort((a, b) => b.tokens - a.tokens);
  const top = rows.slice(0, keep).map((r) => ({ ...r, share: r.tokens / total }));
  const rest = rows.slice(keep).reduce((s, r) => s + r.tokens, 0);
  return rest ? [...top, { name: "other", path: null, tokens: rest, share: rest / total }] : top;
}

/** What one percent of a window costs at API prices, from the tokens' estimate over the same days; null when unknown. */
export function costPerPercent(q, cost) {
  if (!cost || !q?.percent || q.percent < 1) return null;
  return cost / q.percent;
}

/** "1.2M tokens", "34K tokens", "950 tokens". */
export function tokensWords(n) {
  const v = n ?? 0;
  const short = v < 1000 ? String(v) : v < 1_000_000 ? `${Math.round(v / 1000)}K` : v < 10_000_000 ? `${(v / 1e6).toFixed(1)}M` : `${Math.round(v / 1e6)}M`;
  return `${short} tokens`;
}
