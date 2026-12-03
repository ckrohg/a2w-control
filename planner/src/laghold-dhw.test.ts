/**
 * @purpose The lag hold's hot-water release (laghold.ts dhwDraw, fed by dhwflow.ts), on laghold.test.ts's fixture: the
 * 120/118 curve in force (119.9 °F at 30 °F outdoor), tracking 52 °C, hold 50 °C, stage 2 leading. Pins: a draw that is
 * active with the tank under the curve by ANY amount tracks both pumps — on one poll, with no 12 °F — and says so; with
 * the tank at or above the curve the hold stands as before (same decision and setpoint, a note in the reason); a null,
 * absent or not-active draw changes nothing at all, in any scenario; every earlier release keeps its own reason when a
 * draw is active too (the draw is checked last); and the draw NEVER turns a track into a hold or lowers a setpoint.
 * Then the poller's own verdict (dhwDrawActive) fed straight in: a 2-min shower releases, a sink and a stale sample do
 * not. Last, Phase B end to end (phaseb.ts runOnce over a fake store and hub): SHADOW sends exactly what it sends with
 * the lag hold off while /health.phase_b.lag_hold carries the release; LIVE raises the held pump to the tracking value
 * while the draw lasts and holds it again after.
 * Run with: npx tsx planner/src/laghold-dhw.test.ts
 */
import assert from "node:assert/strict";
import { decideLagHold, type LagHoldInput, type LagHoldPoll, type LagHoldPump, type LagHoldSignals } from "./laghold";
import { PhaseB, computeTracking } from "./phaseb";
import { NO_SAMPLE, applySample, dhwDrawActive, type DhwFlowState } from "./dhwflow";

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
/** stage 2 called alone since minute 10, HP2 heating, HP1 idle, tank 119 °F (0.9 °F under); judged 20 s after the minute-30 poll */
const base = (over: Partial<LagHoldInput> = {}): LagHoldInput => ({
  nowS: min(30) + 20, stageMap: MAP,
  polls: polls(0, 30, (m) => [false, m >= 10]),
  pumps: [pump("pump1", "idle"), pump("pump2", "heating")],
  pumpsBlind: null, losing: [], targetF: TARGET, trackC: TRACK_C, excursion: null, ...over,
});
/** the base case with the tank series replaced */
const tankAt = (f: (m: number) => number | null, over: Partial<LagHoldInput> = {}): LagHoldInput =>
  base({ polls: polls(0, 30, (m) => [false, m >= 10], f), ...over });
const decisions = (i: LagHoldInput) => Object.fromEntries(Object.entries(decideLagHold(i, IDS).pumps).map(([id, x]) => [id, x.decision]));
/** what dhwflow.ts hands over while a shower runs */
const DRAW = { active: true, reason: "hot water has been flowing for 3.5 min" };

