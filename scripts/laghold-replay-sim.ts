/**
 * @purpose Pure core of scripts/laghold-replay.ts: replay the LAG HOLD (planner/src/laghold.ts decideLagHold) over a
 * stored HBX series for a HYPOTHETICAL HBX lagT, and format the report. No I/O, no clock, no npm dependency: the CLI
 * reads a LOCAL restore and feeds this; scripts/laghold-replay-sim.test.ts checks it on hand-built series.
 *
 * Every slx_readings row is one planner poll, in index.ts's order: the stage watch is stepped on the REAL relays and
 * the mirror's pump states (as backup-gate-replay.ts does), decideLagHold then decides on the last pollWindowMin of
 * polls (laghold.ts LH.POLL_WINDOW_MIN, 180, which is what index.ts lagHoldSignals reads), and one_pump_losing
 * (pumphealth.ts evaluateOnePumpLosing, with the planner's own PumpHealthWatch) is judged after it on the replay's
 * relays, so a decision reads the previous poll's verdict. The planner's clock and the Pi's are taken as one, as
 * backup-gate-replay.ts takes them. Every release is decideLagHold's own, stuck_under included (the tank more than
 * stuckUnderF under target for stuckUnderMin of one call): the replay hands it the same two knobs the planner parses,
 * and it runs on reality's tank and the replay's relays like the other rules.
 *
 * What is REAL at each poll: the tank, the target, the outdoor, the lead pump's state (mirror reading within 150 s,
 * else blind), the lead stage's episodes, and whether an excursion was in force (handed in by the CLI).
 * What is SIMULATED:
 *   call episode   a run of polls with any mapped stage called in the real data; it ends at the first poll without a
 *                  call (or at a gap in the series longer than EPISODE_MAX_GAP_S). Its start is the first poll that
 *                  shows it — the real call began up to one poll period (~5 min) earlier.
 *   lead stage     the stage the real HBX led the episode with (the first poll with exactly one stage called), kept for
 *                  the episode. Both relays closed on the episode's first poll → not known, the real relays are kept,
 *                  and decideLagHold answers "which one leads is not known" (unknown ⇒ track).
 *   lag stage      called from the first poll that is lagT (less CALL_SLACK_S of poll jitter) after the start. Because
 *                  the start is late by 0–5 min, so is this call: every replayed minute is late, never early.
 *   the lag pump   once its stage is called it RUNS from the first poll on which decideLagHold does not hold it (a
 *                  called pump at the tracking setpoint runs, as both do today), or on which it is held and the tank
 *                  is more than LH.RESTART_DIFF_F under the hold setpoint (its own self-start; the tank sensor stands
 *                  in for the pump's return, which history cannot give for a pump that was not running).
 * OPEN LOOP: the tank is the one reality produced with the lagT then in force. Once the replayed pump starts at a minute
 * reality's did not, the later tank is no longer what would have happened — so an episode is judged up to that first
 * start (its "first cause"), the pump then counts as running to the end of the call, and the "at any poll" counts are
 * what reality's tank went on to do.
 */
import { LH, decideLagHold, type LagHoldPoll, type LagHoldPump } from "../planner/src/laghold";
import { PH, onePumpLosingVerdicts, PumpHealthWatch, type PumpReading, type CurveVersion } from "../planner/src/pumphealth";
import { StageWatch } from "../planner/src/stagewatch";
import { curveTargetF } from "../planner/src/shadow";

export const TZ = "America/New_York";
/** a 5-min poll lands a few seconds either side of the mark (pumphealth's own slack) */
export const CALL_SLACK_S = PH.ONE_PUMP_POLL_SLACK_S;
/** a gap in the HBX series longer than this ends a call episode: the call may have ended and restarted unseen */
export const EPISODE_MAX_GAP_S = 30 * 60;
/** no mirror reading of a pump within this of the poll = blind (backup-gate-replay.ts) */
export const BLIND_S = 150;
/** section 2 lists the episodes in which the tank fell at least this far under the target */
export const LIST_BELOW_F = 8;
/** the header counts the call polls on which the reported target and the curve in force differ by more than this */
export const TARGETS_APART_F = 3;

/** One slx_readings row, as backup-gate-replay.ts reads it. ts = epoch seconds. */
export interface SlxRow { ts: number; tank: number | null; tgt: number | null; od: number | null; stages: boolean[] | null }

export interface ReplayData {
  /** ascending; rows before ReplayOpts.fromS only warm the windows up */
  slx: SlxRow[];
  /** the mirror's readings per pump id, ascending (only ts / online / state are read) */
  readings: Record<string, PumpReading[]>;
  /** hbx_config_versions, ascending: the curve in force (one_pump_losing; the target when ReplayOpts.target = "curve") */
  curves: CurveVersion[];
  /** why an excursion or a boost was in force at a poll (phaseb.ts excursionInForce, hbx_boosts), else null. Called once per poll, in time order */
  excursionAt: (ts: number) => string | null;
}

