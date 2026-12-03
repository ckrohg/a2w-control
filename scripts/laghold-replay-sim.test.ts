/**
 * @purpose node:assert checks for scripts/laghold-replay-sim.ts on hand-built series (5-min HBX polls, 1-min mirror
 * readings, curve in force 120/118 = 119.9 °F at 30 °F outdoor, tracking 52 °C, hold 50 °C): a shallow call (2.9 °F
 * under) stays held throughout, for 2 h too on the planner's 180 min of polls, where 45 min lost the lead; the same call
 * 3.9 °F under is released by stuck_under 20 min in, later when the tank recovers for a poll, and by its two knobs; a
 * Nov-29-shaped fall (one pump, the real second stage after 60 min) self-starts the held pump 45 min before reality and
 * only later reaches stuck_under and the deep-deficit rule; an excursion, a faulted lead, a blind mirror and both
 * relays closed at once each release it under their own rule; a one-poll call never calls the lag stage;
 * one_pump_losing cannot trip at lagT 5 and does at lagT 45; ruleOf against laghold.ts's real sentences; the minutes
 * under target; the report's four sections and the CSV. No database, no network.
 *
 * Run from the repo root:  node --import ./hub/node_modules/tsx/dist/loader.mjs scripts/laghold-replay-sim.test.ts
 *            or planner/:  npx tsx ../scripts/laghold-replay-sim.test.ts
 */
import assert from "node:assert/strict";
import { LH, decideLagHold, type LagHoldInput } from "../planner/src/laghold";
import type { PumpReading } from "../planner/src/pumphealth";
import { replay, report, toCsv, ruleOf, outcomeOf, cameLate, whyLate, CSV_HEADER, POLL_WINDOW_MIN, type ReplayData, type ReplayOpts, type ReplayResult, type ReportOpts, type SlxRow } from "./laghold-replay-sim";

const T0 = Date.parse("2026-11-29T04:00:00-05:00") / 1000;
/** the poll of minute m, stored 7 s after it */
const at = (m: number) => T0 + m * 60 + 7;
const MAP = { "1": "pump1", "2": "pump2" };
const CURVE = { dot: 25, wwsd: 125, dbt: 120, mbt: 118 }; // 119.9 °F at 30 °F outdoor
const TARGET = 119.9;
/** Phase B's tracking setpoint: target + the 5 °F I1 margin, whole °C up, floor 45 (phaseb.ts computeTracking) */
const trackC = (f: number) => Math.max(45, Math.ceil(((f + 5 - 32) * 5) / 9));
assert.equal(trackC(TARGET), 52, "fixture: Phase B tracks 119.9 + 5 °F at 52 °C");

interface Scn {
  to: number;
  stages: (m: number) => boolean[] | null;
  tank: (m: number) => number | null;
  /** a pump's mirror state at minute m; null = no reading. Default: heating while its real stage is called, else idle */
  state?: (id: string, m: number) => string | null;
  tgt?: number | null;
  excursion?: (m: number) => string | null;
}
function build(s: Scn): ReplayData {
  const slx: SlxRow[] = [];
  for (let m = -60; m <= s.to; m += 5) slx.push({ ts: at(m), tank: s.tank(m), tgt: s.tgt === undefined ? TARGET : s.tgt, od: 30, stages: s.stages(m) });
  const dflt = (id: string, m: number) => (s.stages(Math.floor(m / 5) * 5)?.[id === "pump1" ? 0 : 1] ? "heating" : "idle");
  const readings: Record<string, PumpReading[]> = { pump1: [], pump2: [] };
  for (const id of ["pump1", "pump2"]) {
    for (let m = -60; m <= s.to; m++) {
      const st = s.state ? s.state(id, m) : dflt(id, m);
      if (st != null) readings[id].push({ ts: T0 + m * 60, online: st !== "offline", state: st, inlet_c: null, outlet_c: null, ambient_c: null });
    }
  }
  return { slx, readings, curves: [{ ts: at(-600), curve: CURVE }], excursionAt: (ts) => s.excursion?.(Math.round((ts - T0 - 7) / 60)) ?? null };
}
const opts = (over: Partial<ReplayOpts> = {}): ReplayOpts => ({ lagTMin: 5, depthF: 8, stuckUnderF: 3, stuckUnderMin: 20, stageMap: MAP, target: "slx", fromS: at(-30), trackC, pollWindowMin: POLL_WINDOW_MIN, ...over });
const run = (s: Scn, over: Partial<ReplayOpts> = {}): ReplayResult => replay(build(s), opts(over));
const poll = (r: ReplayResult, m: number) => { const p = r.polls.find((x) => x.ts === at(m)); assert.ok(p, `no poll at minute ${m}`); return p; };
/** stage 1 called alone for minutes [0, until] */
const lead1 = (until: number) => (m: number) => [m >= 0 && m <= until, false];

