/**
 * @purpose decideUsage — the I8 usage gate's flush verdict (owner 2026-12-04): skip the sanitize only when the real
 * hot-water meter shows the DHW coil was flushed in the stagnation window; anything doubtful is "unknown".
 */
import assert from "node:assert/strict";
import { decideUsage, parseUsageCfg, parseUsageHistory, USAGE_DEFAULTS, type UsageHistory } from "./hygiene-usage";

const NOW = Date.parse("2026-12-04T12:00:00Z");
const H = 3_600_000, M = 60_000;
const cfg = USAGE_DEFAULTS;
const draw = (endAgoH: number, minutes: number, gallons: number | null = null, openEnd = false) => ({
  startMs: NOW - endAgoH * H - minutes * M, endMs: NOW - endAgoH * H, minutes, gallons, openEnd,
});
const hist = (draws: UsageHistory["draws"], o: Partial<UsageHistory> = {}): UsageHistory =>
  ({ lastSampleAtMs: NOW - 2 * M, gaps: [], gapCount: 0, truncated: false, draws, ...o });

// flushed by gallons when every draw in the window has them
let v = decideUsage(hist([draw(3, 1, 2), draw(10, 1, 1.5)]), NOW, cfg);
assert.equal(v.state, "flushed"); assert.equal(v.basis, "gallons"); assert.equal(v.total, 3.5);
assert.match(v.reason, /3\.5 gal in 24 h \(2 draws, last 3 h ago\)/);
// one draw with gallons null ⇒ the minutes basis for the whole window
v = decideUsage(hist([draw(3, 1.5, 2), draw(10, 1, null)]), NOW, cfg);
assert.equal(v.basis, "minutes"); assert.equal(v.state, "flushed"); assert.equal(v.total, 2.5);
// several short draws sum past the minutes threshold; under it ⇒ not flushed
assert.equal(decideUsage(hist([draw(1, 0.75), draw(5, 0.75), draw(20, 0.75)]), NOW, cfg).state, "flushed");
v = decideUsage(hist([draw(1, 0.5), draw(5, 0.5)]), NOW, cfg);
assert.equal(v.state, "not_flushed"); assert.match(v.reason, /only 1 min/);
// gallons under the threshold ⇒ not flushed, even with long minutes
assert.equal(decideUsage(hist([draw(2, 6, 2.5)]), NOW, cfg).state, "not_flushed");
// draws older than the window do not count; a draw straddling the window edge counts only its part inside
assert.equal(decideUsage(hist([draw(25, 30)]), NOW, cfg).state, "not_flushed");
v = decideUsage(hist([{ startMs: NOW - 24 * H - 10 * M, endMs: NOW - 24 * H + 1.5 * M, minutes: 11.5, gallons: null, openEnd: false }]), NOW, cfg);
assert.equal(v.total, 1.5); assert.equal(v.state, "not_flushed");
// an open_end draw in progress counts its minutes so far
assert.equal(decideUsage(hist([{ startMs: NOW - 3 * M, endMs: NOW - 0.5 * M, minutes: 2.5, gallons: null, openEnd: true }]), NOW, cfg).state, "flushed");
// no draws at all ⇒ not flushed (minutes basis, 0)
v = decideUsage(hist([]), NOW, cfg); assert.equal(v.state, "not_flushed"); assert.equal(v.total, 0);
// UNKNOWN: stale, gap in the window, truncated, fetch error, nothing read, gate off
assert.equal(decideUsage(hist([draw(1, 10)], { lastSampleAtMs: NOW - 20 * M }), NOW, cfg).state, "unknown");
assert.equal(decideUsage(hist([draw(1, 10)], { lastSampleAtMs: null }), NOW, cfg).state, "unknown");
assert.equal(decideUsage(hist([draw(1, 10)], { gaps: [{ fromMs: NOW - 5 * H, toMs: NOW - 3 * H, minutes: 120 }] }), NOW, cfg).state, "unknown");
assert.equal(decideUsage(hist([draw(1, 10)], { gaps: [{ fromMs: NOW - 30 * H, toMs: NOW - 26 * H, minutes: 240 }] }), NOW, cfg).state, "flushed", "a gap before the window does not matter");
assert.equal(decideUsage(hist([draw(1, 10)], { gaps: [{ fromMs: NOW - 5 * H, toMs: NOW - 4.5 * H, minutes: 30 }] }), NOW, cfg).state, "flushed", "a short gap is fine");
assert.equal(decideUsage(hist([draw(1, 10)], { truncated: true }), NOW, cfg).state, "unknown");
assert.match(decideUsage(hist([draw(1, 10)]), NOW, cfg, "history read failed: HTTP 500").reason, /^meter unknown \(history read failed: HTTP 500\)/);
assert.equal(decideUsage(null, NOW, cfg).state, "unknown");
assert.equal(decideUsage(hist([draw(1, 10)]), NOW, { ...cfg, enabled: false }).state, "unknown");

// config
assert.deepEqual(parseUsageCfg({}).cfg, USAGE_DEFAULTS);
assert.equal(parseUsageCfg({ HYGIENE_USAGE_GATE: "off" }).cfg.enabled, false);
const bad = parseUsageCfg({ HYGIENE_STAGNATION_H: "2", HYGIENE_FLUSH_GALLONS: "x" });
assert.equal(bad.cfg.stagnationH, 24); assert.equal(bad.cfg.flushGallons, 3); assert.equal(bad.errors.length, 2);

// payload parse
const p = parseUsageHistory({
  truncated: false,
  coverage: { firstSampleAt: "2026-12-03T10:00:00Z", lastSampleAt: "2026-12-04T11:58:00Z", samples: 900, gaps: [{ from: "2026-12-04T01:00:00Z", to: "2026-12-04T02:30:00Z", minutes: 90 }], gapCount: 1 },
  draws: [{ start: "2026-12-04T08:00:00Z", end: "2026-12-04T08:05:00Z", minutes: 5 }, { start: "2026-12-04T11:57:00Z", end: "2026-12-04T11:58:00Z", minutes: 1, open_end: true, gallons: 1.8 }],
});
assert.equal(p.draws.length, 2); assert.equal(p.draws[0].gallons, null); assert.equal(p.draws[1].openEnd, true); assert.equal(p.gaps[0].minutes, 90);
assert.throws(() => parseUsageHistory({ draws: "no" }));
assert.throws(() => parseUsageHistory({ coverage: {}, draws: [{ start: "bad", end: "x", minutes: 1 }] }));

console.log("hygiene-usage.test.ts: all assertions passed");