// ── 1. a draw is active and the tank is under the curve by any amount ⇒ track ───────────────────────────────────────────
{
  assert.deepEqual(decisions(base()), { pump1: "hold", pump2: "track" }, "fixture: without a draw the lag pump is held");
  const d = decideLagHold(base({ dhwDraw: DRAW }), IDS);
  assert.equal(d.release, "released: hot water has been flowing for 3.5 min and the tank is 0.9 °F under target (119 °F against 119.9 °F)");
  assert.deepEqual(d.pumps, {
    pump1: { decision: "track", reason: d.release, would_send_c: 52 },
    pump2: { decision: "track", reason: d.release, would_send_c: 52 },
  });
  assert.deepEqual(d.lead, { stage: "2", pump: "pump2" }, "the lead is still named on the release");
  assert.equal(d.hold_c, null); assert.equal(d.track_c, 52); assert.equal(d.target_f, 119.9);
  // whichever stage leads
  const other = base({ polls: polls(0, 30, (m) => [m >= 10, false]), pumps: [pump("pump1", "heating"), pump("pump2", "idle")] });
  assert.deepEqual(decisions(other), { pump1: "track", pump2: "hold" });
  assert.deepEqual(decisions({ ...other, dhwDraw: DRAW }), { pump1: "track", pump2: "track" });
  // with both stages called and the lag pump held while called
  const both = base({ polls: polls(0, 30, (m) => [m >= 20, m >= 10]) });
  assert.deepEqual(decisions(both), { pump1: "hold", pump2: "track" });
  assert.deepEqual(decisions({ ...both, dhwDraw: DRAW }), { pump1: "track", pump2: "track" });

  // ONE poll is enough, and there is no 12 °F: the dip a zone call has to wait a second poll for releases at once
  const dip = (m: number) => (m >= 30 ? 107 : 119);
  assert.equal(decideLagHold(tankAt(dip), IDS).pumps.pump1.decision, "hold");
  assert.equal(decideLagHold(tankAt(dip, { dhwDraw: DRAW }), IDS).release,
    "released: hot water has been flowing for 3.5 min and the tank is 12.9 °F under target (107 °F against 119.9 °F)");
  // any deficit above zero
  assert.equal(decideLagHold(tankAt(() => 119.8, { dhwDraw: DRAW }), IDS).release,
    "released: hot water has been flowing for 3.5 min and the tank is 0.1 °F under target (119.8 °F against 119.9 °F)");
  assert.match(decideLagHold(tankAt(() => 119.88, { dhwDraw: DRAW }), IDS).release ?? "", /and the tank is less than 0\.1 °F under target/);
  // a reason that came through empty still reads
  assert.match(decideLagHold(base({ dhwDraw: { active: true, reason: "" } }), IDS).release ?? "", /^released: hot water is flowing and the tank is 0\.9 °F under target/);
}

// ── 2. a draw is active and the tank is at or above the curve ⇒ hold, as before ─────────────────────────────────────────
{
  for (const t of [119.9, 120, 125]) {
    const plain = decideLagHold(tankAt(() => t), IDS);
    const d = decideLagHold(tankAt(() => t, { dhwDraw: DRAW }), IDS);
    assert.equal(plain.pumps.pump1.decision, "hold", `fixture: held with the tank at ${t} °F`);
    assert.deepEqual({ ...d, pumps: null }, { ...plain, pumps: null }, `${t} °F: the same lead, target, hold and tracking setpoints, and no release`);
    assert.deepEqual(d.pumps.pump2, plain.pumps.pump2);
    assert.deepEqual([d.pumps.pump1.decision, d.pumps.pump1.would_send_c], ["hold", 50]);
    assert.equal(d.pumps.pump1.reason, `${plain.pumps.pump1.reason} Hot water is flowing, but the tank (${t} °F) is not under the curve in force: no release.`);
  }
}