// ── 1. a shallow call: 2.9 °F under at worst, stage 1 alone for 40 min → the lag pump is held throughout ────────────────
{
  const r = run({ to: 60, stages: lead1(40), tank: (m) => (m < 0 || m > 40 ? 121 : 117) });
  assert.equal(r.polls[0].ts, at(-30), "polls before fromS only warm up");
  assert.equal(r.episodes.length, 1);
  const e = r.episodes[0];
  assert.deepEqual([e.startTs, e.endTs, e.lead, e.lagCalledTs, e.runTs, e.cut], [at(0), at(45), "1", at(5), null, false]);
  assert.equal(outcomeOf(e), "held");
  assert.equal(e.underMin, 45, "9 polls under target, 5 min each"); assert.equal(e.deepMin, 0); assert.equal(e.minTankF, 117);
  assert.ok(Math.abs((e.maxUnderF as number) - 2.9) < 1e-9);
  const p0 = poll(r, 0), p5 = poll(r, 5);
  assert.deepEqual([p0.lagCalled, p0.decision, p0.simStages], [false, "hold", [true, false]], "the hold is decided before the lag stage is called");
  assert.deepEqual([p5.lagCalled, p5.decision, p5.holdC, p5.trackC, p5.startBelowF, p5.selfStart, p5.lagRunning], [true, "hold", 50, 52, 113, false, false]);
  assert.deepEqual([p5.realStages, p5.simStages, p5.leadStage, p5.lagPump], [[true, false], [true, true], "1", "pump2"], "the replay calls the lag stage at lagT");
  assert.deepEqual(p5.pumps, { pump1: "heating", pump2: "idle" });
  assert.equal(poll(r, 45).episode, null);
  assert.equal(cameLate(e), true); assert.match(whyLate(e), /held at 50 °C .* it never got there/);
  // the same call against the curve in force, with no reported target at all
  assert.equal(outcomeOf(run({ to: 60, stages: lead1(40), tank: (m) => (m < 0 || m > 40 ? 121 : 117), tgt: null }, { target: "curve" }).episodes[0]), "held");
  assert.equal(poll(run({ to: 60, stages: lead1(40), tank: () => 117, tgt: null }, { target: "curve" }), 5).target, 119.9);
  // … and with no target the planner could read: unknown ⇒ track
  assert.equal(outcomeOf(run({ to: 60, stages: lead1(40), tank: () => 117, tgt: null }).episodes[0]), "unknown");

  // the same shallow dip for 2 h. The replay's default window is the planner's own constant (laghold.ts
  // LH.POLL_WINDOW_MIN, what index.ts lagHoldSignals reads): the poll with the lead alone is still in it, and the hold
  // lasts the whole call
  assert.equal(POLL_WINDOW_MIN, LH.POLL_WINDOW_MIN); assert.equal(POLL_WINDOW_MIN, 180);
  const long: Scn = { to: 140, stages: lead1(120), tank: (m) => (m < 0 || m > 120 ? 121 : 117) };
  assert.equal(outcomeOf(run(long).episodes[0]), "held", "both relays closed for 115 min and the lead is still known");
  // on the 45 min the planner read before, the poll with the lead alone was gone once both relays had been closed that
  // long, and the hold was given up
  const narrow = run(long, { pollWindowMin: 45 });
  assert.equal(poll(narrow, 45).decision, "hold", "minute 45 still sees the poll of minute 0");
  assert.deepEqual([narrow.episodes[0].runTs, narrow.episodes[0].cause], [at(50), "lead_unknown"]);
  assert.match(narrow.episodes[0].runReason, /^stages 1 and 2 are called and which one leads is not known \(unknown ⇒ track\)$/);
  // the window's own limit: a 4-h call outlasts 180 min as well
  const l4 = run({ to: 260, stages: lead1(240), tank: (m) => (m < 0 || m > 240 ? 121 : 117) });
  assert.equal(poll(l4, 180).decision, "hold");
  assert.deepEqual([l4.episodes[0].runTs, l4.episodes[0].cause], [at(185), "lead_unknown"]);
}