export interface ReplayOpts {
  /** the hypothetical HBX lagT, minutes */
  lagTMin: number;
  /** LAG_HOLD_DEPTH_F */
  depthF: number;
  /** LAG_HOLD_STUCK_UNDER_F / LAG_HOLD_STUCK_UNDER_MIN: the stuck_under release (laghold.ts: 3 °F, 20 min) */
  stuckUnderF: number;
  stuckUnderMin: number;
  /** STAGE_PUMP_MAP: exactly two stages */
  stageMap: Record<string, string>;
  /** "slx" = slx_readings.tank_target_f (backup-gate-replay.ts); "curve" = the curve in force at the poll's outdoor (phaseb.ts curveNowF) */
  target: "slx" | "curve";
  /** episodes and polls before this are not reported */
  fromS: number;
  /** Phase B's tracking setpoint for a target, whole °C (phaseb.ts computeTracking) */
  trackC: (targetF: number) => number;
  /** how many minutes of HBX polls decideLagHold is handed; index.ts lagHoldSignals reads POLL_WINDOW_MIN */
  pollWindowMin: number;
}
/** index.ts lagHoldSignals: store.tankWindow(now − LH.POLL_WINDOW_MIN) — the planner's own constant, so the two cannot drift */
export const POLL_WINDOW_MIN: number = LH.POLL_WINDOW_MIN;

export type Rule = "deep_deficit" | "stuck_under" | "one_pump_losing" | "excursion" | "lead_fault" | "unknown" | "lead_unknown" | "lead_idle" | "nothing_to_hold" | "other";
export type Cause = Rule | "self_start";
export const RULES: readonly Rule[] = ["deep_deficit", "stuck_under", "one_pump_losing", "excursion", "lead_fault", "unknown", "lead_unknown", "lead_idle", "nothing_to_hold", "other"];
export const RULE_LABEL: Record<Cause, string> = {
  self_start: "self-start (tank under hold − 9 °F)",
  deep_deficit: `deep deficit (≥ ${LH.DEEP_DEFICIT_F} °F, ${LH.DEEP_POLLS} polls)`,
  stuck_under: "stuck under target (stuck_under)",
  one_pump_losing: "one_pump_losing",
  excursion: "excursion / boost",
  lead_fault: "lead fault / offline / stage episode",
  unknown: "unknown data: stale, blind, no target",
  lead_unknown: "unknown data: which stage leads",
  lead_idle: "lead called but not engaged",
  nothing_to_hold: "nothing to hold (hold ≥ tracking)",
  other: "other",
};
const SHORT: Record<Cause, string> = {
  self_start: "self-start", deep_deficit: "deep deficit", stuck_under: "stuck under", one_pump_losing: "one_pump_losing", excursion: "excursion", lead_fault: "lead fault",
  unknown: "unknown data", lead_unknown: "lead not known", lead_idle: "lead idle", nothing_to_hold: "nothing to hold", other: "other",
};

/**
 * Which rule a decideLagHold reason is. The reasons are laghold.ts's own sentences (the test pins them against real
 * decisions): anything that says "unknown ⇒ track" is unknown data, a "released: the lead pump …" is the lead failing.
 * "Which one leads is not known" is unknown data too, but kept apart: decideLagHold finds the lead of a two-stage call
 * in the last poll with ONE stage called, and the planner hands it only the last pollWindowMin of polls, so a call with
 * both relays closed for longer than that window loses its lead and tracks from then on.
 */
export function ruleOf(reason: string, excursion: string | null): Rule {
  if (excursion) return "excursion";
  if (/one_pump_losing/.test(reason)) return "one_pump_losing";
  if (/which one leads is not known/.test(reason)) return "lead_unknown";
  if (/unknown ⇒ track/.test(reason)) return "unknown";
  if (/^released: the tank has been at least/.test(reason)) return "deep_deficit";
  if (/^released: stuck_under /.test(reason)) return "stuck_under";
  if (/^released: the lead pump/.test(reason)) return "lead_fault";
  if (/called but not engaged/.test(reason)) return "lead_idle";
  if (/^nothing to hold/.test(reason)) return "nothing_to_hold";
  return "other";
}

export interface PollOut {
  ts: number;
  /** target = the one the replay used (ReplayOpts.target); targetSlx / targetCurve = both candidates at this poll */
  tank: number | null; target: number | null; targetSlx: number | null; targetCurve: number | null; under: number | null; outdoor: number | null;
  realStages: boolean[] | null; simStages: boolean[] | null;
  /** pump id → state, null = blind */
  pumps: Record<string, string> | null;
  /** Episode.n, null outside a call */
  episode: number | null;
  callMin: number | null;
  leadStage: string | null; lagPump: string | null;
  lagCalled: boolean;
  /** the lag pump's decision; null outside a call */
  decision: "track" | "hold" | null;
  holdC: number | null; trackC: number | null;
  /** held: the tank the pump starts under on its own */
  startBelowF: number | null;
  /** why the lag pump is not held */
  rule: Rule | null;
  selfStart: boolean;
  lagRunning: boolean;
  reason: string;
}