// ── 3–5. every other scenario: no draw changes nothing; an earlier release keeps its reason; the draw never holds ───────
const SCENARIOS: Record<string, LagHoldInput> = {
  "held, 0.9 °F under": base(),
  "held, tank above the curve": tankAt(() => 125),
  "one deep poll": tankAt((m) => (m >= 30 ? 107 : 119)),
  "nothing to hold": base({ depthF: 4 }),
  "deep for two polls": tankAt((m) => (m >= 25 ? 107 : 119)),
  "an owner boost": base({ excursion: "an owner boost to 130 °F is active" }),
  "no stage called": base({ polls: polls(0, 30, () => [false, false]) }),
  "lead not known": base({ polls: polls(0, 30, (m) => [m >= 10, m >= 10]), pumps: [pump("pump1", "heating"), pump("pump2", "heating")] }),
  "lead fault": base({ pumps: [pump("pump1", "idle"), pump("pump2", "fault")] }),
  "lead offline": base({ pumps: [pump("pump1", "idle"), pump("pump2", "offline", { online: false })] }),
  "lead switched off": base({ pumps: [pump("pump1", "idle"), pump("pump2", "offline", { online: false, deliberate_stop: { since: min(5) } })] }),
  "lead stage episode": base({ pumps: [pump("pump1", "idle"), pump("pump2", "heating", { stageEpisode: true })] }),
  "lead not engaged": base({ pumps: [pump("pump1", "idle"), pump("pump2", "idle")] }),
  "one_pump_losing": base({ losing: ["pump2"] }),
  "stale HBX": base({ nowS: min(30) + 20 + 8 * 60 }),
  "no relays": base({ polls: [] }),
  "no tank": tankAt((m) => (m === 30 ? null : 119)),
  "curve unknown": base({ targetF: null }),
  "pumps blind": base({ pumps: null, pumpsBlind: "no hub state from this poll" }),
  "one stage mapped": base({ stageMap: { "1": "pump1" } }),
};
/** the scenarios the decision reaches the draw in: everything before it passed */
const REACHES_THE_DRAW = new Set(["held, 0.9 °F under", "held, tank above the curve", "one deep poll", "nothing to hold"]);
{
  for (const [name, sc] of Object.entries(SCENARIOS)) {
    const without = decideLagHold(sc, IDS);
    // 3. null, absent and not-active are the same as no signal at all, reason text included
    assert.deepEqual(decideLagHold({ ...sc, dhwDraw: null }, IDS), without, `${name}: a null draw changes nothing`);
    assert.deepEqual(decideLagHold({ ...sc, dhwDraw: undefined }, IDS), without, `${name}: an absent draw changes nothing`);
    for (const reason of ["no hot water is flowing", "hot water has been flowing for 1.5 min, under the 2 min that makes it a draw",
      "the newest hot-water flow sample is 240 s old, over 90 s: stale (unknown ⇒ not active)", "the hot-water monitor is not connected (unknown ⇒ not active)"]) {
      assert.deepEqual(decideLagHold({ ...sc, dhwDraw: { active: false, reason } }, IDS), without, `${name}: "${reason}" changes nothing`);
    }
    const withDraw = decideLagHold({ ...sc, dhwDraw: DRAW }, IDS);
    // 4. the draw is checked last: whatever released before it still does, for its own reason
    if (!REACHES_THE_DRAW.has(name)) {
      assert.deepEqual(withDraw, without, `${name}: decided before the draw is read`);
      assert.ok(Object.values(without.pumps).every((x) => x.decision === "track"), `${name}: fixture — an earlier release`);
    }
    // 5. it only ever releases: never a hold where there was none, never a lower setpoint
    for (const id of IDS) {
      if (without.pumps[id].decision === "track") assert.equal(withDraw.pumps[id].decision, "track", `${name}: the draw never holds ${id}`);
      assert.ok(withDraw.pumps[id].would_send_c >= without.pumps[id].would_send_c, `${name}: the draw never lowers ${id}'s setpoint`);
    }
  }
  // the existing reasons, unchanged with a draw active
  assert.equal(decideLagHold({ ...SCENARIOS["deep for two polls"], dhwDraw: DRAW }, IDS).release,
    "released: the tank has been at least 12 °F under the curve in force for 2 polls (107 °F against 119.9 °F)");
  assert.equal(decideLagHold({ ...SCENARIOS["one_pump_losing"], dhwDraw: DRAW }, IDS).release, "released: one_pump_losing is open for the lead pump Heat Pump 2");
  assert.equal(decideLagHold({ ...SCENARIOS["no tank"], dhwDraw: DRAW }, IDS).release, "the newest HBX reading has no tank temperature (unknown ⇒ track)");
  // where both would track anyway, the draw is the reason given
  assert.match(decideLagHold(base({ depthF: 4 }), IDS).release ?? "", /^nothing to hold/);
  assert.match(decideLagHold(base({ depthF: 4, dhwDraw: DRAW }), IDS).release ?? "", /^released: hot water has been flowing for 3\.5 min/);
}