// ── 1b. stuck_under: the same call 3.9 °F under — above the held pump's own start (113 °F), nowhere near 12 °F ──────────
const STUCK_CALL: Scn = { to: 60, stages: lead1(40), tank: (m) => (m < 0 || m > 40 ? 121 : 116) };
{
  const r = run(STUCK_CALL);
  const e = r.episodes[0];
  assert.deepEqual([e.lagCalledTs, e.runTs, e.cause], [at(5), at(20), "stuck_under"], "under from the call's first poll: released on the poll 20 min later");
  assert.equal(e.runReason, "released: stuck_under — the tank has been more than 3 °F under the curve in force for 20 min of this call (116 °F against 119.9 °F)");
  assert.deepEqual([poll(r, 15).decision, poll(r, 15).rule, poll(r, 15).lagRunning], ["hold", null, false], "15 min is not 20");
  assert.match(poll(r, 15).reason, /for 15 of the 20 min that release the hold\.$/);
  assert.deepEqual([poll(r, 20).decision, poll(r, 20).rule, poll(r, 20).lagRunning], ["track", "stuck_under", true]);
  assert.deepEqual(e.seen, ["stuck_under"]);
  assert.equal(outcomeOf(e), "stuck_under"); assert.equal(cameLate(e), true);
  assert.match(whyLate(e), /^held at 50 °C \(starts on its own under 113\.0 °F, 6\.9 °F under target; released at 12 °F under on 2 polls, or after 20 min more than 3 °F under\) for 15 min after its call; then released: stuck_under — /);
  // the tank back within 3 °F on one poll (minute 15) starts the 20 min again: released at minute 40, the call's last poll
  const back = run({ ...STUCK_CALL, tank: (m) => (m < 0 || m > 40 ? 121 : m === 15 ? 117.5 : 116) }).episodes[0];
  assert.deepEqual([back.runTs, back.cause], [at(40), "stuck_under"]);
  // the two knobs are the planner's (LAG_HOLD_STUCK_UNDER_F / _MIN)
  const slow = run(STUCK_CALL, { stuckUnderMin: 30 }).episodes[0];
  assert.deepEqual([slow.runTs, slow.cause], [at(30), "stuck_under"]);
  assert.match(whyLate(slow, { stuckUnderF: 3, stuckUnderMin: 30 }), /or after 30 min more than 3 °F under\) for 25 min after its call/);
  assert.equal(outcomeOf(run(STUCK_CALL, { stuckUnderF: 5 }).episodes[0]), "held", "3.9 °F under is not more than 5");
}

