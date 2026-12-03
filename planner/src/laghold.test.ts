/**
 * @purpose Assertions for the pure LAG HOLD decision (laghold.ts, owner design 2026-12-03), on the shape of that day's
 * live test: curve in force 120/118 (119.9 °F at 30 °F outdoor), tracking 52 °C, hold 50 °C, 5-min HBX polls. Pins:
 * the stage that leads holds the OTHER stage's pump, both ways and under a swapped STAGE_PUMP_MAP; with both stages
 * called the lead is the one called alone before, and an unknown lead tracks; the hold needs a healthy, engaged lead;
 * every release (one_pump_losing, lead fault / offline / switched off / stage episode, 12 °F under the curve for two
 * polls, stale or missing data, boost / excursion); a 1-min sensor dip 125 → 112 °F that then holds does NOT release
 * on its own, at the first poll or on the three after it, until a rule that reads time does (one_pump_losing, or
 * stuck_under 20 min on); the hold setpoint math and its clamps; the LAG_HOLD config; the I1 rule with a hold in force
 * (i1Uncovered); stuck_under (more than 3 °F under the curve for 20 min of one call: trips at 20 and not at 15, starts
 * again when the tank recovers or a new call begins, is never delayed by a missing reading, and keeps its place after
 * the deep deficit and before the hot-water draw); and the lead kept through a 90-min two-stage call on the 180 min of
 * polls index.ts hands in, where 45 min lost it.
 * Run with: npx tsx planner/src/laghold.test.ts
 */
import assert from "node:assert/strict";
import { LH, decideLagHold, holdSetpointC, trackAll, parseLagHoldConfig, i1Uncovered, type LagHoldInput, type LagHoldPoll, type LagHoldPump } from "./laghold";
import { computeTracking } from "./phaseb";
import { PH } from "./pumphealth";

const T0 = Date.parse("2026-12-03T20:00:00-05:00") / 1000;
const min = (m: number) => T0 + m * 60;
const MAP = { "1": "pump1", "2": "pump2" };
const IDS = ["pump1", "pump2"];
const TARGET = 119.9; // the 120/118 curve in force at 30 °F outdoor
const TRACK_C = computeTracking(TARGET, ["p"])[0].value_c;
assert.equal(TRACK_C, 52, "fixture: Phase B tracks 119.9 + 5 °F at 52 °C");

/** HBX polls every 5 min from minute `from` to `to` (stored 7 s after the minute) */
function polls(from: number, to: number, called: (m: number) => boolean[] | null, tank: (m: number) => number | null = () => 119): LagHoldPoll[] {
  const out: LagHoldPoll[] = [];
  for (let m = from; m <= to; m += 5) out.push({ ts: min(m) + 7, tank_f: tank(m), stages_called: called(m) });
  return out;
}
const pump = (id: string, state: string, extra: Partial<LagHoldPump> = {}): LagHoldPump =>
  ({ id, name: id === "pump1" ? "Heat Pump 1" : "Heat Pump 2", online: true, state, ...extra });
/** stage 2 called alone since minute 10, HP2 heating, HP1 idle; judged by the planner tick 20 s after the minute-30 poll */
const base = (over: Partial<LagHoldInput> = {}): LagHoldInput => ({
  nowS: min(30) + 20, stageMap: MAP,
  polls: polls(0, 30, (m) => [false, m >= 10]),
  pumps: [pump("pump1", "idle"), pump("pump2", "heating")],
  pumpsBlind: null, losing: [], targetF: TARGET, trackC: TRACK_C, excursion: null, ...over,
});
const decisions = (i: LagHoldInput, ids = IDS) => { const d = decideLagHold(i, ids); return Object.fromEntries(Object.entries(d.pumps).map(([id, x]) => [id, x.decision])); };
const tracksAll = (i: LagHoldInput, why: RegExp) => {
  const d = decideLagHold(i, IDS);
  assert.deepEqual(decisions(i), { pump1: "track", pump2: "track" }, `expected track for both: ${d.release}`);
  assert.match(d.release ?? "", why);
  for (const x of Object.values(d.pumps)) { assert.equal(x.would_send_c, i.trackC, "a tracking pump is sent the tracking value"); assert.equal(x.reason, d.release); }
  return d;
};

