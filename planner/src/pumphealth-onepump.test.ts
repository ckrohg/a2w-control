/**
 * @purpose Assertions for pumphealth.ts one_pump_losing (shadow), on a fixture shaped like Sun 2026-11-29 ET: the HBX
 * calls stage 1 at 20:50, HP1 heats at full power (one defrost), the tank falls ~39 °F/h from 120 °F at 21:09, and HP2
 * sits online and idle until the HBX adds stage 2 at ~22:00 (lagT). Pins: the episode opens at the 21:29 poll (two polls
 * in a row) and closes when stage 2 is called; it never opens when the other pump is switched off (#212), offline,
 * faulted or already called, when the tank is within 8 °F of the curve in force, rising or barely falling, when the
 * call is younger than 20 min, or when its own pump is not engaged; stale, gappy or curve-less data is "unknown" and
 * moves nothing; once open it holds until the second stage is called, the tank recovers or the call ends. The target is
 * the curve in force at the poll's outdoor. 5-min HBX polls, 60-s mirror readings, one clock.
 * Run with: npx tsx planner/src/pumphealth-onepump.test.ts
 */
import assert from "node:assert/strict";
import {
  PH, CHECK_KINDS, evaluateOnePumpLosing, onePumpLosingVerdicts, PumpHealthWatch, parseLiveChecks, episodeKind, parseEpisodeKind, evaluatedChecks,
  type PumpReading, type TankReading, type CurveVersion, type StoppedPump, type Verdict,
} from "./pumphealth";
import { episodeTier } from "./alertpolicy";

/** epoch seconds of a wall-clock time on Sun 2026-11-29 in the house's zone (EST, UTC−5) */
const et = (hhmm: string) => Date.parse(`2026-11-29T${hhmm}:00-05:00`) / 1000;
/** …and back: "21:29" */
const clock = (s: number) => new Date((s - 5 * 3600) * 1000).toISOString().slice(11, 16);
const CALL = et("20:50"), FALL = et("21:09"), LAG = et("22:00");
const MAP = { "1": "pump1", "2": "pump2" };
// what the planner writes: 120 + (30 − 26)·(118 − 120)/(125 − 26) = 119.9 °F at 30 °F outdoor
const CURVE = { dot: 26, wwsd: 125, dbt: 120, mbt: 118 };
const TARGET = 120 + (4 * -2) / 99;
const curves: CurveVersion[] = [{ ts: et("12:00"), curve: CURVE }];

interface Shape {
  /** tank °F, the stage relays and the outdoor at the HBX poll of minute `t` */
  tank: (t: number) => number | null;
  called: (t: number) => boolean[] | null;
  outdoor: (t: number) => number | null;
  /** a pump's mirror state at second `t` */
  state: (id: string, t: number) => { online: boolean; state: string };
}
/** The night itself: stage 1 from 20:50, HP1 heating from 20:52 with a defrost 21:20–21:27, HP2 idle until stage 2 at 22:00. */
const NOV29: Shape = {
  tank: (t) => (t <= FALL ? 120 : Math.max(92, 120 - (39 * (t - FALL)) / 3600)),
  called: (t) => [t >= CALL, t >= LAG],
  outdoor: () => 30,
  state: (id, t) => id === "pump1"
    ? { online: true, state: t < CALL + 120 ? "idle" : t >= et("21:20") && t < et("21:27") ? "defrost" : "heating" }
    : { online: true, state: t < LAG + 120 ? "idle" : "heating" },
};
/** stage 2 is never added inside the fixture (the hold cases) */
const NO_LAG: Shape = { ...NOV29, called: (t) => [t >= CALL, false], state: (id, t) => (id === "pump1" ? NOV29.state(id, t) : { online: true, state: "idle" }) };