// ── 2. Nov-29-shaped: one pump loses 118 → 94 °F, the real second stage comes after 60 min ──────────────────────────────
const FALL: Scn = { to: 140, stages: (m) => [m >= 0 && m <= 120, m >= 60 && m <= 120], tank: (m) => (m < 0 ? 121 : m <= 60 ? 118 - 0.4 * m : 94 + (m - 60) * 0.45) };
{
  const r = run(FALL);
  const e = r.episodes[0];
  assert.equal(r.episodes.length, 1);
  assert.deepEqual([e.real2Ts, e.lagCalledTs, e.runTs, e.cause], [at(60), at(5), at(15), "self_start"], "112 °F at minute 15 is under the 113 °F self-start");
  assert.match(e.runReason, /^the tank \(112 °F\) is under 113 °F, where a pump held at 50 °C starts on its own$/);
  assert.deepEqual(e.seen, ["self_start", "stuck_under", "deep_deficit"], "reality's tank has been 3 °F under for 20 min at minute 25, and 12 °F under on two polls only at minute 35");
  assert.deepEqual(run(FALL, { pollWindowMin: 45 }).episodes[0].seen, ["self_start", "stuck_under", "deep_deficit", "lead_unknown"], "on 45 min of polls the lead is lost as well, from minute 50");
  assert.deepEqual([poll(r, 20).decision, poll(r, 25).decision, poll(r, 25).rule], ["hold", "track", "stuck_under"], "more than 3 °F under from minute 5: the cap is at minute 25");
  assert.deepEqual([poll(r, 30).decision, poll(r, 30).rule], ["track", "stuck_under"], "13.9 °F under on ONE poll is still not the deep deficit");
  assert.deepEqual([poll(r, 35).decision, poll(r, 35).rule], ["track", "deep_deficit"]);
  assert.deepEqual([poll(r, 10).lagRunning, poll(r, 15).selfStart, poll(r, 15).lagRunning, poll(r, 115).lagRunning], [false, true, true, true]);
  assert.deepEqual([e.minTankF, e.minTankTs], [94, at(60)]);
  assert.equal(e.underMin, 120, "polls 0..115 are under target"); assert.equal(e.deepMin, 80, "polls 20..95 are ≥ 8 °F under");
  assert.equal(r.onePumpTrips, 0, "at lagT 5 the lag stage is called before one stage can be alone for 20 min");
  assert.match(whyLate(e), /for 10 min after its call; then the tank \(112 °F\)/);

  // the lagT then in force (45): the held pump's stage is not called until minute 45, and one_pump_losing has tripped by then
  const r45 = run(FALL, { lagTMin: 45 });
  const e45 = r45.episodes[0];
  assert.equal(r45.onePumpTrips, 1);
  assert.deepEqual([e45.lagCalledTs, e45.runTs, e45.cause], [at(45), at(45), "one_pump_losing"]);
  assert.deepEqual(poll(r45, 40).simStages, [true, false]); assert.deepEqual(poll(r45, 45).simStages, [true, true]);
  assert.equal(cameLate(e45), false, "running from the poll its stage is called");
}

// ── 3. the other releases, each under its own rule ──────────────────────────────────────────────────────────────────────
{
  const shallow = { to: 60, stages: lead1(40), tank: (m: number) => (m < 0 || m > 40 ? 121 : 117) };
  const ex = run({ ...shallow, excursion: (m) => (m >= 5 ? "the plan block in force is an excursion (pre-boost to 130°F)" : null) }).episodes[0];
  assert.deepEqual([ex.runTs, ex.cause, ex.runReason], [at(5), "excursion", "released: the plan block in force is an excursion (pre-boost to 130°F)"]);
  assert.equal(cameLate(ex), false);

  const fault = run({ ...shallow, state: (id, m) => (id === "pump2" ? "idle" : m >= 8 && m <= 40 ? "fault" : m >= 0 && m <= 40 ? "heating" : "idle") }).episodes[0];
  assert.deepEqual([fault.runTs, fault.cause], [at(10), "lead_fault"]);
  assert.match(fault.runReason, /^released: the lead pump pump1 reports a fault$/);

  const blind = run({ ...shallow, state: (id, m) => (m >= 3 ? null : "idle") }).episodes[0];
  assert.deepEqual([blind.runTs, blind.cause], [at(5), "unknown"]);
  assert.match(blind.runReason, /pump states cannot be verified: no mirror reading within 150 s \(unknown ⇒ track\)/);

  const both = run({ to: 60, stages: (m) => [m >= 0 && m <= 40, m >= 0 && m <= 40], tank: shallow.tank }).episodes[0];
  assert.deepEqual([both.lead, both.lagCalledTs, both.runTs, both.cause], [null, at(0), at(0), "lead_unknown"], "both relays closed at once: which stage leads is not known");

  const short = run({ to: 60, stages: (m) => [m === 0, false], tank: shallow.tank }).episodes[0];
  assert.deepEqual([short.endTs, short.lagCalledTs, outcomeOf(short)], [at(5), null, "short"]);

  // stage 2 leads (HBX rotation): the held pump is pump1
  const rot = run({ to: 60, stages: (m) => [false, m >= 0 && m <= 40], tank: shallow.tank });
  assert.deepEqual([poll(rot, 5).leadStage, poll(rot, 5).lagPump, poll(rot, 5).decision, poll(rot, 5).simStages], ["2", "pump1", "hold", [true, true]]);

  // a series that stops mid-call is cut, not closed
  const cut = run({ to: 20, stages: lead1(40), tank: () => 116 }).episodes[0];
  assert.deepEqual([cut.cut, cut.endTs], [true, at(20)]);
}

