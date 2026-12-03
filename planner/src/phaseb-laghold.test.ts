/**
 * @purpose Phase B with the LAG HOLD wired in (phaseb.ts + laghold.ts), runOnce end to end over a fake store and hub.
 * Pins: SHADOW never changes what is sent — the same sends, lease and result strings as with the lag hold off — while
 * /health.phase_b.lag_hold carries the would-be hold per pump; LIVE sends the hold value to the held pump and the
 * tracking value to the lead, on the same lease; every release is the next cycle's tracking write (lead fault, an owner
 * boost active or arming, an identification probe, a pre-boost or sanitize block in force, stale or unreadable
 * signals, the deep deficit, stuck_under with its two knobs on /health); a cycle that cannot run (no fresh HBX target, a failed poll) raises a held pump back to the last tracking
 * value; liveHolds() — what the stage watch, the backup gate and I1 excuse — lists a pump only while its hold was
 * acked, is still decided and is fresh, and never in shadow, dry-run or without the writer lease.
 * Run with: npx tsx planner/src/phaseb-laghold.test.ts
 */
import assert from "node:assert/strict";
import { PhaseB, excursionInForce } from "./phaseb";
import { LH, type LagHoldSignals } from "./laghold";

const CURVE = { dot: 26, wwsd: 125, dbt: 120, mbt: 118 };   // 119.9 °F at 30 °F outdoor: the curve in force
const MAP = { "1": "pump1", "2": "pump2" };
const hourAgo = () => new Date(Date.now() - 3_600_000).toISOString();
const floorBlock = () => ({ ts: hourAgo(), tank_target_f: 120, outdoor_f: 30, reason: "DHW window floor" });
const TRACK = 52, HOLD = 50; // 120 + 5 °F → 52 °C; 119.9 − 8 + 9 °F → 50 °C

/** stage 2 called alone for the last 20 min, HP2 heating, HP1 idle, tank 1.9 °F under the curve */
function signals(over: Partial<LagHoldSignals> = {}, ageS = 5): LagHoldSignals {
  const nowS = Date.now() / 1000;
  const polls = [];
  for (let m = 30; m >= 0; m -= 5) polls.push({ ts: nowS - m * 60 - ageS, tank_f: 118, stages_called: [false, m <= 20] });
  return {
    stageMap: MAP, polls,
    pumps: [{ id: "pump1", name: "Heat Pump 1", online: true, state: "idle" }, { id: "pump2", name: "Heat Pump 2", online: true, state: "heating" }],
    pumpsBlind: null, losing: [], ...over,
  };
}

function harness(mode: "shadow" | "live" | null, dryRun = false, knobs: { stuckUnderF?: number; stuckUnderMin?: number } = {}) {
  const sends: { pump: string; c: number; lease: number; source: string }[] = [];
  const logs: { pumpId: string; mode: string; valueC: number | null; result: string }[] = [];
  const st = {
    slxAgeMs: 0, plan: [floorBlock()] as any[], boost: null as { targetF: number; restoreAt: Date } | null,
    signals: () => signals(), signalReads: 0, sendOk: {} as Record<string, boolean>, canWrite: true,
  };
  const store = {
    getLatestSlx: async () => ({ ts: new Date(Date.now() - st.slxAgeMs), targetF: 120, outdoorF: 30, tankF: 118 }),
    recentPlans: async () => [{ computedAt: new Date(), plan: st.plan }],
    insertPhaseBLog: async (l: (typeof logs)[number]) => { logs.push(l); },
    latestConfig: async () => CURVE,
    getRecentSeries: async () => [],
    activeBoost: async () => st.boost,
  } as any;
  const hub = {
    sendSetpoint: async (pump: string, c: number, lease: number, source: string) => {
      sends.push({ pump, c, lease, source });
      return st.sendOk[pump] === false ? { ok: false, detail: "no Pi connected" } : { ok: true, detail: `acked ${c}°C` };
    },
    getState: async () => ({ pi_connected: true, ts: Date.now() / 1000, pumps: [] }),
  } as any;
  const pb = new PhaseB(store, hub, ["pump1", "pump2"], dryRun, (async () => true) as any, false, async () => st.canWrite,
    mode ? { mode, depthF: 8, ...knobs, signals: async () => { st.signalReads++; return st.signals(); } } : null);
  /** one cycle; returns what it sent, as [pump, °C] */
  const cycle = async (): Promise<[string, number][]> => { const n = sends.length; await pb.runOnce(); return sends.slice(n).map((s) => [s.pump, s.c]); };
  const status = () => pb.lagHoldStatus() as Record<string, any>;
  return { pb, sends, logs, st, cycle, status };
}
const BOTH_TRACK: [string, number][] = [["pump1", TRACK], ["pump2", TRACK]];