interface Data { tank: TankReading[]; readings: Record<string, PumpReading[]> }
/** HBX polls every 5 min (:04, :09, … stored 7 s later) and mirror readings every 60 s, 19:34 → 22:14 */
function build(s: Shape): Data {
  const from = et("19:34"), to = et("22:14");
  const tank: TankReading[] = [];
  for (let t = from; t <= to; t += 300) tank.push({ ts: t + 7, tank_f: s.tank(t), outdoor_f: s.outdoor(t), stages_called: s.called(t), hd_active: true });
  const readings: Record<string, PumpReading[]> = { pump1: [], pump2: [] };
  for (const id of ["pump1", "pump2"]) {
    for (let t = from - 300; t <= to + 60; t += 60) {
      const st = s.state(id, t);
      readings[id].push({ ts: t, ...st, inlet_c: 40, outlet_c: st.state === "heating" ? 44 : 40, ambient_c: -1 });
    }
  }
  return { tank, readings };
}

interface Opts { stopped?: StoppedPump[]; open?: (id: string) => boolean; curves?: CurveVersion[] }
/** the verdicts of the planner tick right after the HBX poll at `hhmm`: only what it could have read by then */
function at(d: Data, hhmm: string, o: Opts = {}): { p1: Verdict; p2: Verdict; vs: Verdict[] } {
  const now = et(hhmm) + 20;
  const rd = Object.fromEntries(Object.entries(d.readings).map(([id, rs]) => [id, rs.filter((r) => r.ts <= now)]));
  const vs = onePumpLosingVerdicts(MAP, rd, d.tank.filter((x) => x.ts <= now), o.curves ?? curves, o.stopped ?? [], now, o.open);
  assert.deepEqual(vs.map((x) => [x.kind, x.pumpId]), [["one_pump_losing", "pump1"], ["one_pump_losing", "pump2"]], "one verdict per stage's pump, in stage order");
  return { p1: vs[0], p2: vs[1], vs };
}
/** every poll 20:04 → `to` through the watch, as index.ts runs it: the check is told whether its episode is open */
function replay(d: Data, o: { stopped?: StoppedPump[]; to?: string } = {}) {
  const w = new PumpHealthWatch({ pump1: "Heat Pump 1", pump2: "Heat Pump 2" });
  const events: { at: string; kind: string; pumpId: string; title: string; body: string }[] = [];
  const p1: Record<string, Verdict> = {}, p2: Record<string, Verdict> = {};
  for (let t = et("20:04"); t <= et(o.to ?? "22:14"); t += 300) {
    const r = at(d, clock(t), { stopped: o.stopped, open: (id) => w.isOpen("one_pump_losing", id) });
    p1[clock(t)] = r.p1; p2[clock(t)] = r.p2;
    for (const e of w.step(r.vs)) events.push({ at: clock(t), kind: e.kind, pumpId: e.pumpId, title: e.title, body: e.body });
  }
  return { w, events, p1, p2, edges: events.map((e) => [e.at, e.kind, e.pumpId]) };
}
const never = (r: ReturnType<typeof replay>, why: string) => {
  assert.deepEqual(r.edges, [], why);
  for (const [t, x] of [...Object.entries(r.p1), ...Object.entries(r.p2)]) assert.notEqual(x.state, "tripped", `${why}: ${t} ${x.reason}`);
};