export interface Episode {
  n: number;
  startTs: number;
  /** the first poll without the call; the last call poll when the series stops or has a long gap */
  endTs: number;
  polls: number;
  /** the stage the real HBX led with; null = both relays closed on its first poll */
  lead: string | null;
  outdoorF: number | null;
  minTankF: number | null; minTankTs: number | null;
  maxUnderF: number | null;
  /** reality: minutes with the tank under the target at all / at least LIST_BELOW_F under */
  underMin: number; deepMin: number;
  /** reality: the first poll with both stages called */
  real2Ts: number | null;
  /** replay: the poll from which the lag stage counts as called; null = the call ended first */
  lagCalledTs: number | null;
  /** replay: the first poll the second pump would be running, and why */
  runTs: number | null; cause: Cause | null; runReason: string;
  /** every way the lag pump was not held / started at SOME poll after its call (reality's tank: see OPEN LOOP) */
  seen: Cause[];
  /** the last hold decided in it */
  lastHold: { holdC: number; startBelowF: number; targetF: number } | null;
  /** the series stopped, or had a long gap, with the call still on */
  cut: boolean;
}

export interface ReplayResult { polls: PollOut[]; episodes: Episode[]; onePumpTrips: number; fromS: number; toS: number; slxPolls: number }

const cToF = (c: number) => (c * 9) / 5 + 32;
const r1 = (v: number) => Math.round(v * 10) / 10;
function lo<T extends { ts: number }>(a: T[], t: number): number { let l = 0, h = a.length; while (l < h) { const m = (l + h) >> 1; if (a[m].ts < t) l = m + 1; else h = m; } return l; }
const slice = <T extends { ts: number }>(a: T[], from: number, to: number): T[] => a.slice(lo(a, from), lo(a, to + 1e-6));