(async () => {
  // ── 1. SHADOW never changes what is sent: identical to the lag hold off, cycle after cycle ─────────────────────────
  {
    const off = harness(null), sh = harness("shadow");
    for (let k = 0; k < 3; k++) { await off.cycle(); await sh.cycle(); }
    assert.deepEqual(sh.sends, off.sends, "the same pumps, values, lease and source as with the lag hold off");
    assert.deepEqual(sh.sends.slice(0, 2).map((s) => [s.pump, s.c, s.lease, s.source]), [["pump1", TRACK, 90, "phase-b"], ["pump2", TRACK, 90, "phase-b"]]);
    assert.deepEqual(sh.pb.lastResults, off.pb.lastResults, "…and the same result strings (drift-check [2a] reads them)");
    assert.deepEqual(sh.logs, off.logs, "…and the same phase_b_log rows");
    assert.equal(off.pb.lagHoldStatus(), null, "off: nothing is decided");
    assert.deepEqual(off.pb.liveHolds(), {});
    // the would-be hold is on /health.phase_b.lag_hold
    const s = sh.status();
    assert.equal(s.mode, "shadow"); assert.equal(s.depth_f, 8); assert.equal(s.restart_diff_f, 9); assert.equal(s.deep_deficit_f, 12);
    assert.deepEqual([s.stuck_under_f, s.stuck_under_min, s.poll_window_min], [3, 20, 180], "the stuck-under release and the poll window, at laghold.ts's defaults");
    assert.deepEqual(s.lead, { stage: "2", pump: "pump2" });
    assert.equal(s.target_f, 119.9); assert.equal(s.track_c, TRACK); assert.equal(s.hold_c, HOLD); assert.equal(s.release, null);
    assert.equal(s.pumps.pump1.decision, "hold"); assert.equal(s.pumps.pump1.would_send_c, HOLD);
    assert.equal(s.pumps.pump1.sent_c, TRACK, "what was actually sent: the tracking value");
    assert.match(s.pumps.pump1.reason, /^stage 1 is not the lead \(stage 2: Heat Pump 2, heating\): held at 50 °C/);
    assert.deepEqual([s.pumps.pump2.decision, s.pumps.pump2.would_send_c, s.pumps.pump2.sent_c], ["track", TRACK, TRACK]);
    assert.deepEqual(s.holding, [], "shadow holds nothing");
    assert.deepEqual(sh.pb.liveHolds(), {}, "…so the alarms and I1 excuse nothing");
    assert.equal(s.changes_24h, 1, "one would-be change: pump1 track → hold (a steady hold is not re-counted)");
    assert.equal(sh.st.signalReads, 3);
    // a would-be release changes nothing either
    sh.st.signals = () => signals({ losing: ["pump2"] });
    assert.deepEqual(await sh.cycle(), BOTH_TRACK);
    assert.match(sh.status().release, /^released: one_pump_losing is open for the lead pump Heat Pump 2$/);
    assert.equal(sh.status().changes_24h, 2);
    // shadow in dry-run: the DRY-RUN line still names the tracking value
    const dry = harness("shadow", true);
    assert.deepEqual(await dry.cycle(), []);
    assert.match(dry.pb.lastResults.pump1, /^DRY-RUN would send 52°C — track: HBX target 120\.0°F/);
    assert.equal(dry.status().pumps.pump1.would_send_c, HOLD); assert.equal(dry.status().pumps.pump1.sent_c, null);
    // a cycle that cannot run sends nothing in shadow
    sh.st.slxAgeMs = 20 * 60_000;
    assert.deepEqual(await sh.cycle(), []);
    const n = sh.sends.length;
    await sh.pb.releaseLagHolds("the poll failed");
    assert.equal(sh.sends.length, n, "releaseLagHolds is a no-op in shadow");
  }

  // ── 2. LIVE: the held pump gets the hold value, the lead the tracking value, both on the 90-min lease ─────────────────
  {
    const h = harness("live");
    assert.deepEqual(await h.cycle(), [["pump1", HOLD], ["pump2", TRACK]]);
    assert.ok(h.sends.every((s) => s.lease === 90 && s.source === "phase-b"), "the hold rides the same lease: a dead planner lets the Pi revert it");
    assert.match(h.pb.lastResults.pump1, /^ok 50°C \(lease 90m requested\)$/, "the result string keeps its shape (drift-check [2a])");
    assert.match(h.pb.lastResults.pump2, /^ok 52°C \(lease /);
    assert.deepEqual(h.logs.map((l) => [l.pumpId, l.mode, l.valueC, l.result]), [["pump1", "active", HOLD, "sent"], ["pump2", "active", TRACK, "sent"]]);
    assert.deepEqual(h.pb.liveHolds(), { pump1: HOLD });
    assert.deepEqual(h.status().holding, ["pump1"]);
    assert.equal(h.status().pumps.pump1.sent_c, HOLD);
    // the hold is renewed like any setpoint (same value = a lease refresh on the Pi)
    assert.deepEqual(await h.cycle(), [["pump1", HOLD], ["pump2", TRACK]]);
    assert.equal(h.status().changes_24h, 1);
    // a hold is "in force" only while the cycle that decided it is recent
    assert.deepEqual(h.pb.liveHolds(Date.now() + LH.FRESH_MS + 1000), {}, "a Phase B that stopped running holds nothing for the alarms");
    assert.deepEqual(h.pb.liveHolds(Date.now() + LH.FRESH_MS - 60_000), { pump1: HOLD });

    // release: the lead pump faults → the next cycle is an ordinary tracking write to both
    h.st.signals = () => signals({ pumps: [{ id: "pump1", online: true, state: "idle" }, { id: "pump2", name: "Heat Pump 2", online: true, state: "fault" }] });
    assert.deepEqual(await h.cycle(), BOTH_TRACK);
    assert.deepEqual(h.pb.liveHolds(), {});
    assert.match(h.status().release, /^released: the lead pump Heat Pump 2 reports a fault$/);
    assert.equal(h.status().changes_24h, 2);
    // …and held again once the lead is healthy and engaged
    h.st.signals = () => signals();
    assert.deepEqual(await h.cycle(), [["pump1", HOLD], ["pump2", TRACK]]);

    // rotation: stage 1 leads the next call → pump2 is the one held
    h.st.signals = () => {
      const s = signals({ pumps: [{ id: "pump1", name: "Heat Pump 1", online: true, state: "heating" }, { id: "pump2", online: true, state: "idle" }] });
      return { ...s, polls: s.polls.map((p) => ({ ...p, stages_called: [p.stages_called![1], false] })) };
    };
    assert.deepEqual(await h.cycle(), [["pump1", TRACK], ["pump2", HOLD]]);
    assert.deepEqual(h.pb.liveHolds(), { pump2: HOLD });
  }

  // ── 3. LIVE releases: boost (active, arming), probe, pre-boost and sanitize blocks, stale and unreadable signals ───────
  {
    const h = harness("live");
    const held = async () => { assert.deepEqual(await h.cycle(), [["pump1", HOLD], ["pump2", TRACK]]); assert.deepEqual(h.pb.liveHolds(), { pump1: HOLD }); };
    const released = async (c: number, why: RegExp) => {
      const reads = h.st.signalReads;
      assert.deepEqual(await h.cycle(), [["pump1", c], ["pump2", c]]);
      assert.deepEqual(h.pb.liveHolds(), {});
      assert.match(h.status().release, why);
      return h.st.signalReads - reads;
    };
    await held();
    // an owner boost that is active (hbx_boosts): Phase B's lead is unchanged here, the hold is released
    h.st.boost = { targetF: 130, restoreAt: new Date(Date.now() + 1_800_000) };
    assert.equal(await released(TRACK, /^released: an owner boost to 130 °F is active$/), 0, "decided without reading the signals");
    h.st.boost = null; await held();
    // a dashboard boost arming (#231): led in the max, and the hold released, so every pump comes up to cover it
    h.pb.setPendingBoost(128);
    await released(57, /^released: a dashboard boost to 128 °F is arming$/);
    h.pb.setPendingBoost(null); await held();
    // an identification up-probe
    h.pb.setProbeTarget(126);
    await released(55, /^released: an identification probe to 126 °F is being led$/);
    h.pb.setProbeTarget(null); await held();
    // the DHW pre-boost block in force, by flag and by the legacy reason; the sanitize soak
    h.st.plan = [{ ts: hourAgo(), tank_target_f: 129, outdoor_f: 30, boost: true, reason: "pre-boost to 129°F for 08:00 window" }];
    await released(57, /^released: the plan block in force is an excursion \(pre-boost to 129°F for 08:00 window\)$/);
    h.st.plan = [floorBlock()]; await held();
    h.st.plan = [{ ts: hourAgo(), tank_target_f: 140, outdoor_f: 30, sani: true, reason: "daily sanitize to 140°F = 60°C (I8 pasteurization, warmest hour)" }];
    await released(63, /^released: the plan block in force is an excursion \(daily sanitize to 140°F/);
    h.st.plan = [floorBlock()]; await held();
    // an excursion AHEAD is not released early, as it is not led early (planLeadF (c))
    h.st.plan = [floorBlock(), { ts: new Date(Date.now() + 1_800_000).toISOString(), tank_target_f: 140, sani: true, reason: "daily sanitize to 140°F" }];
    await held();
    h.st.plan = [floorBlock()];
    // stale HBX polls, unverifiable pump states, signals that cannot be read at all: unknown ⇒ track
    h.st.signals = () => signals({}, 8 * 60);
    await released(TRACK, /^the newest HBX reading is 8 min old: stale \(unknown ⇒ track\)$/);
    h.st.signals = () => signals(); await held();
    h.st.signals = () => signals({ pumps: null, pumpsBlind: "no hub state from this poll" });
    await released(TRACK, /^the pump states cannot be verified: no hub state from this poll \(unknown ⇒ track\)$/);
    h.st.signals = () => signals(); await held();
    h.st.signals = () => { throw new Error("db down"); };
    await released(TRACK, /^the lag-hold signals could not be read: db down \(unknown ⇒ track\)$/);
    h.st.signals = () => signals(); await held();
    // the deep deficit, two polls in a row
    h.st.signals = () => { const s = signals(); return { ...s, polls: s.polls.map((p, k) => (k >= s.polls.length - 2 ? { ...p, tank_f: 107 } : p)) }; };
    await released(TRACK, /^released: the tank has been at least 12 °F under the curve in force for 2 polls/);
    // …and one poll of it is not a release
    h.st.signals = () => { const s = signals(); return { ...s, polls: s.polls.map((p, k) => (k === s.polls.length - 1 ? { ...p, tank_f: 107 } : p)) }; };
    await held();
    // stuck under: 4.9 °F under the curve at every poll of the call's 20 min — never deep, never the pump's own start
    const sat = (tankF: number, lastMin = 20) => () => { const s = signals(); const n = s.polls.length; return { ...s, polls: s.polls.map((p, k) => (k >= n - 1 - lastMin / 5 ? { ...p, tank_f: tankF } : p)) }; };
    h.st.signals = sat(115);
    await released(TRACK, /^released: stuck_under — the tank has been more than 3 °F under the curve in force for 20 min of this call \(115 °F against 119\.9 °F\)$/);
    assert.equal(h.status().pumps.pump1.reason, h.status().release);
    // … 15 min of it is not, and the hold says how far the clock has run
    h.st.signals = sat(115, 15);
    await held();
    assert.match(h.status().pumps.pump1.reason, / The tank has been more than 3 °F under the curve for 15 of the 20 min that release the hold\.$/);
    h.st.signals = () => signals();

    // the two knobs reach the decision and /health (index.ts hands them over from LAG_HOLD_STUCK_UNDER_F / _MIN)
    const tuned = harness("live", false, { stuckUnderF: 6, stuckUnderMin: 15 });
    tuned.st.signals = sat(115);
    assert.deepEqual(await tuned.cycle(), [["pump1", HOLD], ["pump2", TRACK]], "4.9 °F under is not more than 6");
    assert.deepEqual([tuned.status().stuck_under_f, tuned.status().stuck_under_min], [6, 15]);
    tuned.st.signals = sat(113.5, 15);
    assert.deepEqual(await tuned.cycle(), BOTH_TRACK);
    assert.match(tuned.status().release, /^released: stuck_under — the tank has been more than 6 °F under the curve in force for 15 min of this call/);
    // shadow records the same release and sends what it always sends
    const sh = harness("shadow");
    sh.st.signals = sat(115);
    assert.deepEqual(await sh.cycle(), BOTH_TRACK);
    assert.match(sh.status().release, /^released: stuck_under — /);
    assert.deepEqual([sh.status().pumps.pump1.decision, sh.status().pumps.pump1.would_send_c, sh.status().pumps.pump1.sent_c], ["track", TRACK, TRACK]);

    // pure: the block in force decides, by flag or by reason; a plain hour and an empty plan are not excursions
    const now = Date.now();
    assert.equal(excursionInForce([floorBlock()], now), null);
    assert.equal(excursionInForce([], now), null); assert.equal(excursionInForce(null, now), null);
    assert.match(excursionInForce([{ ts: hourAgo(), tank_target_f: 128, bank: true, reason: "x" }], now) ?? "", /^the plan block in force is an excursion \(x\)$/);
    assert.match(excursionInForce([{ ts: hourAgo(), tank_target_f: 135, storm: true }], now) ?? "", /excursion \(flagged\)/);
    assert.match(excursionInForce([{ ts: hourAgo(), tank_target_f: 129, reason: "pre-boost to 129°F for 08:00 window" }], now) ?? "", /pre-boost/);
  }

  // ── 4. LIVE: a release that fails, a cycle that cannot run, dry-run, no writer lease ─────────────────────────────────
  {
    // the tracking write that releases the hold fails: the pump is no longer excused, and the next cycle sends it again
    const h = harness("live");
    await h.cycle();
    h.st.signals = () => signals({ losing: ["pump2"] });
    h.st.sendOk.pump1 = false;
    assert.deepEqual(await h.cycle(), BOTH_TRACK, "the release was attempted");
    assert.match(h.pb.lastResults.pump1, /^failed: no Pi connected$/);
    assert.deepEqual(h.pb.liveHolds(), {}, "decided `track`: the alarms count the pump from now, whatever its setpoint still is");
    assert.equal(h.status().pumps.pump1.sent_c, null);
    h.st.sendOk.pump1 = true;
    assert.deepEqual(await h.cycle(), BOTH_TRACK);

    // a hold whose send fails was never in force
    const f = harness("live");
    f.st.sendOk.pump1 = false;
    assert.deepEqual(await f.cycle(), [["pump1", HOLD], ["pump2", TRACK]]);
    assert.deepEqual(f.pb.liveHolds(), {});
    assert.equal(f.status().pumps.pump1.decision, "hold"); assert.equal(f.status().pumps.pump1.sent_c, null);

    // no fresh HBX target: the cycle is skipped, and the held pump goes back to the last tracking value
    const s = harness("live");
    await s.cycle();
    assert.deepEqual(s.pb.liveHolds(), { pump1: HOLD });
    s.st.slxAgeMs = 20 * 60_000;
    assert.deepEqual(await s.cycle(), [["pump1", TRACK]], "only the held pump is written: the lead still holds this value under its own lease");
    assert.equal(s.sends.at(-1)!.lease, 90);
    assert.equal(s.pb.lastResults._skip, "no fresh HBX target — not tracking on stale data");
    assert.deepEqual(s.pb.liveHolds(), {});
    assert.match(s.status().release, /^released: no fresh HBX target \(unknown ⇒ track\)$/);
    assert.deepEqual(await s.cycle(), [], "nothing is held any more: a skipped cycle sends nothing, as before");

    // a failed poll runs no cycle at all: index.ts calls releaseLagHolds itself
    const p = harness("live");
    await p.cycle();
    let n = p.sends.length;
    await p.pb.releaseLagHolds("the poll failed");
    assert.deepEqual(p.sends.slice(n).map((x) => [x.pump, x.c, x.lease]), [["pump1", TRACK, 90]]);
    assert.deepEqual(p.logs.at(-1), { pumpId: "pump1", mode: "active", valueC: TRACK, result: "sent" });
    assert.deepEqual(p.pb.liveHolds(), {});
    n = p.sends.length;
    await p.pb.releaseLagHolds("the poll failed");
    assert.equal(p.sends.length, n, "once released there is nothing to send");
    // a release that fails is retried on the next such cycle; without the writer lease nothing is sent at all
    const r = harness("live");
    await r.cycle();
    r.st.sendOk.pump1 = false;
    await r.pb.releaseLagHolds("the poll failed");
    r.st.sendOk.pump1 = true; r.st.canWrite = false;
    n = r.sends.length;
    await r.pb.releaseLagHolds("the poll failed");
    assert.equal(r.sends.length, n, "not this planner's turn: no write");
    r.st.canWrite = true;
    await r.pb.releaseLagHolds("the poll failed");
    assert.deepEqual(r.sends.slice(n).map((x) => [x.pump, x.c]), [["pump1", TRACK]]);

    // dry-run (the dashboard's Off switch): nothing is sent, the line shows what live would send, and nothing is "held"
    const d = harness("live");
    await d.cycle();
    d.pb.setDryRun(true);
    assert.deepEqual(await d.cycle(), []);
    assert.match(d.pb.lastResults.pump1, /^DRY-RUN would send 50°C — lag hold: stage 1 is not the lead/);
    assert.match(d.pb.lastResults.pump2, /^DRY-RUN would send 52°C — track: /);
    assert.deepEqual(d.pb.liveHolds(), {}, "a dry-run cycle manages no hold");
    n = d.sends.length;
    await d.pb.releaseLagHolds("the poll failed");
    assert.equal(d.sends.length, n);
    // the writer lease not held: skipped, and nothing is "held" by this process
    const w = harness("live");
    await w.cycle();
    w.st.canWrite = false;
    assert.deepEqual(await w.cycle(), []);
    assert.match(w.pb.lastResults.pump1, /^skipped 50°C — writer lease not held/);
    assert.deepEqual(w.pb.liveHolds(), {});
  }

  console.log("phaseb-laghold.test.ts: all assertions passed");
})().catch((e) => { console.error(e); process.exit(1); });