// ── 1. the lead holds the OTHER stage's pump: stage 2 leads → pump1 held, and the other way round ───────────────────────
{
  const d = decideLagHold(base(), IDS);
  assert.deepEqual(d.lead, { stage: "2", pump: "pump2" });
  assert.deepEqual(d.pumps.pump1.decision, "hold");
  assert.equal(d.pumps.pump1.would_send_c, 50);
  assert.deepEqual(d.pumps.pump2, { decision: "track", reason: "lead: stage 2 leads the call and Heat Pump 2 is heating", would_send_c: 52 });
  assert.equal(d.release, null); assert.equal(d.hold_c, 50); assert.equal(d.track_c, 52); assert.equal(d.target_f, 119.9);
  assert.match(d.pumps.pump1.reason, /^stage 1 is not the lead \(stage 2: Heat Pump 2, heating\): held at 50 °C, so it starts on its own only when its return falls below about 113 °F, 6\.9 °F under the curve in force \(119\.9 °F\)\.$/);

  const other = decideLagHold(base({ polls: polls(0, 30, (m) => [m >= 10, false]), pumps: [pump("pump1", "heating"), pump("pump2", "idle")] }), IDS);
  assert.deepEqual(other.lead, { stage: "1", pump: "pump1" });
  assert.equal(other.pumps.pump2.decision, "hold"); assert.equal(other.pumps.pump2.would_send_c, 50);
  assert.equal(other.pumps.pump1.decision, "track"); assert.equal(other.pumps.pump1.would_send_c, 52);

  // the map is the wiring: swapped, stage 2 starts pump1, so pump1 leads and pump2 is held
  const swapped = decideLagHold(base({ stageMap: { "1": "pump2", "2": "pump1" }, pumps: [pump("pump1", "heating"), pump("pump2", "idle")] }), IDS);
  assert.deepEqual(swapped.lead, { stage: "2", pump: "pump1" });
  assert.deepEqual([swapped.pumps.pump1.decision, swapped.pumps.pump2.decision], ["track", "hold"]);
  // a lead in defrost is engaged
  assert.deepEqual(decisions(base({ pumps: [pump("pump1", "idle"), pump("pump2", "defrost")] })), { pump1: "hold", pump2: "track" });
  // the held pump's own state does not matter to the decision (called and waiting, or already running)
  assert.deepEqual(decisions(base({ pumps: [pump("pump1", "heating"), pump("pump2", "heating")] })), { pump1: "hold", pump2: "track" });
}

// ── 2. which stage leads: called alone now, or called alone before the second was added; never a guess ───────────────
{
  // stage 2 alone 10–15, both from minute 20 (the HBX added the lag stage): stage 2 still leads, pump1 is held while CALLED
  const both = base({ polls: polls(0, 30, (m) => [m >= 20, m >= 10]) });
  assert.deepEqual(decideLagHold(both, IDS).lead, { stage: "2", pump: "pump2" });
  assert.deepEqual(decisions(both), { pump1: "hold", pump2: "track" });
  // both called from the first poll of the call (lagT shorter than a poll): the lead is not known
  tracksAll(base({ polls: polls(0, 30, (m) => [m >= 10, m >= 10]), pumps: [pump("pump1", "heating"), pump("pump2", "heating")] }),
    /^stages 1 and 2 are called and which one leads is not known \(unknown ⇒ track\)$/);
  // the polls that showed stage 2 alone are missing (a 15-min hole): not known either
  const hole = both.polls.filter((p) => p.ts < min(12) || p.ts > min(22));
  tracksAll(base({ polls: hole }), /which one leads is not known/);
  // rotation mid-call: stage 2 led, the HBX then dropped it and kept stage 1 → stage 1 is the one called now, so it leads
  const handed = base({ polls: polls(0, 30, (m) => [m >= 20, m >= 10 && m < 30]), pumps: [pump("pump1", "heating"), pump("pump2", "idle")] });
  assert.deepEqual(decideLagHold(handed, IDS).lead, { stage: "1", pump: "pump1" });
  assert.deepEqual(decisions(handed), { pump1: "track", pump2: "hold" });

  tracksAll(base({ polls: polls(0, 30, () => [false, false]) }), /^no stage is called$/);
  tracksAll(base({ stageMap: { "1": "pump1" } }), /^no second stage is mapped/);
  // Phase B drives only the lead: there is nobody to hold, and the decision says so
  const lone = decideLagHold(base(), ["pump2"]);
  assert.deepEqual(Object.keys(lone.pumps), ["pump2"]); assert.equal(lone.pumps.pump2.decision, "track");
  assert.equal(lone.release, "the pump on the lag stage is not one Phase B drives");
  // a pump Phase B drives that no stage maps to simply tracks
  assert.deepEqual(decideLagHold(base(), ["pump1", "pump2", "pump3"]).pumps.pump3, { decision: "track", reason: "not mapped to an HBX stage", would_send_c: 52 });
}