// ── 4. ruleOf reads laghold.ts's own sentences ──────────────────────────────────────────────────────────────────────────
{
  // the poll before the call is there too: a decision has to see where a run under target began (else unknown ⇒ track)
  const polls = [-5, 0, 5, 10].map((m) => ({ ts: at(m), tank_f: 116 as number | null, stages_called: [m >= 0, m >= 5] as boolean[] | null }));
  const base = (over: Partial<LagHoldInput> = {}): LagHoldInput => ({
    nowS: at(10), stageMap: MAP, polls, pumps: [{ id: "pump1", online: true, state: "heating" }, { id: "pump2", online: true, state: "idle" }],
    pumpsBlind: null, losing: [], targetF: TARGET, trackC: 52, excursion: null, ...over,
  });
  const rule = (over: Partial<LagHoldInput>) => { const d = decideLagHold(base(over), ["pump1", "pump2"]); assert.ok(d.release, "expected no hold"); return ruleOf(d.release as string, over.excursion ?? null); };
  assert.equal(decideLagHold(base(), ["pump1", "pump2"]).release, null, "fixture: the base case holds");
  assert.equal(rule({ excursion: "an owner boost to 130 °F is active" }), "excursion");
  assert.equal(rule({ losing: ["pump1"] }), "one_pump_losing");
  assert.equal(rule({ polls: polls.map((p) => ({ ...p, tank_f: 105 })) }), "deep_deficit");
  assert.equal(rule({ polls: [{ ...polls[1], tank_f: 105 }], nowS: at(0) }), "unknown", "12 °F under with no poll before it");
  const five = [-5, 0, 5, 10, 15, 20].map((m) => ({ ts: at(m), tank_f: 116 as number | null, stages_called: [m >= 0, m >= 5] as boolean[] | null }));
  assert.equal(rule({ polls: five, nowS: at(20) }), "stuck_under", "3.9 °F under at every poll of the call's 20 min");
  assert.equal(rule({ polls: polls.slice(1) }), "unknown", "3.9 °F under and the polls on hand do not show where that began");
  assert.equal(rule({ polls: five.map((p) => ({ ...p, tank_f: 105 })), nowS: at(20) }), "deep_deficit", "the deep deficit keeps its own name when both are true");
  for (const state of ["fault", "offline"]) assert.equal(rule({ pumps: [{ id: "pump1", online: state !== "offline", state }, { id: "pump2", online: true, state: "idle" }] }), "lead_fault");
  assert.equal(rule({ pumps: [{ id: "pump1", online: true, state: "heating", stageEpisode: true }, { id: "pump2", online: true, state: "idle" }] }), "lead_fault");
  assert.equal(rule({ pumps: [{ id: "pump1", online: true, state: "idle" }, { id: "pump2", online: true, state: "idle" }] }), "lead_idle");
  assert.equal(rule({ pumps: null, pumpsBlind: "no mirror reading" }), "unknown");
  assert.equal(rule({ targetF: null }), "unknown");
  assert.equal(rule({ nowS: at(30) }), "unknown", "a stale HBX reading");
  assert.equal(rule({ polls: polls.map((p) => ({ ...p, stages_called: [true, true] })) }), "lead_unknown", "no poll with one stage alone");
  assert.equal(rule({ targetF: 100, trackC: 45 }), "nothing_to_hold");
  assert.equal(rule({ polls: polls.map((p) => ({ ...p, stages_called: [false, false] })) }), "other", "no stage is called");
}