export function replay(d: ReplayData, o: ReplayOpts): ReplayResult {
  const mapped = Object.keys(o.stageMap);
  if (mapped.length !== 2) throw new Error(`the replay needs exactly two mapped stages, got ${mapped.length}`);
  const ids = Object.values(o.stageMap);
  const sw = new StageWatch({ ...o.stageMap });
  const watch = new PumpHealthWatch();
  /** the series the replay's planner sees: the real tank and outdoor, the hypothetical relays */
  const sim: (LagHoldPoll & { outdoor_f: number | null })[] = [];
  const polls: PollOut[] = [];
  const episodes: Episode[] = [];
  let ep: Episode | null = null, prevUnder: number | null = null, prevTs = 0, lastTrackC: number = LH.MIN_C, onePumpTrips = 0, n = 0;

  const pumpsAt = (ts: number): { id: string; online: boolean; state: string }[] | null => {
    const out: { id: string; online: boolean; state: string }[] = [];
    for (const id of ids) {
      const a = d.readings[id] ?? [], i = lo(a, ts + 1e-6) - 1;
      if (i < 0 || ts - a[i].ts > BLIND_S) return null; // no live frame → blind
      out.push({ id, online: a[i].online, state: a[i].online ? String(a[i].state) : "offline" });
    }
    return out;
  };
  /** the curve in force at a poll: the newest version observed at or before it */
  const curveAt = (ts: number): CurveVersion["curve"] => { const i = lo(d.curves, ts + 1e-6) - 1; return i < 0 ? null : d.curves[i].curve; };
  /** phaseb.ts operativeLeadF's curveNowF: the curve in force's output at the live outdoor, 0.1 °F */
  const curveTargetAt = (r: SlxRow): number | null => {
    const c = curveAt(r.ts);
    if (!c || r.od == null || !Number.isFinite(r.od)) return null;
    return r1(curveTargetF(c, r.od) ?? c.mbt);
  };
  const close = (endTs: number, cut: boolean): void => {
    if (!ep) return;
    ep.endTs = endTs; ep.cut = cut;
    if (ep.startTs >= o.fromS) episodes.push(ep);
    ep = null; prevUnder = null;
  };

  for (let k = 0; k < d.slx.length; k++) {
    const r = d.slx[k];
    const known = r.stages != null && mapped.every((s) => typeof r.stages![Number(s) - 1] === "boolean");
    const calledReal = known ? mapped.filter((s) => r.stages![Number(s) - 1] === true) : [];
    const targetSlx = r.tgt != null && Number.isFinite(r.tgt) ? r.tgt : null, targetCurve = curveTargetAt(r);
    const target = o.target === "slx" ? targetSlx : targetCurve;
    const under = target != null && r.tank != null && Number.isFinite(r.tank) ? target - r.tank : null;

    // ── the call episode (real relays) ───────────────────────────────────────────────────────────────────────────────
    if (ep && k > 0 && r.ts - d.slx[k - 1].ts > EPISODE_MAX_GAP_S) close(d.slx[k - 1].ts, true);
    if (ep && prevUnder != null) {
      // the interval since the episode's previous poll, on that poll's tank (a skipped poll credits one period only)
      const dtMin = Math.min(r.ts - prevTs, LH.MAX_SLX_GAP_S) / 60;
      if (prevUnder > 0) ep.underMin += dtMin;
      if (prevUnder >= LIST_BELOW_F) ep.deepMin += dtMin;
    }
    if (ep && known && !calledReal.length) close(r.ts, false);
    if (!ep && calledReal.length) {
      ep = { n: ++n, startTs: r.ts, endTs: r.ts, polls: 0, lead: null, outdoorF: r.od, minTankF: null, minTankTs: null, maxUnderF: null, underMin: 0, deepMin: 0,
        real2Ts: null, lagCalledTs: null, runTs: null, cause: null, runReason: "", seen: [], lastHold: null, cut: false };
    }
    let lagStage: string | null = null, lagPump: string | null = null, lagCalled = false;
    const simStages = r.stages ? [...r.stages] : null;
    if (ep) {
      ep.polls++; prevUnder = under; prevTs = r.ts;
      if (r.tank != null && Number.isFinite(r.tank) && (ep.minTankF == null || r.tank < ep.minTankF)) { ep.minTankF = r.tank; ep.minTankTs = r.ts; }
      if (under != null && (ep.maxUnderF == null || under > ep.maxUnderF)) ep.maxUnderF = under;
      if (!ep.lead && calledReal.length === 1) ep.lead = calledReal[0];
      if (calledReal.length >= 2 && ep.real2Ts == null) ep.real2Ts = r.ts;
      if (ep.lead) {
        lagStage = mapped.find((s) => s !== ep!.lead) as string;
        lagPump = o.stageMap[lagStage];
        lagCalled = r.ts - ep.startTs >= o.lagTMin * 60 - CALL_SLACK_S;
        // the lead stage is called while the real data shows a call; the lag stage once the call has lasted lagT
        if (known && simStages) { simStages[Number(ep.lead) - 1] = true; simStages[Number(lagStage) - 1] = lagCalled; }
      } else lagCalled = true; // both relays closed from the first poll: the real relays stand
      if (lagCalled && ep.lagCalledTs == null) ep.lagCalledTs = r.ts;
    }
    sim.push({ ts: r.ts, tank_f: r.tank, outdoor_f: r.od, stages_called: simStages });

    // ── the stage watch, on the real relays and pump states (backup-gate-replay.ts; index.ts checkStages) ─────────────
    const pumps = pumpsAt(r.ts);
    const anyCall = r.stages?.some(Boolean) === true;
    sw.step({ nowMs: r.ts * 1000, stagesCalled: r.stages, pumps: !anyCall ? [] : pumps, lagTMin: null });
    const st = sw.status();
    const lhPumps: LagHoldPump[] | null = pumps?.map((p) => ({ ...p, stageEpisode: Object.values(st).some((s) => s.pump === p.id && (s.unserved_open || s.fault_open)) })) ?? null;

    // ── the decision (index.ts lagHoldSignals → phaseb.ts lagHoldDecision): one_pump_losing is the previous poll's ────
    const checks = watch.status();
    const losing = ids.filter((id) => watch.isOpen("one_pump_losing", id) || checks[id]?.one_pump_losing?.state === "tripped");
    const excursion = d.excursionAt(r.ts);
    const trackC = target != null ? o.trackC(target) : lastTrackC;
    lastTrackC = trackC;
    const dec = decideLagHold({
      stageMap: o.stageMap, polls: slice(sim, r.ts - o.pollWindowMin * 60, r.ts), pumps: lhPumps, pumpsBlind: lhPumps ? null : `no mirror reading within ${BLIND_S} s`,
      losing, dhwDraw: null, nowS: r.ts, targetF: target, trackC, excursion, depthF: o.depthF, stuckUnderF: o.stuckUnderF, stuckUnderMin: o.stuckUnderMin,
    }, ids);

    let decision: PollOut["decision"] = null, rule: Rule | null = null, selfStart = false, startBelowF: number | null = null, reason = "";
    if (ep) {
      const x = lagPump ? dec.pumps[lagPump] : undefined;
      const held = x?.decision === "hold";
      decision = held ? "hold" : "track";
      reason = x?.reason ?? dec.release ?? "";
      if (held && x) {
        startBelowF = r1(cToF(x.would_send_c) - LH.RESTART_DIFF_F);
        ep.lastHold = { holdC: x.would_send_c, startBelowF, targetF: target as number };
        selfStart = lagCalled && r.tank != null && r.tank < startBelowF;
      } else rule = ruleOf(dec.release ?? reason, excursion);
      if (lagCalled && (selfStart || !held)) {
        const why: Cause = held ? "self_start" : (rule as Rule);
        if (!ep.seen.includes(why)) ep.seen.push(why);
        if (ep.runTs == null) {
          ep.runTs = r.ts; ep.cause = why;
          ep.runReason = held ? `the tank (${r1(r.tank as number)} °F) is under ${startBelowF} °F, where a pump held at ${x!.would_send_c} °C starts on its own` : reason;
        }
      }
    }

    // ── one_pump_losing, after the decision, on the replay's own relays (index.ts checkPumpHealth; blind → nothing moves)
    if (pumps) {
      const verdicts = onePumpLosingVerdicts(o.stageMap,
        Object.fromEntries(ids.map((id) => [id, slice(d.readings[id] ?? [], r.ts - PH.LOOKBACK_S, r.ts)])),
        slice(sim, r.ts - Math.max(PH.LOOKBACK_S, PH.TANK_LOOKBACK_S), r.ts),
        d.curves.slice(Math.max(0, lo(d.curves, r.ts - PH.TANK_LOOKBACK_S) - 1), lo(d.curves, r.ts + 1e-6)),
        [], r.ts, (id) => watch.isOpen("one_pump_losing", id));
      onePumpTrips += watch.step(verdicts).filter((e) => e.kind === "open").length;
    }

    if (r.ts >= o.fromS) {
      polls.push({
        ts: r.ts, tank: r.tank, target, targetSlx, targetCurve, under: under == null ? null : r1(under), outdoor: r.od, realStages: r.stages, simStages,
        pumps: pumps ? Object.fromEntries(pumps.map((p) => [p.id, p.state])) : null,
        episode: ep ? ep.n : null, callMin: ep ? Math.round((r.ts - ep.startTs) / 60) : null,
        leadStage: ep ? ep.lead : null, lagPump, lagCalled, decision, holdC: decision === "hold" ? dec.hold_c : null, trackC: dec.track_c,
        startBelowF, rule, selfStart, lagRunning: ep ? ep.runTs != null : false, reason,
      });
    }
  }
  if (ep) close(d.slx[d.slx.length - 1].ts, true);
  // the span actually covered: a restore shorter than the window asked for starts at its first poll
  return { polls, episodes, onePumpTrips, fromS: polls.length ? polls[0].ts : o.fromS, toS: polls.length ? polls[polls.length - 1].ts : o.fromS, slxPolls: polls.length };
}

