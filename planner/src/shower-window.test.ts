/**
 * @purpose The learned shower window (owner 2026-12-04): hours learned from the real meter, the lead hour, unknown ⇒
 * released, and the lag hold's release on it.
 */
import assert from "node:assert/strict";
import { learnShowerWindow, showerWindowVerdict, parseShowerWindowCfg, localDayHour, isShower, SW, capOffHoursPreBoosts, parsePreBoostCap, parseShowerPreBoostCap } from "./shower-window";
import { decideLagHold, type LagHoldInput } from "./laghold";

const { cfg } = parseShowerWindowCfg({});
assert.equal(cfg.enabled, true); assert.equal(cfg.lookbackD, 14); assert.equal(cfg.threshold, 0.15); assert.equal(cfg.preH, 1);

// local time: 2026-12-04 12:00 ET = 17:00Z
const NOW = Date.parse("2026-12-04T17:00:00Z");
assert.deepEqual(localDayHour(NOW, cfg.tz), { day: "2026-12-04", hour: 12 });
const D = 86_400_000;
// a draw at local hour h, `ago` days before today (ET = UTC-5 in December)
const at = (ago: number, h: number, gallons: number | null = 15, minutes = 10) => {
  const startMs = Date.parse(`2026-12-04T${String(h + 5).padStart(2, "0")}:10:00Z`) - ago * D;
  return { startMs, endMs: startMs + minutes * 60_000, minutes, gallons, openEnd: false };
};

// showers at 08:xx on 6 of the last 14 days, one stray 15:xx shower, small draws everywhere (ignored)
const draws = [1, 2, 3, 5, 8, 9].map((a) => at(a, 8)).concat([at(4, 15), at(1, 20, 1.2, 2), at(2, 20, 2, 3)]);
const w = learnShowerWindow(draws, NOW, cfg);
assert.deepEqual(w.hours, [7, 8], "08:00 is a shower hour and 07:00 is its lead hour; the stray 15:00 shower is not enough");
assert.equal(w.showers, 7);
assert.ok(w.p[8] > 0.3 && w.p[15] < 0.15);

// today's draws and draws older than the lookback never count
const w2 = learnShowerWindow([at(0, 9), at(0, 9), at(15, 9), at(20, 9)], NOW, cfg);
assert.deepEqual(w2.hours, []);

// a draw without gallons counts from SW.MIN_MINUTES_NO_GAL minutes
assert.equal(isShower(at(1, 8, null, SW.MIN_MINUTES_NO_GAL), cfg), true);
assert.equal(isShower(at(1, 8, null, 3), cfg), false);
assert.equal(isShower(at(1, 8, 7.9), cfg), false);

// wrap-around: a 00:xx shower leads from 23:00
const w3 = learnShowerWindow([1, 2, 3, 4].map((a) => at(a, 0)), NOW, cfg);
assert.deepEqual(w3.hours, [0, 23]);

// verdicts
const in8 = Date.parse("2026-12-04T13:30:00Z"); // 08:30 ET
assert.equal(showerWindowVerdict(w, in8, cfg).state, "in_window");
assert.match(showerWindowVerdict(w, in8, cfg).reason, /08:00 is a learned shower hour/);
assert.equal(showerWindowVerdict(w, NOW, cfg).state, "outside");
assert.equal(showerWindowVerdict(null, NOW, cfg, "history read failed: HTTP 500").state, "unknown");
assert.equal(showerWindowVerdict(w, w.learnedAtMs + SW.MAX_AGE_MS + 1, cfg).state, "unknown", "a stale window is not trusted");
assert.equal(showerWindowVerdict(w, in8, parseShowerWindowCfg({ LAG_HOLD_SHOWER_WINDOW: "off" }).cfg).state, "off");

// config bounds
const bad = parseShowerWindowCfg({ LAG_HOLD_SHOWER_THRESHOLD: "0.9", LAG_HOLD_SHOWER_PRE_H: "2", LAG_HOLD_SHOWER_WINDOW: "maybe" });
assert.equal(bad.cfg.threshold, 0.15); assert.equal(bad.cfg.preH, 2); assert.equal(bad.cfg.enabled, true); assert.equal(bad.errors.length, 2);