// ── 5. the report and the CSV ───────────────────────────────────────────────────────────────────────────────────────────
{
  const r = run(FALL);
  const ro: ReportOpts = { lagTMin: 5, depthF: 8, stuckUnderF: 3, stuckUnderMin: 20, target: "slx", stageMap: MAP, pollWindowMin: POLL_WINDOW_MIN, focusFromS: T0, focusToS: T0 + 6 * 3600, notes: ["  note from the CLI"] };
  const text = report(r, ro).join("\n");
  for (const h of ["LAG HOLD replay", "note from the CLI", "APPROXIMATIONS", "1. TOTALS", "2. EPISODES WHERE THE TANK FELL ≥ 8 °F UNDER TARGET (1)", "3. 11/29 04:00 → 11/29 10:00 ET, poll by poll", "4. WORST CASES"]) {
    assert.ok(text.includes(h), `the report lacks ${JSON.stringify(h)}`);
  }
  assert.match(text, /hypothetical HBX lagT 5 min · hold depth 8 °F · stuck_under: more than 3 °F under for 20 min · 180 min of polls per decision · target = /);
  assert.match(text, /HELD throughout: the second pump never runs\s+0\n/);
  assert.match(text, /the second pump would run\s+1 {3}self-start first 1, not held first 0\n/);
  assert.match(text, /self-start \(tank under hold − 9 °F\)\s+1\s+1\n/);
  assert.match(text, /deep deficit \(≥ 12 °F, 2 polls\)\s+0\s+1\n/, "first cause 0, at some poll 1");
  assert.match(text, /stuck under target \(stuck_under\)\s+0\s+1\n/, "first cause 0 (the pump had started on its own), at some poll 1");
  assert.match(text, /stuck_under is the\n\s+time cap between the two: the tank more than 3 °F under target at every poll of 20 min of one call releases the hold\.\)/);
  // on the planner's 180 min the lead of this 2-h call is never lost …
  assert.match(text, /unknown data: which stage leads\s+0\s+0\n/);
  assert.doesNotMatch(text, /"which stage leads" is lost/);
  // … on the 45 min it read before it is, and the report says which window the planner really reads
  const text45 = report(run(FALL, { pollWindowMin: 45 }), { ...ro, pollWindowMin: 45 }).join("\n");
  assert.match(text45, /unknown data: which stage leads\s+0\s+1\n/);
  assert.match(text45, /"which stage leads" is lost in 1 episodes[^]*handed 45 min of polls \(index\.ts reads 180\)/);
  const bothText = report(run({ to: 60, stages: (m) => [m >= 0 && m <= 40, m >= 0 && m <= 40], tank: () => 117 }), ro).join("\n");
  assert.match(bothText, /"which stage leads" is lost in 1 episodes[^]*handed 180 min of polls \(index\.ts lagHoldSignals\)/, "both relays closed from the first poll: no window helps");
  // a call the cap releases: first cause stuck_under, and the poll that shows it
  const stuckText = report(run(STUCK_CALL), ro).join("\n");
  assert.match(stuckText, /the second pump would run\s+1 {3}self-start first 0, not held first 1\n/);
  assert.match(stuckText, /stuck under target \(stuck_under\)\s+1\s+1\n/);
  assert.match(stuckText, /\n {2}04:15\s+116\.0.*HELD — 50 °C, starts on its own under 113\.0 °F\n/);
  assert.match(stuckText, /\n {2}04:20\s+116\.0\s+119\.9\s+3\.9\s+30 {2}1· {3}12 {3}heating \/ idle\s+NOT HELD \[stuck under\] released: stuck_under — the tank has been more than 3 °F under the curve in force for 20 min of this call \(116 °F against 119\.9 °F\)\n/);
  assert.match(stuckText, /\n {2}04:25\s+116\.0.*running since 04:20 \(now not held \[stuck under\]\)\n/);
  assert.match(stuckText, /real 2nd stage never; replay: min 20 stuck under\n {6}why: held at 50 °C .* or after 20 min more than 3 °F under\) for 15 min after its call; then released: stuck_under — /);
  assert.match(toCsv(run(STUCK_CALL).polls), /,11\/29 04:20,116,119\.9,119\.9,119\.9,3\.9,30,10,11,pump1=heating pump2=idle,1,20,1,pump2,1,track,,52,,stuck_under,0,1,released: stuck_under — /);
  assert.match(text, /\n {2}04:25\s+108\.0.*running since 04:15 \(now not held \[stuck under\]\)\n/);
  assert.match(text, /one_pump_losing CANNOT trip at lagT 5/);
  assert.match(text, /the two targets are more than 3 °F apart on 0 of 25 call polls/);
  assert.match(text, /1\.8 h with the hold against 2\.0 h without — 0\.2 h not run \(8 %\), 0 of 1 calls with no second-pump start at all/);
  assert.match(text, /second stage was called in 1 of 1 episodes/);
  assert.match(text, /\n {2}11\/29 04:00\s+125\s+120\s+80\s+94\.0\s+25\.9\s+30\.0 {2}min 60\s+min 15 self-start\n/, "the episode line: reality's second stage at 60, the replay's pump at 15");
  assert.match(text, /\n {2}04:15\s+112\.0\s+119\.9\s+7\.9\s+30 {2}1· {3}12 {3}heating \/ idle\s+SELF-START — held at 50 °C, the tank is under 113\.0 °F\n/);
  assert.match(text, /\n {2}04:10\s+114\.0.*HELD — 50 °C, starts on its own under 113\.0 °F\n/);
  assert.match(text, /\n {2}04:35\s+104\.0.*running since 04:15 \(now not held \[deep deficit\]\)\n/, "after the first start a poll says only that");
  assert.match(text, /\n {2}04:20\s+110\.0.*running since 04:15 \(now held at 50 °C\)\n/);
  assert.match(text, /\n {2}06:05\s+123\.3\s+119\.9\s+-3\.3\s+30 {2}·· {3}·· {3}idle \/ idle\n/, "no call: nothing about the lag pump");
  assert.match(text, /\n {2}11\/29 04:00 {2}\+115 min \(under target 120 of 125 min, ≥ 8 °F under for 80\); out 30\.0 °F; real 2nd stage min 60; replay: min 15 self-start\n {6}why: held at 50 °C/);
  // a window with no polls says so
  assert.match(report(r, { ...ro, focusFromS: T0 - 86400, focusToS: T0 - 80000 }).join("\n"), /no HBX polls in this window in the restore/);

  const csv = toCsv(r.polls).trimEnd().split("\n");
  assert.equal(csv[0], CSV_HEADER.join(","));
  assert.equal(csv.length, r.polls.length + 1);
  const row15 = csv.find((l) => l.startsWith(new Date(at(15) * 1000).toISOString()));
  assert.ok(row15);
  assert.match(row15 as string, /^2026-11-29T09:15:07\.000Z,11\/29 04:15,112,119\.9,119\.9,119\.9,7\.9,30,10,11,pump1=heating pump2=idle,1,15,1,pump2,1,hold,50,52,113,,1,1,"stage 2 is not the lead/);
  assert.match(csv[1], /,00,00,pump1=idle pump2=idle,{8}52,{5}$/, "outside a call only the tracking setpoint is filled");
}

console.log("laghold-replay-sim: ok");