// ── 1. Nov 29: opens at the 21:29 poll, holds through the fall, closes when the HBX adds stage 2 ─────────────────────────
const nov = build(NOV29);
{
  assert.equal(clock(et("21:29")), "21:29", "the fixture's clock helpers agree");
  const r = replay(nov);
  assert.deepEqual(r.edges, [["21:29", "open", "pump1"], ["22:04", "close", "pump1"]], "one episode, on the pump carrying the call, by ~21:30");
  // the way there: under 20 min of call, then inside 8 °F, then losing on one poll only
  assert.equal(r.p1["20:49"].reason, "stage 1 is not called");
  assert.match(r.p1["20:54"].reason, /^stage 1 has been called for less than 20 min$/);
  assert.match(r.p1["21:14"].reason, /^the tank is within 8 °F of the curve in force \(116\.8 °F against 119\.9 °F\)$/);
  assert.equal(r.p1["21:19"].state, "ok", "113.5 °F is 6.4 °F under the curve: not yet");
  assert.equal(r.p1["21:24"].state, "ok", r.p1["21:24"].reason);
  assert.match(r.p1["21:24"].reason, /^losing at 9:24.PM, but not for 2 polls in a row yet \(the poll before: the tank is within 8 °F/);
  assert.equal(r.p1["21:24"].metrics.below_f, 9.7, "…while HP1 is in its defrost: defrost counts as engaged");
  const v = r.p1["21:29"];
  assert.equal(v.state, "tripped", v.reason);
  assert.deepEqual(v.metrics, { tank_f: 107, target_f: 119.9, below_f: 12.9, fell_f: 13, outdoor_f: 30, alone_min: 35 });
  const open = r.events[0];
  assert.equal(open.title, "Heat Pump 1: heating alone and losing the tank while the other pump idles");
  assert.match(open.body, /^Heat Pump 1 is carrying stage 1 alone and losing: called alone for 35 min with its pump engaged \(heating\), the tank fell 13 °F in 20 min to 107 °F, 12\.9 °F below the curve in force \(119\.9 °F at 30 °F outdoor\), while pump2 \(stage 2\) is online and idle: not faulted, not switched off, and not called/);
  assert.match(open.body, /That held on 2 HBX polls in a row\. No fault code is active/);
  // held open all the way down to 92 °F; pump2, the idle one, never gets an episode of its own
  for (const t of ["21:34", "21:44", "21:54", "21:59"]) {
    assert.equal(r.p1[t].state, "tripped", `${t}: ${r.p1[t].reason}`);
    assert.match(r.p1[t].reason, /^is still carrying stage 1 alone: the tank is \d+(\.\d)? °F below the curve in force/);
  }
  assert.equal(r.p1["21:59"].metrics.tank_f, 92);
  for (const [t, x] of Object.entries(r.p2)) assert.equal(x.state, "ok", `pump2 ${t}: ${x.reason}`);
  assert.equal(r.p2["21:29"].reason, "stage 2 is not called");
  const close = r.events[1];
  assert.equal(close.title, "Heat Pump 1: heating alone and losing the tank while the other pump idles cleared");
  assert.equal(close.body, "stage 2 is called too: the HBX has added the second pump");
  assert.equal(r.w.isOpen("one_pump_losing", "pump1"), false);
  assert.equal(r.w.status().pump1.one_pump_losing.state, "ok", "/health.pump_health.checks carries it per pump");
  // the single-stage entry point agrees with the per-map one
  const now = et("21:29") + 20;
  const one = evaluateOnePumpLosing("1", "pump1", MAP, nov.readings, nov.tank.filter((x) => x.ts <= now), curves, [], now);
  assert.equal(one.state, "tripped"); assert.equal(one.kind, "one_pump_losing"); assert.equal(one.pumpId, "pump1");
}

// ── 2. Shadow plumbing: the kind round-trips like the other checks, shadow unless promoted, and never a page ───────────
{
  assert.ok(CHECK_KINDS.includes("one_pump_losing"));
  assert.equal(episodeKind("one_pump_losing", false), "shadow_pump_one_pump_losing");
  assert.equal(episodeKind("one_pump_losing", true), "pump_one_pump_losing");
  assert.deepEqual(parseEpisodeKind("shadow_pump_one_pump_losing"), { check: "one_pump_losing", live: false });
  assert.deepEqual(parseEpisodeKind("pump_one_pump_losing"), { check: "one_pump_losing", live: true });
  assert.equal(parseLiveChecks("").live.has("one_pump_losing"), false, "shadow by default");
  assert.equal(parseLiveChecks("one_pump_losing").error, null, "…and promotable the usual way");
  assert.equal(episodeTier("pump_one_pump_losing"), "attention", "promoted, it is an email like every pump_* check: not a page");
  assert.equal(episodeTier("shadow_pump_one_pump_losing"), "record");
}

// ── 3. The other pump is not idle capacity: switched off (#212), offline, faulted, or already called ───────────────────
{
  const off = build({ ...NOV29, state: (id, t) => (id === "pump2" ? { online: false, state: "offline" } : NOV29.state(id, t)) });
  const stop: StoppedPump[] = [{ pumpId: "pump2", label: "Heat Pump 2", since: et("18:00") }];
  const stopped = replay(off, { stopped: stop });
  never(stopped, "a pump a person switched off is the owner's choice");
  assert.match(stopped.p1["21:29"].reason, /^not judged: Heat Pump 2 was switched off outside A2W at 6:00.PM\. That is a deliberate stop \(#212\)/);
  assert.equal(stopped.p1["21:29"].state, "ok");
  // offline with no stop flag (a Modbus dropout, an older bridge): unverifiable, so unknown — never a trip
  const dark = replay(off);
  never(dark, "an offline pump is not known to be idle");
  assert.equal(dark.p1["21:29"].state, "unknown");
  assert.match(dark.p1["21:29"].reason, /^not judged: pump2 \(stage 2\) was offline at 9:29.PM \(blind\)$/);

  const fault = replay(build({ ...NOV29, state: (id, t) => (id === "pump2" ? { online: true, state: "fault" } : NOV29.state(id, t)) }));
  never(fault, "a faulted pump is not idle capacity (the fault alarms cover it)");
  assert.equal(fault.p1["21:29"].reason, "no idle pump to add: pump2 (stage 2) reports fault");

  const both = replay(build({ ...NOV29, called: (t) => [t >= CALL, t >= CALL], state: (_id, t) => ({ online: true, state: t < CALL + 120 ? "idle" : "heating" }) }));
  never(both, "both stages called: a heavy load, not one pump alone");
  assert.equal(both.p1["21:29"].reason, "stage 2 is called too: the HBX has added the second pump");

  // stage 2 called on ONE poll (21:14): "alone for 20 min" restarts from there, so the episode opens 15 min later
  const blip = replay(build({ ...NOV29, called: (t) => [t >= CALL, t === et("21:14") || t >= LAG] }));
  assert.deepEqual(blip.edges, [["21:44", "open", "pump1"], ["22:04", "close", "pump1"]]);
  assert.match(blip.p1["21:29"].reason, /^stage 2 was called at 9:14.PM: not one pump alone for 20 min$/);
  assert.equal(blip.p1["21:44"].metrics.alone_min, 25);
}

// ── 4. The tank is not being lost: within 8 °F of the curve, rising, or barely falling ─────────────────────────────────
{
  const near = replay(build({ ...NO_LAG, tank: (t) => Math.max(113, NOV29.tank(t) as number) }));
  never(near, "6.9 °F under the curve is inside the band");
  assert.equal(near.p1["21:29"].reason, "the tank is within 8 °F of the curve in force (113 °F against 119.9 °F)");

  const rising = replay(build({ ...NO_LAG, tank: (t) => 105 + (6 * (t - CALL)) / 3600 }));
  never(rising, "11 °F under the curve but gaining: one pump is recovering it");
  assert.match(rising.p1["21:29"].reason, /^the tank is 11 °F below the curve in force but rose 2 °F in 20 min/);

  const slow = replay(build({ ...NO_LAG, tank: (t) => 110 - (6 * (t - CALL)) / 3600 }));
  never(slow, "falling 2 °F per 20 min is under the 3 °F bar");
  assert.match(slow.p1["21:29"].reason, /but fell only 2 °F in 20 min/);

  // the two thresholds, each side: a step down at 21:14 judged at 21:19 (both polls after the step)
  const step = (before: number, after: number) => at(build({ ...NO_LAG, tank: (t) => (t <= FALL ? before : after) }), "21:19").p1;
  assert.equal(step(120, TARGET - PH.ONE_PUMP_BELOW_F - 0.05).state, "tripped", "just past 8 °F under the curve");
  assert.equal(step(120, TARGET - PH.ONE_PUMP_BELOW_F + 0.05).state, "ok", "just inside it");
  assert.equal(step(110, 110 - PH.ONE_PUMP_FALL_F - 0.05).state, "tripped", "fell just over 3 °F");
  assert.equal(step(110, 110 - PH.ONE_PUMP_FALL_F + 0.05).state, "ok", "fell just under it");
}

// ── 5. The call itself: younger than 20 min, or its own pump not engaged ────────────────────────────────────────────────
{
  // the tank already falling when the call starts: nothing before the stage has been called for 20 min (20:54 → 21:14),
  // then two polls
  const early = replay(build({ ...NOV29, tank: (t) => (t <= et("20:40") ? 120 : Math.max(92, 120 - (39 * (t - et("20:40"))) / 3600)) }));
  assert.equal(early.p1["21:09"].reason, "stage 1 has been called for less than 20 min");
  assert.deepEqual(early.edges.slice(0, 1), [["21:19", "open", "pump1"]]);

  const unserved = replay(build({ ...NOV29, state: () => ({ online: true, state: "idle" }) }));
  never(unserved, "a called pump that is not running is stage_unserved's case");
  assert.equal(unserved.p1["21:29"].reason, "stage 1 is called but its pump reports idle, not heating (stage_unserved's case)");
}

// ── 6. Stale, gappy or unverifiable data → unknown: never opens, never closes ──────────────────────────────────────────
{
  const hole = { ...nov, tank: nov.tank.filter((x) => x.ts < et("21:14") || x.ts > et("21:20")) }; // the 21:14 and 21:19 polls lost
  const h = at(hole, "21:29").p1;
  assert.equal(h.state, "unknown", h.reason);
  assert.match(h.reason, /^not judged: the HBX readings do not cover the 20 min before 9:29.PM \(blind\)$/);
  assert.deepEqual(new PumpHealthWatch().step([h]), [], "a blind window never opens");

  const stale = at({ ...nov, tank: nov.tank.filter((x) => x.ts < et("21:20")) }, "21:29").p1; // SensorLinx stopped answering
  assert.equal(stale.state, "unknown"); assert.match(stale.reason, /newest HBX reading is 10 min old \(stale\)/);
  assert.equal(at({ ...nov, tank: [] }, "21:29").p1.state, "unknown", "no readings");
  assert.equal(at({ ...nov, tank: nov.tank.map((x) => ({ ...x, outdoor_f: null })) }, "21:29").p1.state, "unknown", "no outdoor → no curve output");
  assert.equal(at({ ...nov, tank: nov.tank.map((x) => ({ ...x, stages_called: null })) }, "21:29").p1.state, "unknown", "stage relays unknown");
  assert.equal(at({ ...nov, tank: nov.tank.map((x) => ({ ...x, stages_called: [x.stages_called![0]] })) }, "21:29").p1.state, "unknown", "no relay state for stage 2");
  const noTank = at({ ...nov, tank: nov.tank.map((x) => (x.ts > et("21:19") && x.ts < et("21:20") ? { ...x, tank_f: null } : x)) }, "21:29").p1;
  assert.equal(noTank.state, "unknown", "one poll without a tank reading is a gap");

  const noCurve = at(nov, "21:29", { curves: [] }).p1;
  assert.equal(noCurve.state, "unknown"); assert.match(noCurve.reason, /curve in force is not known at 9:29.PM/);
  assert.equal(at(nov, "21:29", { curves: [{ ts: et("21:27"), curve: CURVE }] }).p1.state, "unknown", "the curve at the poll before is not known");
  assert.equal(at(nov, "21:29", { curves: [{ ts: et("12:00"), curve: null }] }).p1.state, "unknown", "a config version with no readable curve");

  // the mirror: no reading of either pump at the poll
  const noLead = at({ ...nov, readings: { ...nov.readings, pump1: nov.readings.pump1.filter((r) => r.ts < et("21:25")) } }, "21:29").p1;
  assert.equal(noLead.state, "unknown"); assert.match(noLead.reason, /no mirror reading of its pump at 9:29.PM \(blind\)/);
  assert.equal(at({ ...nov, readings: {} }, "21:29").p1.state, "unknown", "no mirror readings at all");
  // pump2's readings lost 21:20–21:30: the 21:24 and 21:29 polls are blind, 21:34 is losing but follows a blind poll,
  // and the episode opens at 21:39 — two polls in a row that could both be judged
  const gap = replay({ ...nov, readings: { ...nov.readings, pump2: nov.readings.pump2.filter((r) => r.ts < et("21:20") || r.ts > et("21:30")) } });
  assert.equal(gap.p1["21:29"].state, "unknown");
  assert.match(gap.p1["21:29"].reason, /^not judged: no mirror reading of pump2 \(stage 2\) at 9:29.PM \(blind\)$/);
  assert.equal(gap.p1["21:34"].state, "unknown");
  assert.match(gap.p1["21:34"].reason, /^losing at 9:34.PM, but the poll before it is unknown \(not judged: no mirror reading of pump2/);
  assert.deepEqual(gap.edges.slice(0, 1), [["21:39", "open", "pump1"]]);
  assert.deepEqual([...evaluatedChecks([gap.p1["21:29"]])], [], "an unknown verdict judged nothing (the restore gate)");
  assert.deepEqual([...evaluatedChecks([gap.p1["21:39"], gap.p2["21:39"]])], ["one_pump_losing"]);

  // an open episode: blind data neither closes it nor re-opens it
  const w = new PumpHealthWatch({ pump1: "Heat Pump 1" });
  assert.equal(w.step([at(nov, "21:29").p1])[0].kind, "open");
  const held = { open: () => true };
  for (const blind of [at({ ...nov, tank: nov.tank.filter((x) => x.ts < et("21:30")) }, "21:44", held).p1, at(nov, "21:44", { ...held, curves: [] }).p1]) {
    assert.equal(blind.state, "unknown", blind.reason);
    assert.deepEqual(w.step([blind]), []);
  }
  assert.equal(w.isOpen("one_pump_losing", "pump1"), true);
}

// ── 7. Once open: closes on the second stage (case 1), the call ending, or the tank recovering — and on nothing else ───
{
  const ended = replay(build({ ...NO_LAG, called: (t) => [t >= CALL && t < et("21:45"), false] }));
  assert.deepEqual(ended.edges, [["21:29", "open", "pump1"], ["21:49", "close", "pump1"]]);
  assert.equal(ended.events[1].body, "stage 1 is not called");

  // falls to 100.5 °F by 21:39, then climbs 39 °F/h with stage 2 still not called
  const up = et("21:39");
  const rec = build({ ...NO_LAG, tank: (t) => (t <= FALL ? 120 : t <= up ? 120 - (39 * (t - FALL)) / 3600 : 100.5 + (39 * (t - up)) / 3600) });
  const recovered = replay(rec);
  assert.deepEqual(recovered.edges, [["21:29", "open", "pump1"], ["21:59", "close", "pump1"]], "open while it climbs back, closed inside 8 °F, no re-open");
  assert.equal(recovered.events[1].body, "the tank is back within 8 °F of the curve in force (113.5 °F against 119.9 °F)");
  // 21:49, climbing but still 12.9 °F down: an OPEN episode holds; the same poll would not open one
  assert.equal(recovered.p1["21:49"].state, "tripped");
  assert.equal(at(rec, "21:49").p1.state, "ok", at(rec, "21:49").p1.reason);

  // the tank bottoms out at 95 °F and sits there, 25 °F down, the second pump still idle: one episode, still open
  const flat = build({ ...NO_LAG, tank: (t) => Math.max(95, NOV29.tank(t) as number) });
  const bottomed = replay(flat);
  assert.deepEqual(bottomed.edges, [["21:29", "open", "pump1"]]);
  assert.equal(bottomed.w.isOpen("one_pump_losing", "pump1"), true);
  assert.equal(bottomed.p1["22:14"].metrics.below_f, 24.9);
  assert.match(at(flat, "22:14").p1.reason, /fell only 0 °F in 20 min/, "why it holds: a fall that stops is not a recovery");

  // a deliberate stop (#212) mid-episode closes it, as it closes stage_never_called
  const w = new PumpHealthWatch({ pump1: "Heat Pump 1" });
  w.step([at(nov, "21:29").p1]);
  const stop = at(nov, "21:44", { open: () => true, stopped: [{ pumpId: "pump2", label: "Heat Pump 2", since: et("21:40") }] }).p1;
  const c = w.step([stop]);
  assert.equal(c.length, 1); assert.equal(c[0].kind, "close"); assert.match(c[0].body, /deliberate stop \(#212\)/);
  // restore: a re-adopted episode is held and closed the same way, never re-opened
  const r = new PumpHealthWatch({ pump1: "Heat Pump 1" });
  r.restore([{ check: "one_pump_losing", pumpId: "pump1" }]);
  assert.deepEqual(r.step([at(nov, "21:44", { open: (id) => r.isOpen("one_pump_losing", id) }).p1]), [], "still losing → no second episode");
  assert.equal(r.step([at(nov, "22:04", { open: (id) => r.isOpen("one_pump_losing", id) }).p1])[0].kind, "close");
}

// ── 8. HBX rotation: stage 2 leads, pump1 idles → the episode is pump2's ────────────────────────────────────────────────
{
  const swap = build({ ...NOV29, called: (t) => [false, t >= CALL],
    state: (id, t) => ({ online: true, state: id === "pump2" && t >= CALL + 120 ? "heating" : "idle" }) });
  const r = replay(swap, { to: "21:44" });
  assert.deepEqual(r.edges, [["21:29", "open", "pump2"]]);
  assert.equal(r.events[0].title, "Heat Pump 2: heating alone and losing the tank while the other pump idles");
  assert.match(r.events[0].body, /^Heat Pump 2 is carrying stage 2 alone and losing: .* while pump1 \(stage 1\) is online and idle/);
  assert.equal(r.p1["21:29"].reason, "stage 1 is not called");
  // a one-stage map has no second pump to add; an empty map judges nothing
  assert.match(evaluateOnePumpLosing("1", "pump1", { "1": "pump1" }, nov.readings, nov.tank, curves, [], et("22:14") + 20).reason, /no other stage is mapped/);
  assert.deepEqual(onePumpLosingVerdicts({}, nov.readings, nov.tank, curves, [], et("22:14") + 20), []);
}

// ── 9. The CURVE IN FORCE at the poll, not an older curve ────────────────────────────────────────────────────────────────
{
  // a 139.9 °F soak curve lowered to the planner's at 18:00: the target at 21:29 is 119.9 °F, whatever was in force before
  const HOT = { dot: 26, wwsd: 125, dbt: 140, mbt: 138 };
  const afterSoak: CurveVersion[] = [{ ts: et("12:00"), curve: HOT }, { ts: et("18:00"), curve: CURVE }];
  assert.equal(at(nov, "21:29", { curves: afterSoak }).p1.metrics.target_f, 119.9);
  // the tank 6.9 °F under the curve in force is inside the band, though 26.9 °F under the old one
  const near = build({ ...NO_LAG, tank: (t) => Math.max(113, NOV29.tank(t) as number) });
  assert.equal(at(near, "21:29", { curves: afterSoak }).p1.state, "ok");
  assert.equal(at(near, "21:29", { curves: [{ ts: et("12:00"), curve: HOT }] }).p1.state, "tripped", "…and against a curve that IS in force it is judged");
}

console.log("pumphealth-onepump.test.ts: all assertions passed");