// the lag hold: a call that would otherwise hold the lag pump
const nowS = NOW / 1000;
const base: LagHoldInput = {
  nowS, targetF: 120, trackC: 55, excursion: null,
  stageMap: { "1": "pump1", "2": "pump2" },
  polls: [{ ts: nowS - 300, tank_f: 118, stages_called: [true, false] }, { ts: nowS - 10, tank_f: 118, stages_called: [true, false] }],
  pumps: [{ id: "pump1", online: true, state: "heating" }, { id: "pump2", online: true, state: "idle" }],
  losing: [],
};
assert.equal(decideLagHold(base, ["pump1", "pump2"]).pumps.pump2.decision, "hold", "baseline: the lag pump is held");
for (const state of ["outside", "off"] as const) {
  assert.equal(decideLagHold({ ...base, showerWindow: { state, reason: "x" } }, ["pump1", "pump2"]).pumps.pump2.decision, "hold");
}
for (const state of ["in_window", "unknown"] as const) {
  const d = decideLagHold({ ...base, showerWindow: { state, reason: "08:00 is a learned shower hour" } }, ["pump1", "pump2"]);
  assert.equal(d.pumps.pump2.decision, "track", `${state} releases the hold`);
  assert.match(d.release ?? "", /released: 08:00 is a learned shower hour/);
}

// off-hours pre-boost cap (owner 2026-12-05)
{
  const boosts = [{ windowStart: 6, windowEnd: 13, boostF: 16, n: 50 }, { windowStart: 15, windowEnd: 24, boostF: 16, n: 40 }, { windowStart: 17, windowEnd: 20, boostF: 5, n: 9 }];
  const r = capOffHoursPreBoosts(boosts, 121, [6, 7, 8, 9, 10, 11, 12], 130);
  assert.equal(r.boosts[0].boostF, 16, "a window starting in a shower hour keeps its full boost");
  assert.equal(r.boosts[1].boostF, 9, "an off-hours window is capped at 130 °F (121 + 9)");
  assert.equal(r.boosts[2].boostF, 5, "a boost already under the cap is untouched");
  assert.equal(r.boosts[1].n, 40, "the other fields are kept");
  assert.equal(r.capped.length, 1); assert.match(r.capped[0], /15:00 window \+16 → \+9/);
  assert.deepEqual(capOffHoursPreBoosts(boosts, 121, null, 130).boosts, boosts, "no learned window ⇒ no cap");
  assert.deepEqual(capOffHoursPreBoosts(boosts, 121, [6], null).boosts, boosts, "cap off ⇒ no cap");
  assert.equal(capOffHoursPreBoosts(boosts, 121, [], 120).boosts[1].boostF, 0, "a cap below the floor never goes negative");
  assert.deepEqual(parsePreBoostCap({}), { capF: 130, errors: [] });
  assert.equal(parsePreBoostCap({ PREBOOST_OFFHOURS_CAP_F: "off" }).capF, null);
  assert.equal(parsePreBoostCap({ PREBOOST_OFFHOURS_CAP_F: "128" }).capF, 128);
  assert.equal(parsePreBoostCap({ PREBOOST_OFFHOURS_CAP_F: "99" }).errors.length, 1);
  // shower-hour cap (owner 2026-12-05): the morning boost is capped at 127 °F, off-hours still at 130 °F
  const m = capOffHoursPreBoosts(boosts, 121, [6, 7, 8, 9, 10, 11, 12], 130, 127);
  assert.equal(m.boosts[0].boostF, 6, "a shower-hour window is capped at 127 °F (121 + 6)");
  assert.equal(m.boosts[1].boostF, 9, "the off-hours window is still capped at 130 °F");
  assert.equal(m.capped.length, 2); assert.match(m.capped[0], /06:00 window \+16 → \+6 °F \(learned shower hour; cap 127/);
  assert.deepEqual(capOffHoursPreBoosts(boosts, 121, null, 130, 127).boosts, boosts, "no learned window ⇒ no cap at all");
  assert.deepEqual(parseShowerPreBoostCap({}), { capF: 127, errors: [] });
  assert.equal(parseShowerPreBoostCap({ PREBOOST_SHOWER_CAP_F: "off" }).capF, null);
  assert.equal(parseShowerPreBoostCap({ PREBOOST_SHOWER_CAP_F: "200" }).errors.length, 1);
}

console.log("shower-window: all assertions passed");