// ── 6. the poller's own verdict, fed straight in: a shower releases, a sink and a stale sample do not ───────────────────
{
  const t0 = Date.parse("2026-12-03T20:26:00-05:00");
  const cfg = { pollSeconds: 30, minMinutes: 2 };
  /** not flowing at t0, then flowing on every 30-s sample up to `lastSec` */
  const seen = (lastSec: number): DhwFlowState => {
    let st = applySample(NO_SAMPLE, { flowing: false, connected: true }, t0, cfg.pollSeconds);
    for (let s = 30; s <= lastSec; s += 30) st = applySample(st, { flowing: true, connected: true }, t0 + s * 1000, cfg.pollSeconds);
    return st;
  };
  const held = decideLagHold(base(), IDS);
  const shower = dhwDrawActive(seen(150), t0 + 150_000, cfg);
  assert.equal(shower.active, true);
  assert.equal(decideLagHold(base({ dhwDraw: shower }), IDS).release,
    "released: hot water has been flowing for 2 min and the tank is 0.9 °F under target (119 °F against 119.9 °F)");
  const sink = dhwDrawActive(seen(60), t0 + 60_000, cfg);
  assert.equal(sink.active, false);
  assert.deepEqual(decideLagHold(base({ dhwDraw: sink }), IDS), held, "30 s of flow is a sink: held as before");
  const stale = dhwDrawActive(seen(150), t0 + 150_000 + 91_000, cfg);
  assert.equal(stale.active, false);
  assert.deepEqual(decideLagHold(base({ dhwDraw: stale }), IDS), held, "a sample past 3 poll intervals says nothing: held as before");
  assert.deepEqual(decideLagHold(base({ dhwDraw: dhwDrawActive(NO_SAMPLE, t0, cfg) }), IDS), held, "no sample yet: held as before");
}

// ── 7. Phase B end to end: shadow sends what it always sends; live tracks the lag pump while the draw lasts ─────────────
const CURVE = { dot: 26, wwsd: 125, dbt: 120, mbt: 118 };   // 119.9 °F at 30 °F outdoor: the curve in force
const hourAgo = () => new Date(Date.now() - 3_600_000).toISOString();
const floorBlock = () => ({ ts: hourAgo(), tank_target_f: 120, outdoor_f: 30, reason: "DHW window floor" });
const TRACK = 52, HOLD = 50;

/** stage 2 called alone for the last 20 min, HP2 heating, HP1 idle, tank `tankF` (118 = 1.9 °F under the curve) */
function signals(over: Partial<LagHoldSignals> = {}, tankF = 118): LagHoldSignals {
  const nowS = Date.now() / 1000;
  const ps: LagHoldPoll[] = [];
  for (let m = 30; m >= 0; m -= 5) ps.push({ ts: nowS - m * 60 - 5, tank_f: tankF, stages_called: [false, m <= 20] });
  return {
    stageMap: MAP, polls: ps,
    pumps: [{ id: "pump1", name: "Heat Pump 1", online: true, state: "idle" }, { id: "pump2", name: "Heat Pump 2", online: true, state: "heating" }],
    pumpsBlind: null, losing: [], ...over,
  };
}

function harness(mode: "shadow" | "live" | null) {
  const sends: { pump: string; c: number; lease: number; source: string }[] = [];
  const logs: { pumpId: string; mode: string; valueC: number | null; result: string }[] = [];
  const st = { signals: () => signals() };
  const store = {
    getLatestSlx: async () => ({ ts: new Date(), targetF: 120, outdoorF: 30, tankF: 118 }),
    recentPlans: async () => [{ computedAt: new Date(), plan: [floorBlock()] }],
    insertPhaseBLog: async (l: (typeof logs)[number]) => { logs.push(l); },
    latestConfig: async () => CURVE,
    getRecentSeries: async () => [],
    activeBoost: async () => null,
  } as any;
  const hub = {
    sendSetpoint: async (p: string, c: number, lease: number, source: string) => { sends.push({ pump: p, c, lease, source }); return { ok: true, detail: `acked ${c}°C` }; },
    getState: async () => ({ pi_connected: true, ts: Date.now() / 1000, pumps: [] }),
  } as any;
  const pb = new PhaseB(store, hub, ["pump1", "pump2"], false, (async () => true) as any, false, async () => true,
    mode ? { mode, depthF: 8, signals: async () => st.signals() } : null);
  /** one cycle; returns what it sent, as [pump, °C] */
  const cycle = async (): Promise<[string, number][]> => { const n = sends.length; await pb.runOnce(); return sends.slice(n).map((s) => [s.pump, s.c]); };
  const status = () => pb.lagHoldStatus() as Record<string, any>;
  return { pb, sends, logs, st, cycle, status };
}
const BOTH_TRACK: [string, number][] = [["pump1", TRACK], ["pump2", TRACK]];
const DHW_RELEASE = /^released: hot water has been flowing for 3\.5 min and the tank is 1\.9 °F under target \(118 °F against 119\.9 °F\)$/;