// ── 3. only while the lead pump is healthy and engaged ──────────────────────────────────────────────────────────────────
{
  const lead = (p: LagHoldPump) => base({ pumps: [pump("pump1", "idle"), p] });
  tracksAll(lead(pump("pump2", "fault")), /^released: the lead pump Heat Pump 2 reports a fault$/);
  tracksAll(lead(pump("pump2", "offline", { online: false })), /^released: the lead pump Heat Pump 2 is offline$/);
  tracksAll(lead(pump("pump2", "offline", { online: false, deliberate_stop: { since: min(5) } })),
    /^released: the lead pump Heat Pump 2 was switched off outside A2W \(a deliberate stop, #212\)$/);
  tracksAll(lead(pump("pump2", "heating", { stageEpisode: true })), /^released: the lead pump Heat Pump 2 has a stage episode open/);
  // called but not running yet (the first minutes of a call), or resting: not engaged, so nothing is held
  tracksAll(lead(pump("pump2", "idle")), /^the lead pump Heat Pump 2 reports idle: called but not engaged$/);
  tracksAll(lead(pump("pump2", "off")), /reports off: called but not engaged/);
  // a pump that answers Modbus is not switched off, whatever a stray deliberate_stop says (stagewatch stopOf)
  assert.deepEqual(decisions(lead(pump("pump2", "heating", { deliberate_stop: { since: min(5) } }))), { pump1: "hold", pump2: "track" });
  // the HELD pump's faults are the fault alarms' business, not a reason to release
  assert.deepEqual(decisions(base({ pumps: [pump("pump1", "fault"), pump("pump2", "heating")] })), { pump1: "hold", pump2: "track" });
}

// ── 4. one_pump_losing: tripped or open for the LEAD pump releases; for the other pump it does not ──────────────────────
{
  tracksAll(base({ losing: ["pump2"] }), /^released: one_pump_losing is open for the lead pump Heat Pump 2$/);
  assert.deepEqual(decisions(base({ losing: ["pump1"] })), { pump1: "hold", pump2: "track" });
}

// ── 5. deep deficit: 12 °F under the curve in force on TWO polls in a row ───────────────────────────────────────────────
{
  const tank = (f: (m: number) => number | null) => base({ polls: polls(0, 30, (m) => [false, m >= 10], f) });
  const two = tracksAll(tank((m) => (m >= 25 ? 107 : 119)), /^released: the tank has been at least 12 °F under the curve in force for 2 polls \(107 °F against 119\.9 °F\)$/);
  assert.deepEqual(two.lead, { stage: "2", pump: "pump2" }, "the lead is still named on a release");
  // one poll only: held, and the reason says why it is not released
  const one = decideLagHold(tank((m) => (m >= 30 ? 107 : 119)), IDS);
  assert.equal(one.pumps.pump1.decision, "hold");
  assert.match(one.pumps.pump1.reason, /The tank is 12\.9 °F under the curve on this poll only: one poll is a dip, not a trend\. The tank has been more than 3 °F under the curve for 0 of the 20 min that release the hold\.$/);
  // 11.4 °F under is never the deep deficit: 15 min into the call the hold stands, and what ends it at 20 is the time
  // cap (stuck_under, section 12), under its own name
  assert.deepEqual(decisions(base({ nowS: min(25) + 20, polls: polls(0, 25, (m) => [false, m >= 10], () => 108.5) })), { pump1: "hold", pump2: "track" });
  tracksAll(tank(() => 108.5), /^released: stuck_under — /);
  // deep now, and the poll before is missing or has no tank: unknown ⇒ track
  const gone = tank((m) => (m >= 25 ? 107 : 119));
  tracksAll({ ...gone, polls: gone.polls.filter((p) => p.ts < min(22) || p.ts > min(27)) }, /^released: the tank is 12\.9 °F under the curve in force and the poll before it is missing \(unknown ⇒ track\)$/);
  tracksAll(tank((m) => (m === 25 ? null : m >= 30 ? 107 : 119)), /the poll before it is missing/);
  assert.equal(LH.DEEP_DEFICIT_F, 12); assert.equal(LH.DEEP_POLLS, 2);
}

// ── 6. the 2026-12-03 dip: 125 → 112 °F inside a minute as a cold zone's water returns, then flat ───────────────────────
{
  // every planner tick from the poll before the dip to 30 min after it, as index.ts would run them
  const dipAt = 25;
  const series = polls(0, 60, (m) => [false, m >= 0], (m) => (m >= dipAt ? 112 : 125));
  const at = (m: number, over: Partial<LagHoldInput> = {}) => base({ nowS: min(m) + 20, polls: series.filter((p) => p.ts <= min(m) + 20), ...over });
  // against the curve in force that night (119.9 °F) 112 °F is 7.9 °F under: the hold stands at the first poll and the
  // three after it
  for (let m = 20; m <= 40; m += 5) assert.deepEqual(decisions(at(m)), { pump1: "hold", pump2: "track" }, `minute ${m}: a 13 °F step that holds is not a trend`);
  // … until a rule that reads time says so: the trend rule (one_pump_losing: ≥ 8 °F under and still falling over
  // 20 min, two polls), or stuck_under once the tank has sat there for 20 min — the step is at minute 25
  tracksAll(at(40, { losing: ["pump2"] }), /one_pump_losing is open for the lead pump/);
  for (let m = 45; m <= 60; m += 5) {
    tracksAll(at(m), new RegExp(`^released: stuck_under — the tank has been more than 3 °F under the curve in force for ${m - dipAt} min of this call \\(112 °F against 119\\.9 °F\\)$`));
  }
  // the same step against a 125 °F target is 13 °F under: still not released by the ONE poll that first shows it …
  const hot = { targetF: 125, trackC: computeTracking(125, ["p"])[0].value_c };
  const first = decideLagHold(at(dipAt, hot), IDS);
  assert.equal(first.pumps.pump1.decision, "hold", first.release ?? "");
  assert.equal(first.pumps.pump1.would_send_c, 53); assert.equal(first.track_c, 55);
  assert.match(first.pumps.pump1.reason, /on this poll only/);
  // … only by the second, five minutes on, when it is a deficit that has lasted
  tracksAll(at(dipAt + 5, hot), /at least 12 °F under the curve in force for 2 polls \(112 °F against 125 °F\)/);
}

// ── 7. stale or unknown ⇒ track ─────────────────────────────────────────────────────────────────────────────────────────
{
  tracksAll(base({ nowS: min(30) + 20 + 8 * 60 }), /^the newest HBX reading is 8 min old: stale \(unknown ⇒ track\)$/);
  assert.deepEqual(decisions(base({ nowS: min(30) + 7 + LH.MAX_SLX_GAP_S })), { pump1: "hold", pump2: "track" }, "exactly at the bound is still fresh");
  tracksAll(base({ polls: [] }), /^no HBX reading with the stage relays \(unknown ⇒ track\)$/);
  tracksAll(base({ polls: polls(0, 30, () => null) }), /no HBX reading with the stage relays/);
  tracksAll(base({ polls: polls(0, 30, (m) => [m >= 10]) }), /no HBX reading with the stage relays/); // no relay state for stage 2
  // the newest poll lost its relays: the one before stands in while it is fresh, and is stale once it is not
  const lost = polls(0, 30, (m) => (m === 30 ? null : [false, m >= 10]));
  assert.deepEqual(decisions(base({ polls: lost })), { pump1: "hold", pump2: "track" });
  tracksAll(base({ polls: lost, nowS: min(30) + 20 + 5 * 60 }), /stale/);
  tracksAll(base({ polls: polls(0, 30, (m) => [false, m >= 10], (m) => (m === 30 ? null : 119)) }), /^the newest HBX reading has no tank temperature \(unknown ⇒ track\)$/);
  tracksAll(base({ targetF: null }), /^the curve in force's target is not known \(unknown ⇒ track\)$/);
  tracksAll(base({ targetF: Number.NaN }), /curve in force's target is not known/);
  tracksAll(base({ pumps: null, pumpsBlind: "Pi disconnected from the hub — cannot verify I1 (last state 134 s ago)" }),
    /^the pump states cannot be verified: Pi disconnected from the hub — cannot verify I1 \(last state 134 s ago\) \(unknown ⇒ track\)$/);
  tracksAll(base({ pumps: null }), /cannot be verified: no live hub state/);
  tracksAll(base({ pumps: [pump("pump1", "idle")] }), /^the lead pump pump2 is not in the hub's state \(unknown ⇒ track\)$/);
  // Phase B's own answer when the signals cannot be read at all
  const blind = trackAll(IDS, 52, "the lag-hold signals could not be read: db down (unknown ⇒ track)", 119.9);
  assert.deepEqual(blind.pumps.pump1, { decision: "track", reason: blind.release, would_send_c: 52 });
  assert.equal(blind.lead, null); assert.equal(blind.hold_c, null); assert.equal(blind.target_f, 119.9);
}

// ── 8. boost, probe, pre-boost, sanitize: whatever Phase B is leading upward releases the hold ─────────────────────────
{
  for (const why of ["an owner boost to 130 °F is active", "a dashboard boost to 128 °F is arming", "an identification probe to 126 °F is being led",
    "the plan block in force is an excursion (pre-boost to 129°F for 08:00 window)", "the plan block in force is an excursion (daily sanitize to 140°F)"]) {
    const d = decideLagHold(base({ excursion: why }), IDS);
    assert.equal(d.release, `released: ${why}`);
    assert.deepEqual(decisions(base({ excursion: why })), { pump1: "track", pump2: "track" });
    assert.equal(d.lead, null, "decided before anything else is read");
  }
}

// ── 9. the hold setpoint: ceil(°C of target − depth + 9 °F), never under 45 °C, never above tracking ─────────────────────
{
  assert.equal(LH.DEPTH_F, 8); assert.equal(LH.RESTART_DIFF_F, 9); assert.equal(LH.MIN_C, 45);
  // the two constants laghold.ts restates rather than imports (it stays import-free): they must not drift apart
  assert.equal(computeTracking(60, ["p"])[0].value_c, LH.MIN_C, "the floor Phase B itself clamps to");
  assert.equal(LH.MAX_SLX_GAP_S, PH.MAX_SLX_GAP_S, "the HBX freshness bound one_pump_losing uses");
  assert.equal(LH.POLL_SLACK_S, PH.ONE_PUMP_POLL_SLACK_S, "the poll jitter one_pump_losing allows on its 20 min");
  assert.equal(holdSetpointC(119.9, 52), 50, "120.9 °F = 49.4 °C → 50: the pump starts at 113 °F, a 6.9 °F dip (never deeper than 8)");
  assert.equal(holdSetpointC(121, 52), 50, "122 °F is exactly 50 °C: not rounded up to 51");
  assert.equal(holdSetpointC(119.2, 52), 49, "120.2 °F is exactly 49 °C, whatever the float says");
  assert.equal(holdSetpointC(125, 55), 53);
  for (const t of [118, 119.9, 121.4, 125, 131.7, 138]) {
    const track = computeTracking(t, ["p"])[0].value_c, hold = holdSetpointC(t, track);
    const dip = t - ((hold * 9) / 5 + 32 - LH.RESTART_DIFF_F);
    assert.ok(hold < track, `${t} °F: hold ${hold} °C is below tracking ${track} °C`);
    assert.ok(dip <= LH.DEPTH_F + 1e-9 && dip > LH.DEPTH_F - 1.8 - 1e-9, `${t} °F: the held pump starts ${dip.toFixed(1)} °F under the curve (≤ 8, within one whole °C of it)`);
  }
  // the depth knob: shallower raises the hold (a 4 °F depth leaves nothing to hold here), deeper lowers it
  assert.equal(holdSetpointC(119.9, 52, 4), 52); assert.equal(holdSetpointC(119.9, 52, 11), 48);
  // clamps: the 45 °C floor, and the tracking setpoint
  assert.equal(holdSetpointC(105, 47), 45, "raw 42 °C → the 45 °C floor");
  assert.equal(holdSetpointC(140, 55), 55, "raw 61 °C → never above tracking");
  // a hold that is not below tracking is not a hold
  const none = tracksAll(base({ targetF: 105, trackC: computeTracking(105, ["p"])[0].value_c }), /^nothing to hold: the hold setpoint would be 45 °C, not below the tracking 45 °C$/);
  assert.equal(none.hold_c, 45);
  tracksAll(base({ depthF: 4 }), /^nothing to hold: the hold setpoint would be 52 °C, not below the tracking 52 °C$/);
  assert.equal(decideLagHold(base({ depthF: 11 }), IDS).pumps.pump1.would_send_c, 48);
}

// ── 10. LAG_HOLD config: shadow by default, live only when asked, a bad value never live ────────────────────────────────
{
  assert.deepEqual(parseLagHoldConfig({}), { mode: "shadow", depthF: 8, stuckUnderF: 3, stuckUnderMin: 20, errors: [] });
  assert.deepEqual(parseLagHoldConfig({ LAG_HOLD: "shadow", LAG_HOLD_DEPTH_F: "" }), { mode: "shadow", depthF: 8, stuckUnderF: 3, stuckUnderMin: 20, errors: [] });
  assert.deepEqual(parseLagHoldConfig({ LAG_HOLD: " Live ", LAG_HOLD_DEPTH_F: "6" }), { mode: "live", depthF: 6, stuckUnderF: 3, stuckUnderMin: 20, errors: [] });
  assert.equal(parseLagHoldConfig({ LAG_HOLD: "off" }).mode, "off"); assert.equal(parseLagHoldConfig({ LAG_HOLD: "0" }).mode, "off");
  const bad = parseLagHoldConfig({ LAG_HOLD: "yes", LAG_HOLD_DEPTH_F: "20" });
  assert.equal(bad.mode, "shadow", "an unknown mode is shadow, never live");
  assert.equal(bad.depthF, 8, "a depth past the 12 °F deep-deficit release is refused");
  assert.equal(bad.errors.length, 2);
  assert.match(bad.errors[1], /^LAG_HOLD_DEPTH_F="20" ignored \(must be 4–11\) — 8$/);
  assert.equal(parseLagHoldConfig({ LAG_HOLD_DEPTH_F: "abc" }).errors.length, 1);
  assert.ok(LH.DEPTH_MAX_F < LH.DEEP_DEFICIT_F, "the pump's own start always comes before the deep-deficit release");
  // the stuck-under release: LAG_HOLD_STUCK_UNDER_F (1–11 °F) and LAG_HOLD_STUCK_UNDER_MIN (10–60 min), same pattern
  assert.equal(LH.STUCK_UNDER_F, 3); assert.equal(LH.STUCK_UNDER_MIN, 20);
  assert.deepEqual(parseLagHoldConfig({ LAG_HOLD_STUCK_UNDER_F: "4.5", LAG_HOLD_STUCK_UNDER_MIN: " 30 " }), { mode: "shadow", depthF: 8, stuckUnderF: 4.5, stuckUnderMin: 30, errors: [] });
  assert.equal(parseLagHoldConfig({ LAG_HOLD_STUCK_UNDER_F: "", LAG_HOLD_STUCK_UNDER_MIN: " " }).errors.length, 0, "blank is unset");
  const badStuck = parseLagHoldConfig({ LAG_HOLD: "live", LAG_HOLD_STUCK_UNDER_F: "0", LAG_HOLD_STUCK_UNDER_MIN: "5" });
  assert.deepEqual([badStuck.mode, badStuck.stuckUnderF, badStuck.stuckUnderMin], ["live", 3, 20], "a bad value is the default, never no rule");
  assert.deepEqual(badStuck.errors, ['LAG_HOLD_STUCK_UNDER_F="0" ignored (must be 1–11) — 3', 'LAG_HOLD_STUCK_UNDER_MIN="5" ignored (must be 10–60) — 20']);
  assert.equal(parseLagHoldConfig({ LAG_HOLD_STUCK_UNDER_F: "12" }).stuckUnderF, 3, "from 12 °F the deep-deficit rule has already released");
  assert.equal(parseLagHoldConfig({ LAG_HOLD_STUCK_UNDER_MIN: "abc" }).errors.length, 1);
  assert.equal(parseLagHoldConfig({ LAG_HOLD_STUCK_UNDER_MIN: "600" }).stuckUnderMin, 20);
  assert.ok(LH.STUCK_UNDER_F_HI < LH.DEEP_DEFICIT_F);
  assert.ok(LH.STUCK_UNDER_MIN_HI < LH.POLL_WINDOW_MIN, "the polls a decision is handed cover the longest run it may have to see");
}

// ── 11. I1 with a hold in force: the lead / tracking pump covers; with none, every online pump as before ────────────────
{
  const P = (id: string, c: number | null, online = true) => ({ id, online, setpoint_c: c });
  const need = TARGET + 5; // 124.9 °F: 52 °C (125.6 °F) covers, 50 °C (122 °F) and 51 °C (123.8 °F) do not
  const ids = (xs: { id: string }[]) => xs.map((x) => x.id);
  const held = new Set(["pump1"]);
  assert.deepEqual(ids(i1Uncovered([P("pump1", 50), P("pump2", 52)], need)), ["pump1"], "no hold: the low pump offends, as today");
  assert.deepEqual(ids(i1Uncovered([P("pump1", 50), P("pump2", 52)], need, new Set())), ["pump1"], "an empty hold set is no hold");
  assert.deepEqual(ids(i1Uncovered([P("pump1", 50), P("pump2", 52)], need, null)), ["pump1"]);
  assert.deepEqual(i1Uncovered([P("pump1", 50), P("pump2", 52)], need, held), [], "held, and the lead covers: nobody offends");
  assert.deepEqual(ids(i1Uncovered([P("pump1", 50), P("pump2", 51)], need, held)), ["pump1", "pump2"], "the lead does not cover: nobody is excused");
  assert.deepEqual(ids(i1Uncovered([P("pump1", 50), P("pump2", 52, false)], need, held)), ["pump1"], "the lead is offline: the held pump is the plant");
  assert.deepEqual(ids(i1Uncovered([P("pump1", 50), P("pump2", null)], need, held)), ["pump1"], "the lead's setpoint is unknown: not proof of cover");
  assert.deepEqual(ids(i1Uncovered([P("pump1", 50)], need, held)), ["pump1"], "no other pump at all");
  assert.deepEqual(i1Uncovered([P("pump1", 52), P("pump2", 52)], need, held), [], "everyone covers anyway");
  assert.deepEqual(ids(i1Uncovered([P("pump1", 52), P("pump2", 50)], need, held)), ["pump2"], "the pump that is NOT held is judged as always");
  assert.deepEqual(i1Uncovered([P("pump1", 50, false), P("pump2", 52)], need), [], "an offline pump is not judged (unchanged)");
}

// ── 12. stuck_under: more than 3 °F under the curve in force for 20 min of one call releases the hold ──────────────────
{
  const HOLD = { pump1: "hold", pump2: "track" };
  /** stage 2 alone from minute 10 unless `called` says otherwise, HP2 heating; judged 20 s after the minute-m poll */
  const at = (m: number, tank: (x: number) => number | null, over: Partial<LagHoldInput> = {}, called: (x: number) => boolean[] | null = (x) => [false, x >= 10]) =>
    base({ nowS: min(m) + 20, polls: polls(0, m, called, tank), ...over });
  const STUCK = /^released: stuck_under — the tank has been more than 3 °F under the curve in force for \d+ min of this call \(\S+ °F against 119\.9 °F\)$/;
  const low = () => 115; // 4.9 °F under, before the call too
  const note = (i: LagHoldInput) => decideLagHold(i, IDS).pumps.pump1.reason;

  // it trips at 20 min and not at 15; the minutes under before the call (0 and 5) do not count
  for (const m of [10, 15, 20, 25]) assert.deepEqual(decisions(at(m, low)), HOLD, `minute ${m}: ${m - 10} min of the call under`);
  assert.match(note(at(10, low)), / The tank has been more than 3 °F under the curve for 0 of the 20 min that release the hold\.$/);
  assert.match(note(at(25, low)), / The tank has been more than 3 °F under the curve for 15 of the 20 min that release the hold\.$/, "the hold says how far the clock has run");
  const d = tracksAll(at(30, low), STUCK);
  assert.equal(d.release, "released: stuck_under — the tank has been more than 3 °F under the curve in force for 20 min of this call (115 °F against 119.9 °F)");
  assert.deepEqual(d.lead, { stage: "2", pump: "pump2" }, "the lead is still named on the release");
  assert.equal(d.hold_c, null);
  // … and it stays released for as long as the tank stays there
  assert.match(tracksAll(at(45, low), STUCK).release ?? "", /for 35 min of this call/);

  // the shape the replay found (11/25 11:17, 11/26 02:32): both relays closed, the held pump called, the tank 6.4 °F
  // under — above its own start (113 °F) and nowhere near 12 °F, so nothing else would ever release it
  const both = (x: number) => [x >= 15, x >= 10];
  const sat = (x: number) => (x >= 10 ? 113.5 : 120);
  assert.deepEqual(decisions(at(25, sat, {}, both)), HOLD);
  assert.match(tracksAll(at(30, sat, {}, both), STUCK).release ?? "", /for 20 min of this call \(113\.5 °F against/);

  // "more than": exactly 3 °F under never trips, however long; 3.1 °F does
  assert.deepEqual(decisions(at(60, () => 116.9)), HOLD);
  assert.doesNotMatch(note(at(60, () => 116.9)), /that release the hold/, "not under the threshold: no clock to report");
  tracksAll(at(30, () => 116.8), STUCK);

  // it starts again when the tank recovers to within 3 °F: 117.5 °F (2.4 under) on the minute-25 poll, then under again
  const dipBack = (x: number) => (x === 25 ? 117.5 : 115);
  for (const m of [25, 30, 35, 40, 45]) assert.deepEqual(decisions(at(m, dipBack)), HOLD, `minute ${m}: the run restarted at minute 30`);
  assert.match(note(at(45, dipBack)), /for 15 of the 20 min that release the hold\.$/);
  assert.match(tracksAll(at(50, dipBack), STUCK).release ?? "", /for 20 min of this call/);
  // … and when a new call begins: no stage called on the minute-10 poll
  const twoCalls = (x: number) => [false, x !== 10];
  assert.deepEqual(decisions(at(30, low, {}, twoCalls)), HOLD, "15 min of THIS call, whatever the call before it did");
  assert.match(tracksAll(at(35, low, {}, twoCalls), STUCK).release ?? "", /for 20 min of this call/);

  // unknown never delays it: a poll with no tank reading, a poll with no relays or a missing poll inside the run does
  // not start the count again, and the run's first poll may itself be the unknown one
  tracksAll(at(30, (x) => (x === 20 ? null : 115)), STUCK);
  tracksAll(at(30, (x) => (x === 10 ? null : 115)), STUCK);
  tracksAll(at(30, low, {}, (x) => (x === 20 ? null : [false, x >= 10])), STUCK);
  const holed = at(30, low);
  tracksAll({ ...holed, polls: holed.polls.filter((p) => p.ts < min(17) || p.ts > min(22)) }, STUCK); // a 10-min hole
  // the polls on hand stop inside the run (a long outage, a new database): where it began is unknown ⇒ track …
  const cut = (i: LagHoldInput): LagHoldInput => ({ ...i, polls: i.polls.filter((p) => p.ts > min(17)) }); // minutes 20, 25, 30 only
  tracksAll(cut(at(30, low)), /^released: the tank is 4\.9 °F under the curve in force and the polls on hand \(10 min\) do not reach back to where that began — stuck_under cannot be ruled out \(unknown ⇒ track\)$/);
  // … and with the tank within 3 °F there is nothing to rule out
  assert.deepEqual(decisions(cut(at(30, () => 118))), HOLD);
  // poll jitter: 20 min that measure 19 min 30 s count, 15 min that measure 15 min 30 s do not
  const early = at(30, low); early.polls[early.polls.length - 1].ts -= 30;
  tracksAll(early, STUCK);
  const late = at(25, low); late.polls[late.polls.length - 1].ts += 30;
  assert.deepEqual(decisions({ ...late, nowS: late.nowS + 30 }), HOLD);

  // its place in the order: every earlier release keeps its own reason, and the hot-water draw comes after it
  const draw = { active: true, reason: "hot water has been flowing for 3 min" };
  tracksAll(at(30, low, { excursion: "an owner boost to 130 °F is active" }), /^released: an owner boost to 130 °F is active$/);
  tracksAll(at(30, low, { losing: ["pump2"] }), /^released: one_pump_losing is open for the lead pump/);
  tracksAll(at(30, low, { pumps: [pump("pump1", "idle"), pump("pump2", "fault")] }), /^released: the lead pump Heat Pump 2 reports a fault$/);
  tracksAll(at(30, () => 107), /^released: the tank has been at least 12 °F under the curve in force for 2 polls/);
  tracksAll(at(30, low, { dhwDraw: draw }), STUCK);
  tracksAll(at(20, low, { dhwDraw: draw }), /^released: hot water has been flowing for 3 min and the tank is 4\.9 °F under target/); // a draw does not wait for the 20 min
  tracksAll(at(30, low, { nowS: min(30) + 20 + 8 * 60 }), /stale \(unknown ⇒ track\)$/);

  // the target is the one in force NOW for every poll of the run, as the deep-deficit rule reads it
  const up = { targetF: 125, trackC: computeTracking(125, ["p"])[0].value_c };
  tracksAll(at(30, () => 121, up), /^released: stuck_under — the tank has been more than 3 °F under the curve in force for 20 min of this call \(121 °F against 125 °F\)$/);
  assert.deepEqual(decisions(at(30, () => 121)), HOLD, "the same tank against 119.9 °F is above the curve");

  // the two knobs (LAG_HOLD_STUCK_UNDER_F / _MIN); a value that is not a number is the default, never "no rule"
  assert.deepEqual(decisions(at(60, low, { stuckUnderF: 5 })), HOLD, "4.9 °F under is not more than 5");
  tracksAll(at(30, low, { stuckUnderF: 4 }), /more than 4 °F under the curve in force for 20 min of this call/);
  assert.deepEqual(decisions(at(35, low, { stuckUnderMin: 30 })), HOLD);
  assert.match(note(at(35, low, { stuckUnderMin: 30 })), /for 25 of the 30 min that release the hold\.$/);
  tracksAll(at(40, low, { stuckUnderMin: 30 }), /for 30 min of this call/);
  tracksAll(at(20, low, { stuckUnderMin: 10 }), /for 10 min of this call/);
  tracksAll(at(30, low, { stuckUnderF: Number.NaN, stuckUnderMin: Number.NaN }), STUCK);
}

// ── 13. the lead on a long two-stage call: index.ts hands in the last LH.POLL_WINDOW_MIN of polls ───────────────────────
{
  assert.equal(LH.POLL_WINDOW_MIN, 180);
  // stage 2 alone on the minute-10 poll only, both relays closed from minute 15 (HBX lagT 5); the tank 0.9 °F under
  const series = polls(-60, 300, (m) => [m >= 15, m >= 10]);
  /** what lagHoldSignals reads at minute m: the polls of the last `windowMin` */
  const at = (m: number, windowMin: number = LH.POLL_WINDOW_MIN) => {
    const nowS = min(m) + 20;
    return base({ nowS, polls: series.filter((p) => p.ts >= nowS - windowMin * 60 && p.ts <= nowS) });
  };
  // both relays closed for 90 min (minute 105) and beyond: stage 2 still leads and pump1 is still the one held
  for (let m = 15; m <= 185; m += 5) {
    const d = decideLagHold(at(m), IDS);
    assert.deepEqual(d.lead, { stage: "2", pump: "pump2" }, `minute ${m}: the lead is kept`);
    assert.deepEqual([d.pumps.pump1.decision, d.pumps.pump2.decision, d.release], ["hold", "track", null], `minute ${m}`);
  }
  // on the 45 min it was handed before, the poll with stage 2 alone left the window 40 min in and the hold was given up
  assert.deepEqual(decisions(at(50, 45)), { pump1: "hold", pump2: "track" });
  tracksAll(at(55, 45), /^stages 1 and 2 are called and which one leads is not known \(unknown ⇒ track\)$/);
  tracksAll(at(105, 45), /which one leads is not known/);
  // the window's own limit: both relays closed for longer than it is still not known, and still tracks
  tracksAll(at(190), /which one leads is not known \(unknown ⇒ track\)$/);
}

console.log("laghold.test.ts: all assertions passed");