// ── report ────────────────────────────────────────────────────────────────────────────────────────────────────────────
export const et = (s: number): string => new Date(s * 1000).toLocaleString("en-US", { timeZone: TZ, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).replace(",", "");
const etClock = (s: number): string => new Date(s * 1000).toLocaleString("en-US", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const f1 = (v: number | null | undefined): string => (v == null || !Number.isFinite(v) ? "–" : v.toFixed(1));
const mins = (e: Episode, ts: number | null): number | null => (ts == null ? null : Math.round((ts - e.startTs) / 60));
const pad = (s: string | number, w: number): string => String(s).padStart(w);
const padE = (s: string | number, w: number): string => String(s).padEnd(w);

export type Outcome = "short" | "held" | Cause;
/** short = the call ended before the lag stage was called; held = called and never running; else the first cause */
export const outcomeOf = (e: Episode): Outcome => (e.lagCalledTs == null ? "short" : e.runTs == null ? "held" : (e.cause as Cause));
/** the replayed second pump was not running from the poll its stage was called */
export const cameLate = (e: Episode): boolean => e.lagCalledTs != null && (e.runTs == null || e.runTs > e.lagCalledTs);

/** "min 25 self-start" / "held to the end" / "not called" */
function replayed(e: Episode): string {
  const o = outcomeOf(e);
  if (o === "short") return "lag stage not called";
  if (o === "held") return "held to the end";
  return `min ${mins(e, e.runTs)} ${SHORT[o]}`;
}

/** Why the replayed second pump came late (or never): the hold it sat under and what the tank did against it. */
export function whyLate(e: Episode, s: { stuckUnderF: number; stuckUnderMin: number } = { stuckUnderF: LH.STUCK_UNDER_F, stuckUnderMin: LH.STUCK_UNDER_MIN }): string {
  const h = e.lastHold;
  const hold = h ? `held at ${h.holdC} °C (starts on its own under ${f1(h.startBelowF)} °F, ${f1(h.targetF - h.startBelowF)} °F under target; released at ${LH.DEEP_DEFICIT_F} °F under on ${LH.DEEP_POLLS} polls, ` +
    `or after ${s.stuckUnderMin} min more than ${s.stuckUnderF} °F under)` : "no hold recorded";
  const low = `tank low ${f1(e.minTankF)} °F, ${f1(e.maxUnderF)} °F under`;
  if (e.runTs == null) return `${hold}; ${low}: it never got there, so the second pump stayed off for the whole call`;
  return `${hold} for ${mins(e, e.runTs)! - mins(e, e.lagCalledTs)!} min after its call; then ${e.runReason}`;
}

const EP_HEAD = `  ${padE("start ET", 12)}${pad("call", 5)}${pad("under", 6)}${pad(`≥${LIST_BELOW_F}°F`, 6)}${pad("low °F", 8)}${pad("deepest", 8)}${pad("out °F", 7)}  ${padE("real 2nd stage", 15)}replayed 2nd pump`;
const EP_UNITS = `  ${padE("", 12)}${pad("min", 5)}${pad("min", 6)}${pad("min", 6)}${pad("", 8)}${pad("under", 8)}`;
function epLine(e: Episode): string {
  const real = e.real2Ts == null ? "never" : `min ${mins(e, e.real2Ts)}`;
  return `  ${padE(et(e.startTs), 12)}${pad(mins(e, e.endTs) as number, 5)}${pad(Math.round(e.underMin), 6)}${pad(Math.round(e.deepMin), 6)}${pad(f1(e.minTankF), 8)}${pad(f1(e.maxUnderF), 8)}${pad(f1(e.outdoorF), 7)}  ` +
    `${padE(real, 15)}${replayed(e)}${e.cut ? "  (series cut)" : ""}`;
}

const relays = (stages: boolean[] | null, mapped: string[]): string => (stages == null ? "?".repeat(mapped.length) : mapped.map((s) => (stages[Number(s) - 1] === true ? s : "·")).join(""));
/** `runningSince` = the poll the replayed pump first ran at in this episode: later polls say only that, and what the decision is now */
function lagText(p: PollOut, runningSince: number | null): string {
  if (p.episode == null) return "";
  if (runningSince != null && runningSince < p.ts) {
    return `running since ${etClock(runningSince)} (now ${p.decision === "hold" ? `held at ${p.holdC} °C` : `not held [${SHORT[p.rule as Rule]}]`})`;
  }
  if (p.decision === "hold") {
    if (p.selfStart) return `SELF-START — held at ${p.holdC} °C, the tank is under ${f1(p.startBelowF)} °F`;
    return `${p.lagCalled ? "HELD" : "hold set, stage not called yet"} — ${p.holdC} °C, starts on its own under ${f1(p.startBelowF)} °F`;
  }
  return `${p.lagCalled ? "NOT HELD" : "tracks, stage not called yet"} [${SHORT[p.rule as Rule]}] ${p.reason}`;
}

export interface ReportOpts { lagTMin: number; depthF: number; stuckUnderF: number; stuckUnderMin: number; target: "slx" | "curve"; stageMap: Record<string, string>; pollWindowMin: number; focusFromS: number; focusToS: number; notes?: string[] }

export function report(res: ReplayResult, o: ReportOpts): string[] {
  const L: string[] = [];
  const eps = res.episodes;
  const mapped = Object.keys(o.stageMap);
  const callPolls = res.polls.filter((p) => p.episode != null).length;
  L.push(`LAG HOLD replay — ${et(res.fromS)} → ${et(res.toS)} ET, ${res.slxPolls} HBX polls (${callPolls} in a call), ${eps.length} call episodes`);
  L.push(`hypothetical HBX lagT ${o.lagTMin} min · hold depth ${o.depthF} °F · stuck_under: more than ${o.stuckUnderF} °F under for ${o.stuckUnderMin} min · ${o.pollWindowMin} min of polls per decision · target = ${o.target === "slx" ? "slx_readings.tank_target_f (as backup-gate-replay.ts)" : "the curve in force at the poll's outdoor (phaseb.ts curveNowF)"}`);
  {
    // the stale-report trap (CLAUDE.md): SensorLinx's tank_target_f can sit on an old target; show how far the two are apart
    const both = res.polls.filter((p) => p.episode != null && p.targetSlx != null && p.targetCurve != null);
    const apart = both.filter((p) => Math.abs((p.targetSlx as number) - (p.targetCurve as number)) > TARGETS_APART_F).length;
    L.push(`  the two targets are more than ${TARGETS_APART_F} °F apart on ${apart} of ${both.length} call polls` +
      (apart ? ` — REPLAY_TARGET=${o.target === "slx" ? "curve" : "slx"} replays against the other one` : ""));
  }
  for (const x of o.notes ?? []) L.push(x);
  L.push("APPROXIMATIONS: a call starts at the first poll that shows it (really up to one poll, ~5 min, earlier); the lead stage is called");
  L.push(`  while the real data shows any call, the lag stage from the first poll ${o.lagTMin} min after that start — so every replayed minute is LATE by`);
  L.push("  0–5 min, never early, and lands on a poll. The lag pump self-starts when the TANK is > 9 °F under its hold setpoint (the sensor stands");
  L.push("  in for the pump's return). Hot-water flow (dhwDraw) is not replayed: no flow history. OPEN LOOP: the tank is reality's, so an episode is");
  L.push("  judged up to the replayed pump's first start; after it the real tank is no longer what would have happened.");

  // 1 ── totals
  const by = (k: Outcome) => eps.filter((e) => outcomeOf(e) === k);
  const called = eps.filter((e) => e.lagCalledTs != null);
  const ran = called.filter((e) => e.runTs != null);
  const h = (s: number) => (s / 3600).toFixed(1);
  const noHoldS = called.reduce((a, e) => a + (e.endTs - (e.lagCalledTs as number)), 0);
  const withHoldS = ran.reduce((a, e) => a + (e.endTs - (e.runTs as number)), 0);
  const row = (label: string, v: number, note = ""): string => `${padE(label, 52)}${pad(v, 6)}${note ? `   ${note}` : ""}`;
  L.push("", "1. TOTALS");
  L.push(row("  call episodes", eps.length));
  L.push(row("    ended before the lag stage's call", by("short").length, "one pump either way"));
  L.push(row("    lag stage called", called.length));
  L.push(row("      HELD throughout: the second pump never runs", by("held").length));
  L.push(row("      the second pump would run", ran.length, `self-start first ${by("self_start").length}, not held first ${ran.length - by("self_start").length}`));
  L.push(`    why the second pump would run ${pad("first cause", 24)}${pad("at any poll", 14)}`);
  for (const c of ["self_start", ...RULES] as Cause[]) {
    const any = called.filter((e) => e.seen.includes(c)).length;
    if (c === "nothing_to_hold" || c === "other" || c === "lead_idle") { if (!any) continue; }
    L.push(`      ${padE(RULE_LABEL[c], 40)}${pad(by(c).length, 12)}${pad(any, 14)}`);
  }
  L.push(`    ("at any poll" follows reality's tank after the replayed pump had already started: an upper bound, see OPEN LOOP.`);
  L.push(`     The deep-deficit release is second by design: a held pump's own start sits ${LH.DEEP_DEFICIT_F - o.depthF} °F or more above it. stuck_under is the`);
  L.push(`     time cap between the two: the tank more than ${o.stuckUnderF} °F under target at every poll of ${o.stuckUnderMin} min of one call releases the hold.)`);
  const leadLost = called.filter((e) => e.seen.includes("lead_unknown")).length;
  if (leadLost) {
    L.push(`    "which stage leads" is lost in ${leadLost} episodes: decideLagHold finds the lead in the last poll with ONE stage called, and it is`);
    L.push(`     handed ${o.pollWindowMin} min of polls${o.pollWindowMin === POLL_WINDOW_MIN ? " (index.ts lagHoldSignals)" : ` (index.ts reads ${POLL_WINDOW_MIN})`}. Both relays closed for longer than that ⇒ unknown ⇒ track for the rest of`);
    L.push(`     the call. REPLAY_POLL_WINDOW_MIN replays another window.`);
  }
  if (o.lagTMin * 60 < PH.ONE_PUMP_CALL_S) {
    L.push(`    one_pump_losing CANNOT trip at lagT ${o.lagTMin}: it needs one stage called alone for ${PH.ONE_PUMP_CALL_S / 60} min, and the lag stage is called after ${o.lagTMin} (trips in the replay: ${res.onePumpTrips}).`);
  } else L.push(`    one_pump_losing trips in the replay: ${res.onePumpTrips} (judged on the replay's own relays).`);
  L.push(`  second-pump run time vs "both pumps at lagT" (called at lagT and never held; reality's call lengths, which two pumps would shorten):`);
  L.push(`    ${h(withHoldS)} h with the hold against ${h(noHoldS)} h without — ${h(noHoldS - withHoldS)} h not run` +
    (noHoldS > 0 ? ` (${Math.round((100 * (noHoldS - withHoldS)) / noHoldS)} %)` : "") + `, ${by("held").length} of ${called.length} calls with no second-pump start at all`);
  L.push(`  reality, with the lagT then in force: the second stage was called in ${eps.filter((e) => e.real2Ts != null).length} of ${eps.length} episodes`);

  // 2 ── every episode where the tank fell ≥ LIST_BELOW_F under the target
  const deep = eps.filter((e) => e.maxUnderF != null && e.maxUnderF >= LIST_BELOW_F);
  L.push("", `2. EPISODES WHERE THE TANK FELL ≥ ${LIST_BELOW_F} °F UNDER TARGET (${deep.length}) — reality's minutes under target vs the minute the replayed second pump runs`);
  if (deep.length) { L.push(EP_HEAD, EP_UNITS); for (const e of deep) L.push(epLine(e)); } else L.push("  none");

  // 3 ── the focus window
  const inFocus = res.polls.filter((p) => p.ts >= o.focusFromS && p.ts < o.focusToS);
  L.push("", `3. ${et(o.focusFromS)} → ${et(o.focusToS)} ET, poll by poll`);
  if (!inFocus.length) L.push("  no HBX polls in this window in the restore");
  else {
    const focusEps = eps.filter((e) => e.endTs >= o.focusFromS && e.startTs < o.focusToS);
    if (focusEps.length) { L.push(EP_HEAD, EP_UNITS); for (const e of focusEps) L.push(epLine(e)); L.push(""); }
    L.push(`  ${padE("ET", 6)}${pad("tank", 6)}${pad("target", 7)}${pad("under", 6)}${pad("out", 5)}  ${padE("real", 5)}${padE("sim", 5)}${padE(mapped.map((s) => o.stageMap[s]).join(" / "), 20)}lag pump (replay)`);
    const runTs = new Map(eps.map((e) => [e.n, e.runTs]));
    for (const p of inFocus) {
      const states = p.pumps ? mapped.map((s) => p.pumps![o.stageMap[s]] ?? "?").join(" / ") : "blind";
      L.push((`  ${padE(etClock(p.ts), 6)}${pad(f1(p.tank), 6)}${pad(f1(p.target), 7)}${pad(f1(p.under), 6)}${pad(p.outdoor == null ? "–" : Math.round(p.outdoor), 5)}  ` +
        `${padE(relays(p.realStages, mapped), 5)}${padE(relays(p.simStages, mapped), 5)}${padE(states, 20)}${lagText(p, p.episode == null ? null : runTs.get(p.episode) ?? null)}`).trimEnd());
    }
  }

  // 4 ── the worst cases
  const late = eps.filter(cameLate).map((e) => ({ e, score: e.underMin - o.lagTMin })).filter((x) => x.score > 0).sort((a, b) => b.score - a.score).slice(0, 10);
  L.push("", `4. WORST CASES — top ${late.length} by (minutes under target − ${o.lagTMin}) among the ${eps.filter(cameLate).length} episodes where the replayed second pump was not running from its stage's call`);
  if (!late.length) L.push("  none");
  for (const { e, score } of late) {
    L.push(`  ${et(e.startTs)}  +${Math.round(score)} min (under target ${Math.round(e.underMin)} of ${mins(e, e.endTs)} min, ≥ ${LIST_BELOW_F} °F under for ${Math.round(e.deepMin)}); out ${f1(e.outdoorF)} °F; ` +
      `real 2nd stage ${e.real2Ts == null ? "never" : `min ${mins(e, e.real2Ts)}`}; replay: ${replayed(e)}`);
    L.push(`      why: ${whyLate(e, o)}`);
  }
  return L;
}

// ── csv ───────────────────────────────────────────────────────────────────────────────────────────────────────────────
const q = (v: string): string => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
const bits = (s: boolean[] | null): string => (s == null ? "" : s.map((b) => (b ? 1 : 0)).join(""));
export const CSV_HEADER = ["ts_utc", "et", "tank_f", "target_f", "slx_target_f", "curve_target_f", "under_f", "outdoor_f", "real_stages", "sim_stages", "pump_states", "episode", "call_min", "lead_stage",
  "lag_pump", "lag_called", "decision", "hold_c", "track_c", "starts_below_f", "rule", "self_start", "lag_running", "reason"];
/** One row per poll: what the replay decided for the lag pump and why. */
export function toCsv(polls: PollOut[]): string {
  const n = (v: number | null): string => (v == null ? "" : String(v));
  const rows = polls.map((p) => [
    new Date(p.ts * 1000).toISOString(), et(p.ts), n(p.tank), n(p.target), n(p.targetSlx), n(p.targetCurve), n(p.under), n(p.outdoor), bits(p.realStages), bits(p.simStages),
    p.pumps ? Object.entries(p.pumps).map(([id, s]) => `${id}=${s}`).join(" ") : "blind", n(p.episode), n(p.callMin), p.leadStage ?? "", p.lagPump ?? "",
    p.episode == null ? "" : p.lagCalled ? "1" : "0", p.decision ?? "", n(p.holdC), n(p.trackC), n(p.startBelowF), p.rule ?? "",
    p.episode == null ? "" : p.selfStart ? "1" : "0", p.episode == null ? "" : p.lagRunning ? "1" : "0", p.reason,
  ].map(q).join(","));
  return [CSV_HEADER.join(","), ...rows].join("\n") + "\n";
}