(async () => {
  // SHADOW: a draw changes the record, never what is sent
  {
    const off = harness(null), sh = harness("shadow");
    sh.st.signals = () => signals({ dhwDraw: DRAW });
    for (let k = 0; k < 2; k++) { await off.cycle(); await sh.cycle(); }
    assert.deepEqual(sh.sends, off.sends, "the same pumps, values, lease and source as with the lag hold off");
    assert.deepEqual(sh.pb.lastResults, off.pb.lastResults);
    assert.deepEqual(sh.logs, off.logs);
    const s = sh.status();
    assert.equal(s.mode, "shadow");
    assert.match(s.release, DHW_RELEASE);
    assert.deepEqual(s.lead, { stage: "2", pump: "pump2" });
    assert.deepEqual([s.pumps.pump1.decision, s.pumps.pump1.would_send_c, s.pumps.pump1.sent_c], ["track", TRACK, TRACK]);
    assert.equal(s.pumps.pump1.reason, s.release);
    assert.deepEqual(s.holding, []);
    // the draw ends: the would-be hold is back on the record, and still nothing differs on the wire
    sh.st.signals = () => signals();
    assert.deepEqual(await sh.cycle(), BOTH_TRACK);
    assert.equal(sh.status().release, null);
    assert.deepEqual([sh.status().pumps.pump1.decision, sh.status().pumps.pump1.would_send_c, sh.status().pumps.pump1.sent_c], ["hold", HOLD, TRACK]);
    assert.deepEqual(sh.pb.liveHolds(), {});
  }

  // LIVE: held → a shower starts with the tank under the curve → both track → the shower ends → held again
  {
    const h = harness("live");
    assert.deepEqual(await h.cycle(), [["pump1", HOLD], ["pump2", TRACK]]);
    assert.deepEqual(h.pb.liveHolds(), { pump1: HOLD });
    h.st.signals = () => signals({ dhwDraw: DRAW });
    assert.deepEqual(await h.cycle(), BOTH_TRACK, "the release is the next cycle's ordinary tracking write");
    assert.ok(h.sends.every((s) => s.lease === 90 && s.source === "phase-b"));
    assert.deepEqual(h.pb.liveHolds(), {});
    assert.match(h.status().release, DHW_RELEASE);
    // still flowing, but the tank is back above the curve: nothing to recover, so the lag pump is held again
    h.st.signals = () => signals({ dhwDraw: DRAW }, 121);
    assert.deepEqual(await h.cycle(), [["pump1", HOLD], ["pump2", TRACK]]);
    assert.match(h.status().pumps.pump1.reason, /Hot water is flowing, but the tank \(121 °F\) is not under the curve in force: no release\.$/);
    assert.deepEqual(h.pb.liveHolds(), { pump1: HOLD });
    // under the curve again while it flows: released again
    h.st.signals = () => signals({ dhwDraw: DRAW });
    assert.deepEqual(await h.cycle(), BOTH_TRACK);
    // the poller goes stale or dormant mid-shower: the existing rules decide, exactly as without the signal
    h.st.signals = () => signals({ dhwDraw: { active: false, reason: "the newest hot-water flow sample is 240 s old, over 90 s: stale (unknown ⇒ not active)" } });
    assert.deepEqual(await h.cycle(), [["pump1", HOLD], ["pump2", TRACK]]);
    h.st.signals = () => signals({ dhwDraw: null });
    assert.deepEqual(await h.cycle(), [["pump1", HOLD], ["pump2", TRACK]]);
    assert.equal(h.status().release, null);
  }

  console.log("laghold-dhw.test.ts: all assertions passed");
})().catch((e) => { console.error(e); process.exit(1); });
