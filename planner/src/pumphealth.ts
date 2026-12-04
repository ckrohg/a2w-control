/**
 * @purpose Owner ask 2026-10-19: a heat pump that RUNS (or draws power) WITHOUT PRODUCING HEAT and shows no fault code,
 * plus per-pump daily health so a slow decline shows. Every existing alarm keys on a fault code (fault_called, self-heal)
 * or on a pump NOT running while called (stage_unserved, all_idle). Nothing looked at whether a running pump makes heat.
 *
 * Seven window checks per poll, from the mirror's `readings` (bridge-derived state + temps, ~60 s) and `span_readings`
 * (SPAN local, ~25 s, consumption NEGATIVE — magnitude used throughout), plus the HBX series for the last three:
 *   running_no_lift  — heating steadily 15 min (≥ 5 min into the run, ≥ 5 min after defrost) at ≥ 1 kW, mean ΔT < 1.5 °C
 *   heating_no_draw  — reports heating ≥ 7 min, SPAN 5-min mean < 1 kW
 *   idle_draw        — reports idle/off ≥ 10 min, SPAN 9-min mean > 1 kW (stuck contactor, internal heater)
 *   defrost_overlong — reports defrost continuously > 12 min (register 2016 max defrost time: default 8, range 5–20; weekly review 2026-10-26): stagewatch
 *                      SUSPENDS its clock in defrost, so a stuck "defrost" while called was invisible (Oct 18, 83 min). Counts ONLY
 *                      while the HBX stage mapped to the pump calls (owner 2026-11-10, from the 2026-11-09 review): all 5 shadow
 *                      episodes Oct 31–Nov 2 were an idle pump still reporting "defrost" after the call ended (~55 W, ΔT ≈ 0,
 *                      heating again within 20 s of the next call); the rule keeps Oct 18 and drops all 7 false trips since Oct 15.
 *                      No stage-call data for the window → unknown
 *   called_tank_flat — stage called + its pump engaged (heating/defrost) ≥ 90 % of 45 min, tank net rise + standby loss
 *                      ≤ 2 °F AND the unit's mean ΔT over it < 1.5 °C, for 30 min (a flat tank ALONE is house load — measured)
 *   stage_never_called — #172: the tank more than 3 °F below the CURVE IN FORCE (not SensorLinx's tank_target_f, which
 *                      freezes while the HBX idles) for 2 h straight, under HEAT DEMAND and below the curve's WWSD the
 *                      whole time, and an HBX stage never called in that time: half the plant sat out a recovery (pump2
 *                      idle at a 16 °C inlet while pump1 recovered alone at 32 °F). Judged for EVERY mapped stage, since
 *                      HBX rotation lets either stage lead (stageNeverCalledVerdicts). Not judged during a deliberate stop
 *                      (#212), a lowering of the curve (a setback), a spell without heat demand or above WWSD (the HBX
 *                      calls nothing then and the tank coasts — "staging didn't call it (normal)"), or blind/stale data
 *   one_pump_losing  — Sun 2026-11-29: stage 1 called 20:50, HP1 at full power (~4.5 kW, one defrost), the tank fell
 *                      120 → 92 °F, and HP2 sat online and idle until ~22:00 because the HBX waits lagT before adding the
 *                      lag stage. Nothing fired: stagewatch has no clock for an uncalled stage, called_tank_flat is "ok"
 *                      when the pump lifts, the backup gate's floor rule needs every available pump engaged. Trips after
 *                      2 consecutive HBX polls on which ONE mapped stage has been called alone for ≥ 20 min with its pump
 *                      engaged, another mapped pump is online and idle (not faulted, not switched off, #212), the tank
 *                      is ≥ 8 °F under the CURVE IN FORCE and fell ≥ 3 °F in the last 20 min. Once open it stays open
 *                      until the second stage is called, the tank is back within 8 °F, or the call ends
 *                      (evaluateOnePumpLosing). Unlike the rest, the ONE_PUMP_* thresholds are DESIGN figures from that
 *                      one night, not measured against history yet: the shadow record is what tunes them
 * Thresholds are MEASURED: knowledge/reference/pump-health-baseline-20261019.md. A window whose data is stale or gappy is
 * "unknown" and moves nothing — the stagewatch rule: a blind spell never opens or closes an episode.
 * The daily rollup (rollupDay) and trend (trend) feed /health.pump_health and the daily digest. Pure — no I/O.
 */
import { C, esc, shell, footer } from "./alertemail";
import { curveTargetF } from "./shadow";

export const PH = {
  NO_LIFT_WINDOW_S: 15 * 60,
  STEADY_AFTER_START_S: 5 * 60, // also after defrost: the whole lead-in must be heating
  NO_LIFT_DT_C: 1.5,            // measured 15-min steady minimum 3.4 °C (pump1) / 3.9 °C (pump2), at −2 °C outdoor
  NO_LIFT_MIN_DRAW_W: 1000,     // below this it is heating_no_draw's case, not no-lift
  NO_DRAW_LEAD_S: 2 * 60,       // first 2 min of a run draw ramps up (p1 177 W)
  NO_DRAW_WINDOW_S: 5 * 60,
  NO_DRAW_W: 1000,              // measured steady 5-min mean minimum 2 851 W
  IDLE_DRAW_WINDOW_S: 10 * 60,
  IDLE_DRAW_SKIP_S: 60,         // the first minute after a stop still shows run-down draw
  IDLE_DRAW_W: 1000,            // measured idle 4-min mean maximum 672 W; >1 kW idle samples last ≤ 0.8 min
  DEFROST_OVERLONG_S: 12 * 60,  // measured normal 2–9.4 min (19 spells); stuck spells 17.6, 30, 82 min. Was 20 (missed pump2 Oct 19). Counts only while its stage calls (2026-11-09 review)
  TANK_FLAT_WINDOW_S: 45 * 60,
  TANK_FLAT_ENGAGED_SHARE: 0.9,  // heating or defrost
  TANK_FLAT_PERSIST_S: 30 * 60, // every 45-min window ending in the last 30 min must be flat (doc §5)
  TANK_FLAT_STEP_S: 10 * 60,
  TANK_FLAT_RISE_F: 2.0,        // net of standby loss; ~5 % of one pump's no-load ~40 °F/45 min (doc §5)
  TANK_FLAT_ENGAGED_DT_C: 1.5,  // AND the unit's mean ΔT over heating+defrost below this: healthy min 2.1 °C, stuck defrost ≤ 1.1 (doc §5)
  FRESH_S: 180,                 // newest mirror reading must be this fresh (Pi clock corrected)
  MAX_READING_GAP_S: 150,       // readings arrive ~60 s; a skipped push is tolerated, two are not
  MAX_SPAN_GAP_S: 120,          // span samples ~25 s
  MAX_SLX_GAP_S: 450,           // HBX poll 5 min (+ jitter) — stagewatch MAX_STEP_MS
  STAGE_IDLE_WINDOW_S: 2 * 3600, // #172: tank below target this long with the stage never called
  STAGE_IDLE_DEADBAND_F: 4,     // "below target" = more than this under the curve in force (the HBX calls at target − htDif/2;
                                // htDif 6 since 2026-12-04 ⇒ −3 °F, so 4 keeps the old 1 °F of slack — it was 3 at htDif 4)
  STAGE_IDLE_SETBACK_F: 3,      // a curve change that lowers the target by more than this is a setback (stale-target ADOPTION_TOLERANCE_F)
  STAGE_IDLE_MIN_SAMPLES: 18,   // of the 24 five-minute HBX polls in 2 h
  ONE_PUMP_CALL_S: 20 * 60,     // one_pump_losing: one mapped stage called alone at every HBX poll this far back
  ONE_PUMP_FALL_WINDOW_S: 20 * 60, // … the tank's fall is measured over this
  ONE_PUMP_FALL_F: 3,           // … and is at least this much (Nov 29: ~13 °F per 20 min)
  ONE_PUMP_BELOW_F: 8,          // the tank at least this far under the curve in force; back inside it = recovered
  ONE_PUMP_POLLS: 2,            // consecutive HBX polls on which all of it holds
  ONE_PUMP_POLL_SLACK_S: 60,    // a 5-min poll lands a few seconds either side of the 20-min mark
  /** how far back index.ts must read for every window above */
  LOOKBACK_S: 80 * 60,          // called_tank_flat: 45-min window + 30-min persistence + margin
  TANK_LOOKBACK_S: 2 * 3600 + 10 * 60, // the HBX series: stage_never_called's 2 h + margin
} as const;

export const TREND = { CUR_DAYS: 7, BASE_DAYS: 14, MIN_RUN_H: 2, DRIFT_PCT: 20, SHORT_CYCLE_STARTS_60: 6, BIN_C: 5 } as const;

export type CheckKind = "running_no_lift" | "heating_no_draw" | "idle_draw" | "defrost_overlong" | "called_tank_flat" | "stage_never_called" | "one_pump_losing";
export const CHECK_KINDS: readonly CheckKind[] = ["running_no_lift", "heating_no_draw", "idle_draw", "defrost_overlong", "called_tank_flat", "stage_never_called", "one_pump_losing"];

export interface PumpReading { ts: number; online: boolean; state: string | null; inlet_c: number | null; outlet_c: number | null; ambient_c: number | null }
/** raw SPAN power_w — consumption is NEGATIVE on this panel; every use takes the magnitude */
export interface SpanSample { ts: number; power_w: number | null }
/** hd_active: the HBX's heat-demand input (slx_readings.hd_active); null when the poll did not report it */
export interface TankReading { ts: number; tank_f: number | null; stages_called: boolean[] | null; outdoor_f?: number | null; hd_active?: boolean | null }
/** One hbx_config_versions row: the curve the device held from `ts` (planner clock) until the next row. */
export interface CurveVersion { ts: number; curve: { dot: number; wwsd: number; dbt: number; mbt: number } | null }
/** #212: a pump a PERSON switched off (stagewatch stopOf), as index.ts reads it from the hub frame */
export interface StoppedPump { pumpId: string; label: string; since: number }

export type VerdictState = "ok" | "tripped" | "unknown";
export interface Verdict {
  kind: CheckKind;
  pumpId: string;
  state: VerdictState;
  /** why ok / unknown, or what tripped */
  reason: string;
  metrics: Record<string, number | null>;
}

const r1 = (x: number | null) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 10) / 10);
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

/** Rows inside [from, to] when they cover it with no gap > maxGap (edges included); null when they do not. */
export function covered<T extends { ts: number }>(rows: T[], from: number, to: number, maxGap: number): T[] | null {
  const w = rows.filter((r) => r.ts >= from && r.ts <= to);
  if (!w.length || w[0].ts - from > maxGap || to - w[w.length - 1].ts > maxGap) return null;
  for (let i = 1; i < w.length; i++) if (w[i].ts - w[i - 1].ts > maxGap) return null;
  return w;
}

const drawMean = (span: SpanSample[], from: number, to: number): { w: number | null; n: number } | null => {
  const w = covered(span.filter((s) => s.power_w != null && Number.isFinite(s.power_w)), from, to, PH.MAX_SPAN_GAP_S);
  if (!w) return null;
  return { w: mean(w.map((s) => Math.abs(s.power_w as number))), n: w.length };
};

const heating = (r: PumpReading) => r.online && r.state === "heating";
const defrosting = (r: PumpReading) => r.online && r.state === "defrost";
const idleish = (r: PumpReading) => r.online && (r.state === "idle" || r.state === "off");

/**
 * The four per-pump window checks at `nowPi` (Pi clock — the readings' own clock; index.ts corrects the planner's now
 * by the measured Pi clock offset). `readings` / `span` ascending, at least PH.LOOKBACK_S deep. `hbx` = the HBX stage
 * STAGE_PUMP_MAP maps to this pump and the HBX series (Pi clock, ascending), for defrost_overlong only: without it a
 * 12-min defrost is "unknown", never "tripped" (2026-11-09 review).
 */
export function evaluatePump(pumpId: string, readings: PumpReading[], span: SpanSample[], nowPi: number,
  hbx?: { stage: string; tank: TankReading[] } | null): Verdict[] {
  const v = (kind: CheckKind, state: VerdictState, reason: string, metrics: Record<string, number | null> = {}): Verdict => ({ kind, pumpId, state, reason, metrics });
  const newest = readings.length ? readings[readings.length - 1].ts : null;
  const kinds: CheckKind[] = ["running_no_lift", "heating_no_draw", "idle_draw", "defrost_overlong"];
  if (newest == null || nowPi - newest > PH.FRESH_S) {
    const why = newest == null ? "no mirror readings" : `newest mirror reading ${Math.round(nowPi - newest)} s old`;
    return kinds.map((k) => v(k, "unknown", why));
  }
  const out: Verdict[] = [];

  // running_no_lift — the whole lead-in + window heating, so the window is ≥ 5 min into the run and after any defrost
  {
    const from = nowPi - PH.NO_LIFT_WINDOW_S - PH.STEADY_AFTER_START_S;
    const lead = covered(readings, from, nowPi, PH.MAX_READING_GAP_S);
    if (!lead) out.push(v("running_no_lift", "unknown", "readings do not cover the window"));
    else if (!lead.every(heating)) out.push(v("running_no_lift", "ok", "not heating steadily for 20 min"));
    else {
      const win = lead.filter((r) => r.ts >= nowPi - PH.NO_LIFT_WINDOW_S && r.inlet_c != null && r.outlet_c != null);
      const dT = mean(win.map((r) => (r.outlet_c as number) - (r.inlet_c as number)));
      const d = drawMean(span, nowPi - PH.NO_LIFT_WINDOW_S, nowPi);
      const rise = win.length >= 2 ? (win[win.length - 1].outlet_c as number) - (win[0].outlet_c as number) : null;
      const m = { mean_dt_c: r1(dT), outlet_rise_c: r1(rise), draw_w: d ? Math.round(d.w ?? 0) : null, samples: win.length };
      if (win.length < 8 || dT == null) out.push(v("running_no_lift", "unknown", "too few temperature readings", m));
      else if (!d) out.push(v("running_no_lift", "unknown", "SPAN samples do not cover the window", m));
      else if ((d.w ?? 0) < PH.NO_LIFT_MIN_DRAW_W) out.push(v("running_no_lift", "ok", "not drawing compressor power (heating_no_draw's case)", m));
      else if (dT < PH.NO_LIFT_DT_C) out.push(v("running_no_lift", "tripped", `mean ΔT ${r1(dT)} °C over 15 min of steady heating at ${Math.round(d.w ?? 0)} W (floor ${PH.NO_LIFT_DT_C} °C)`, m));
      else out.push(v("running_no_lift", "ok", `mean ΔT ${r1(dT)} °C`, m));
    }
  }

  // heating_no_draw
  {
    const lead = covered(readings, nowPi - PH.NO_DRAW_WINDOW_S - PH.NO_DRAW_LEAD_S, nowPi, PH.MAX_READING_GAP_S);
    if (!lead) out.push(v("heating_no_draw", "unknown", "readings do not cover the window"));
    else if (!lead.every(heating)) out.push(v("heating_no_draw", "ok", "not reporting heating for 7 min"));
    else {
      const d = drawMean(span, nowPi - PH.NO_DRAW_WINDOW_S, nowPi);
      if (!d) out.push(v("heating_no_draw", "unknown", "SPAN samples do not cover the window"));
      else if ((d.w ?? 0) < PH.NO_DRAW_W) out.push(v("heating_no_draw", "tripped", `reports heating but the circuit draws ${Math.round(d.w ?? 0)} W (5-min mean; a running unit draws ≥ 2.8 kW)`, { draw_w: Math.round(d.w ?? 0), samples: d.n }));
      else out.push(v("heating_no_draw", "ok", `draws ${Math.round(d.w ?? 0)} W`, { draw_w: Math.round(d.w ?? 0) }));
    }
  }

  // idle_draw
  {
    const lead = covered(readings, nowPi - PH.IDLE_DRAW_WINDOW_S, nowPi, PH.MAX_READING_GAP_S);
    if (!lead) out.push(v("idle_draw", "unknown", "readings do not cover the window"));
    else if (lead.some((r) => !r.online)) out.push(v("idle_draw", "unknown", "pump offline in the window"));
    else if (!lead.every(idleish)) out.push(v("idle_draw", "ok", "not idle for 10 min"));
    else {
      const d = drawMean(span, nowPi - PH.IDLE_DRAW_WINDOW_S + PH.IDLE_DRAW_SKIP_S, nowPi);
      if (!d) out.push(v("idle_draw", "unknown", "SPAN samples do not cover the window"));
      else if ((d.w ?? 0) > PH.IDLE_DRAW_W) out.push(v("idle_draw", "tripped", `reports ${lead[lead.length - 1].state} for 10 min but the circuit draws ${Math.round(d.w ?? 0)} W (9-min mean; idle is ~8 W, max seen 672 W)`, { draw_w: Math.round(d.w ?? 0), samples: d.n }));
      else out.push(v("idle_draw", "ok", `draws ${Math.round(d.w ?? 0)} W`, { draw_w: Math.round(d.w ?? 0) }));
    }
  }

  // defrost_overlong — counts only while the pump's mapped HBX stage calls (2026-11-09 review: every idle-hold "defrost"
  // after a call ended was a false trip; the one real stuck defrost, Oct 18, was called throughout)
  {
    const lead = covered(readings, nowPi - PH.DEFROST_OVERLONG_S, nowPi, PH.MAX_READING_GAP_S);
    if (!lead) out.push(v("defrost_overlong", "unknown", "readings do not cover the window"));
    else if (!lead.every(defrosting)) out.push(v("defrost_overlong", "ok", "no defrost longer than 12 min"));
    else if (!hbx) out.push(v("defrost_overlong", "unknown", "in defrost 12 min, but no HBX stage maps to this pump (stage calls unknown)"));
    else {
      const idx = Number(hbx.stage) - 1;
      const slx = hbx.tank.filter((x) => x.stages_called != null && typeof x.stages_called[idx] === "boolean");
      /** the stage's call at `t`: the newest HBX poll at or before it, within MAX_SLX_GAP_S; null when there is none (blind) */
      const calledAt = (t: number): boolean | null => {
        let p: TankReading | null = null;
        for (const x of slx) { if (x.ts <= t) p = x; else break; }
        return p && t - p.ts <= PH.MAX_SLX_GAP_S ? p.stages_called![idx] : null;
      };
      const calls = lead.map((r) => calledAt(r.ts));
      const idleAt = lead.find((_, i) => calls[i] === false);
      if (idleAt) {
        out.push(v("defrost_overlong", "ok", `defrost reported while its HBX stage is not calling (idle hold, not a stuck defrost): stage ${hbx.stage} not called at ${etClock(idleAt.ts)}`));
      } else if (calls.some((c) => c == null)) {
        out.push(v("defrost_overlong", "unknown", `in defrost 12 min, but the HBX stage ${hbx.stage} readings do not cover the window`));
      } else {
        // how long it has been in CALLED defrost, as far back as the readings stay contiguous and the stage calls
        let start = lead[0].ts;
        const before = readings.filter((r) => r.ts < lead[0].ts);
        for (let i = before.length - 1, next = lead[0].ts; i >= 0 && defrosting(before[i]) && next - before[i].ts <= PH.MAX_READING_GAP_S && calledAt(before[i].ts) === true;
          next = before[i].ts, i--) start = before[i].ts;
        const min = Math.round((nowPi - start) / 60);
        const last = lead[lead.length - 1];
        out.push(v("defrost_overlong", "tripped", `reports defrost continuously for ${min} min while HBX stage ${hbx.stage} calls (normal 2–9 min; the unit's max defrost time is 8 min by default)`,
          { defrost_min: min, outlet_c: last.outlet_c, inlet_c: last.inlet_c }));
      }
    }
  }
  return out;
}

/**
 * called_tank_flat for one stage → pump, at `nowPi`. Tank readings are converted to the Pi clock by index.ts. Measured on
 * the 2026-10-20 restore (doc §5): a flat or falling tank is ROUTINE for a healthy single pump at ≤ 45 °F outdoor (house
 * load ≥ its output), so the tank only corroborates — the trip also needs the unit's own lift over the window (heating +
 * defrost samples) under 1.5 °C, held for 30 min. In 97 days that leaves exactly pump1's 83-min stuck defrost.
 */
export function evaluateTankFlat(stage: string, pumpId: string, readings: PumpReading[], span: SpanSample[], tank: TankReading[], nowPi: number, tankUa: number,
  persistS: number = PH.TANK_FLAT_PERSIST_S): Verdict {
  const v = (state: VerdictState, reason: string, metrics: Record<string, number | null> = {}): Verdict => ({ kind: "called_tank_flat", pumpId, state, reason, metrics });
  const newest = readings.length ? readings[readings.length - 1].ts : null;
  if (newest == null || nowPi - newest > PH.FRESH_S) return v("unknown", "mirror readings stale");
  const idx = Number(stage) - 1;
  const slx = tank.filter((x) => x.tank_f != null && x.stages_called != null);
  /** one 45-min window ending at `end` */
  const judge = (end: number): Verdict => {
    const from = end - PH.TANK_FLAT_WINDOW_S;
    const t = covered(slx, from, end, PH.MAX_SLX_GAP_S);
    if (!t || t.length < 8) return v("unknown", "HBX readings do not cover 45 min");
    if (!t.every((x) => x.stages_called![idx] === true)) return v("ok", `stage ${stage} not called for 45 min`);
    const pr = covered(readings, from, end, PH.MAX_READING_GAP_S);
    if (!pr) return v("unknown", "pump readings do not cover 45 min");
    if (pr.some((r) => !r.online)) return v("unknown", "pump offline in the window");
    // engaged = heating OR defrost: a healthy unit below 0 °C defrosts every ~50 min (doc §3), so a heating-only share
    // would never judge a cold-weather call — and a stuck "defrost" while called is exactly a pump not delivering
    const share = pr.filter((r) => heating(r) || defrosting(r)).length / pr.length;
    if (share < PH.TANK_FLAT_ENGAGED_SHARE) return v("ok", `pump engaged only ${Math.round(share * 100)} % of the window`);
    const t0 = ((t[0].tank_f as number) + (t[1].tank_f as number)) / 2;
    const t1 = ((t[t.length - 1].tank_f as number) + (t[t.length - 2].tank_f as number)) / 2;
    const rise = t1 - t0;
    const credit = Math.max(0, tankUa * (t0 - 65) * ((t[t.length - 1].ts - t[0].ts) / 3600));
    const hot = pr.filter((r) => heating(r) && r.inlet_c != null && r.outlet_c != null);
    const dT = mean(hot.map((r) => (r.outlet_c as number) - (r.inlet_c as number)));
    const d = drawMean(span, from, end);
    // the lift over everything the unit was engaged in — a defrost pulls heat OUT of the water (negative ΔT)
    const eng = pr.filter((r) => (heating(r) || defrosting(r)) && r.inlet_c != null && r.outlet_c != null);
    const engagedDt = mean(eng.map((r) => (r.outlet_c as number) - (r.inlet_c as number)));
    const other = t[t.length - 1].stages_called!.some((c, i) => c && i !== idx);
    const m = { tank_rise_f: r1(rise), standby_credit_f: r1(credit), net_f: r1(rise + credit), tank_f: r1(t1), engaged_pct: Math.round(share * 100),
      defrost_pct: Math.round((pr.filter(defrosting).length / pr.length) * 100), pump_mean_dt_c: r1(dT), engaged_dt_c: r1(engagedDt), pump_draw_w: d?.w != null ? Math.round(d.w) : null,
      other_stage_called: other ? 1 : 0 };
    if (rise + credit <= PH.TANK_FLAT_RISE_F && (engagedDt == null || engagedDt >= PH.TANK_FLAT_ENGAGED_DT_C)) {
      // measured: a HEALTHY single pump at ≤ 45 °F outdoor routinely holds the tank flat or loses ground (net p50 +2 °F,
      // p25 −2.9 °F) while lifting 2.1–4.3 °C — that is house load ≥ one pump's output, not a pump failure
      return v("ok", `tank flat (net ${r1(rise + credit)} °F) but the pump lifts ${r1(engagedDt) ?? "?"} °C — house load ≥ its output`, m);
    }
    if (rise + credit <= PH.TANK_FLAT_RISE_F) {
      return v("tripped", `stage ${stage} called with its pump engaged ${Math.round(share * 100)} % (defrost ${m.defrost_pct} %), but the tank moved ${r1(rise)} °F ` +
        `in 45 min (standby loss ${r1(credit)} °F) and the pump lifts only ${r1(engagedDt)} °C over it — ${m.pump_draw_w ?? "?"} W${other ? "; the other stage is called too (heavy load?)" : ""}`, m);
    }
    return v("ok", `tank rose ${r1(rise)} °F net ${r1(rise + credit)} °F`, m);
  };
  const latest = judge(nowPi);
  if (latest.state !== "tripped") return latest;
  // persistence (measured): the one healthy-pump trip in 97 d was a 15-min load event (Oct 17, tank −15 °F at ΔT 4.2 °C,
  // 4.4 kW). Every 45-min window ending in the last persistS must be flat too.
  for (let back = PH.TANK_FLAT_STEP_S; back <= persistS; back += PH.TANK_FLAT_STEP_S) {
    const w = judge(nowPi - back);
    if (w.state === "unknown") return v("unknown", `flat now, but the window ${back / 60} min ago is unknown (${w.reason})`, latest.metrics);
    if (w.state === "ok") return v("ok", `flat for < ${persistS / 60} min (a load surge can do that)`, latest.metrics);
  }
  return v("tripped", `${latest.reason}; flat for ≥ ${persistS / 60} min`, latest.metrics);
}

/** "3:12 PM" in the house's time zone (stagewatch's hhmm) */
const etClock = (s: number) => new Date(s * 1000).toLocaleTimeString("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" });

/**
 * stage_never_called (#172) for one stage → pump, at `nowS`. PLANNER clock throughout: `hbx` is slx_readings as stored
 * (with outdoor_f) and `curves` the hbx_config_versions rows covering the window, ascending. The target at each poll is
 * the curve in force then, at that poll's outdoor — never SensorLinx's tank_target_f, which reads an old, higher target
 * for 7–16 h after a lowering (knowledge/reference/stale-slx-target-2026-10-19.md). Trips when EVERY poll of the last
 * 2 h has the tank more than STAGE_IDLE_DEADBAND_F under that target and NO poll shows the stage called. `stopped` = the
 * pumps a person has switched off now (#212): then nothing is judged. A curve change in the window that lowers the
 * target is a setback: not judged either. The HBX calls a stage only under heat demand (hd_active) and below the curve's
 * own WWSD, so a window with a poll without demand, or at/above the WWSD of the curve in force then, is not judged
 * either (stale-target.ts: an idle device proves nothing) — that is the "staging didn't call it (normal)" case #172
 * separates from a fault, and it must not pollute the shadow record. Missing, gappy or stale HBX data, a missing demand
 * flag, or a window whose curve is unknown → unknown. index.ts judges every mapped stage, not only stage 2 (the lag stage
 * in the Oct incident): with HBX rotation either stage can lead, so the stage left out can be either one.
 */
export function evaluateStageNeverCalled(stage: string, pumpId: string, hbx: TankReading[], curves: CurveVersion[], stopped: StoppedPump[], nowS: number): Verdict {
  const v = (state: VerdictState, reason: string, metrics: Record<string, number | null> = {}): Verdict => ({ kind: "stage_never_called", pumpId, state, reason, metrics });
  if (stopped.length) {
    const who = stopped.map((s) => `${s.label} was switched off outside A2W at ${etClock(s.since)}`).join("; ");
    return v("ok", `not judged: ${who}. That is a deliberate stop (#212), so the missing capacity is the owner's choice, not a fault`);
  }
  const idx = Number(stage) - 1;
  const fin = (x: number | null | undefined): x is number => typeof x === "number" && Number.isFinite(x);
  const slx = hbx.filter((x) => fin(x.tank_f) && fin(x.outdoor_f) && x.stages_called != null);
  const newest = slx.length ? slx[slx.length - 1].ts : null;
  if (newest == null || nowS - newest > PH.MAX_SLX_GAP_S) {
    return v("unknown", newest == null ? "not judged: no HBX readings (blind)" : `not judged: the newest HBX reading is ${Math.round((nowS - newest) / 60)} min old (stale)`);
  }
  const w = covered(slx, nowS - PH.STAGE_IDLE_WINDOW_S, nowS, PH.MAX_SLX_GAP_S);
  if (!w || w.length < PH.STAGE_IDLE_MIN_SAMPLES) return v("unknown", "not judged: the HBX readings have gaps in the last 2 h (blind)");
  const called = w.find((x) => x.stages_called![idx] === true);
  if (called) return v("ok", `stage ${stage} was called at ${etClock(called.ts)}`);
  // heat demand for the whole window, else the HBX had no reason to call anything: not judged (not tripped, not clean).
  // "ok" so an episode opened under demand closes when the demand ends, as a deliberate stop or a setback closes it.
  const noDemand = w.find((x) => x.hd_active === false);
  if (noDemand) {
    return v("ok", `not judged: no heat demand at ${etClock(noDemand.ts)} — the HBX calls no stage without demand, so an idle stage ${stage} ` +
      `proves nothing (the tank coasts). That is staging not calling it, which is normal, not missing capacity`);
  }
  const demandUnknown = w.find((x) => x.hd_active == null);
  if (demandUnknown) return v("unknown", `not judged: the HBX heat-demand flag is missing at ${etClock(demandUnknown.ts)} (blind)`);

  // the curve in force at each poll: the newest version observed at or before it
  const at = (ts: number): number => { let i = -1; for (let k = 0; k < curves.length && curves[k].ts <= ts; k++) i = k; return i; };
  const i0 = at(w[0].ts);
  if (i0 < 0) return v("unknown", "not judged: the curve in force is not known for the whole 2 h");
  for (let k = i0 + 1; k < curves.length && curves[k].ts <= nowS; k++) {
    const prev = curves[k - 1].curve, next = curves[k].curve;
    if (!prev || !next) return v("unknown", "not judged: an HBX config version in the window has no readable curve");
    const o = (w.filter((x) => x.ts <= curves[k].ts).pop() ?? w[0]).outdoor_f as number;
    const before = curveTargetF(prev, o), after = curveTargetF(next, o);
    if (before != null && after != null && before - after > PH.STAGE_IDLE_SETBACK_F) {
      return v("ok", `not judged: the curve in force was lowered at ${etClock(curves[k].ts)} (${r1(before)} → ${r1(after)} °F at ${r1(o)} °F outdoor). ` +
        `That is a setback, not missing capacity`);
    }
  }
  let minBelow = Infinity, maxBelow = -Infinity, lastNear: TankReading | null = null;
  const rows: { x: TankReading; target: number; below: number }[] = [];
  let wwsdF: number | null = null;
  for (const x of w) {
    const c = curves[at(x.ts)].curve;
    const target = c ? curveTargetF(c, x.outdoor_f as number) : null;
    if (!c || target == null) return v("unknown", "not judged: the curve in force is unreadable");
    // at or above the WWSD of the curve in force THEN (the live /health.curve.wwsd comes from the same rows) the HBX
    // calls nothing and the curve sits clamped at its minimum while the tank coasts: not judged, like no demand
    if ((x.outdoor_f as number) >= c.wwsd) {
      return v("ok", `not judged: ${r1(x.outdoor_f ?? null)} °F outdoor at ${etClock(x.ts)} is at or above the warm-weather shutdown of the curve in force ` +
        `(WWSD ${r1(c.wwsd)} °F) — the HBX calls no stage above it, so an idle stage ${stage} proves nothing (the tank coasts). ` +
        `That is staging not calling it, which is normal, not missing capacity`);
    }
    wwsdF = c.wwsd;
    const below = target - (x.tank_f as number);
    rows.push({ x, target, below });
    if (below <= PH.STAGE_IDLE_DEADBAND_F) lastNear = x;
    minBelow = Math.min(minBelow, below); maxBelow = Math.max(maxBelow, below);
  }
  const last = rows[rows.length - 1];
  const other = w.filter((x) => x.stages_called!.some((c, i) => c && i !== idx)).length / w.length;
  const m = { tank_f: r1(last.x.tank_f), target_f: r1(last.target), below_f: r1(last.below), min_below_f: r1(minBelow), max_below_f: r1(maxBelow),
    outdoor_f: r1(last.x.outdoor_f ?? null), wwsd_f: r1(wwsdF), other_stage_called_pct: Math.round(other * 100), samples: w.length };
  if (lastNear) {
    return v("ok", `the tank was within ${PH.STAGE_IDLE_DEADBAND_F} °F of the curve in force at ${etClock(lastNear.ts)}` +
      (last.below > PH.STAGE_IDLE_DEADBAND_F ? ` (below it for ${Math.round((nowS - lastNear.ts) / 60)} min since)` : ""), m);
  }
  return v("tripped", `was never called: for 2 h the tank stayed ${r1(minBelow)}–${r1(maxBelow)} °F below the curve in force ` +
    `(now ${r1(last.x.tank_f)} °F against ${r1(last.target)} °F at ${r1(last.x.outdoor_f ?? null)} °F outdoor), and in all that time the HBX never called stage ${stage}` +
    (other > 0 ? `, while another stage was called ${m.other_stage_called_pct} % of the time: one pump carried the recovery alone and half the capacity sat idle`
      : `, nor any other stage`) +
    `. This is not a deliberate stop (no pump is switched off), not a setback (the curve was not lowered) and not a data gap (the HBX readings cover all 2 h), ` +
    `and staging had every reason to call: heat demand was active and outdoor stayed below the curve's WWSD (${r1(wwsdF)} °F) for all 2 h`, m);
}

/**
 * stage_never_called for every stage in the STAGE_PUMP_MAP (stage → pump id), one verdict per stage in stage order. HBX
 * rotation is on, so either stage can lead and either can be the one never added; each verdict carries its own pump id,
 * and the episodes are keyed by (check, pump). The same `curves` and `stopped` serve every stage.
 */
export function stageNeverCalledVerdicts(stageMap: Record<string, string>, hbx: TankReading[], curves: CurveVersion[], stopped: StoppedPump[], nowS: number): Verdict[] {
  return Object.entries(stageMap).map(([stage, pumpId]) => evaluateStageNeverCalled(stage, pumpId, hbx, curves, stopped, nowS));
}

/**
 * one_pump_losing for one stage → pump, at `now` (Sun 2026-11-29: HP1 at full power on stage 1, the tank 120 → 92 °F, HP2
 * online and idle for ~70 min while the HBX waited lagT). ONE clock throughout: index.ts passes the Pi clock, with the HBX
 * series and the curve versions shifted onto it like called_tank_flat's tank. `readings` = the mirror readings per pump
 * id, `tank` = the HBX series (with outdoor_f), `curves` = the hbx_config_versions rows; all ascending.
 *
 * A poll is "losing" when ALL hold: this stage called at every poll of the last ONE_PUMP_CALL_S and no other mapped stage
 * called in it; its pump engaged (heating or defrost) at the poll; another mapped pump online and idle at the poll (a
 * faulted or running one is not idle capacity); the tank ≥ ONE_PUMP_BELOW_F under the curve in force then, at that poll's
 * outdoor (never SensorLinx's tank_target_f — see evaluateStageNeverCalled); and the tank fell ≥ ONE_PUMP_FALL_F over the
 * last ONE_PUMP_FALL_WINDOW_S. Trips when the newest ONE_PUMP_POLLS polls are all losing.
 *
 * `open` = this pump's episode is open now (PumpHealthWatch.isOpen). The opening terms are then no longer asked: the
 * episode holds ("tripped") until the stage is no longer called, another mapped stage is called, or the tank is back
 * within ONE_PUMP_BELOW_F of the curve. Otherwise a fall that merely slows (the tank bottoming out 25 °F down with the
 * second pump still idle) would close it and chop one incident into several. `stopped` (#212) → not judged, and an open
 * episode closes: the missing capacity is the owner's choice. Stale or gappy HBX polls, an unknown curve, no mirror
 * reading at a poll, or a pump offline at one → unknown.
 */
export function evaluateOnePumpLosing(stage: string, pumpId: string, stageMap: Record<string, string>, readings: Record<string, PumpReading[]>,
  tank: TankReading[], curves: CurveVersion[], stopped: StoppedPump[], now: number, open = false): Verdict {
  const v = (state: VerdictState, reason: string, metrics: Record<string, number | null> = {}): Verdict => ({ kind: "one_pump_losing", pumpId, state, reason, metrics });
  if (stopped.length) {
    const who = stopped.map((s) => `${s.label} was switched off outside A2W at ${etClock(s.since)}`).join("; ");
    return v("ok", `not judged: ${who}. That is a deliberate stop (#212), so the missing capacity is the owner's choice, not a fault`);
  }
  const idx = Number(stage) - 1;
  const others = Object.entries(stageMap).filter(([s]) => s !== stage);
  if (!others.length) return v("ok", "not judged: no other stage is mapped, so there is no second pump to add");
  const fin = (x: number | null | undefined): x is number => typeof x === "number" && Number.isFinite(x);
  const mapped = Object.keys(stageMap).map((s) => Number(s) - 1);
  // a poll counts only with a tank, an outdoor and a relay state for EVERY mapped stage; one without leaves a gap → unknown
  const slx = tank.filter((x) => fin(x.tank_f) && fin(x.outdoor_f) && x.stages_called != null && mapped.every((i) => typeof x.stages_called![i] === "boolean"));
  const k = slx.length - 1;
  if (k < 0 || now - slx[k].ts > PH.MAX_SLX_GAP_S) {
    return v("unknown", k < 0 ? "not judged: no HBX readings (blind)" : `not judged: the newest HBX reading is ${Math.round((now - slx[k].ts) / 60)} min old (stale)`);
  }
  const T = (x: TankReading) => x.tank_f as number, O = (x: TankReading) => x.outdoor_f as number;
  const called = (x: TankReading, i: number) => x.stages_called![i] === true;
  /** the first other mapped stage called at a poll, or null */
  const otherCalled = (x: TankReading): string | null => others.find(([s]) => called(x, Number(s) - 1))?.[0] ?? null;
  const last = slx[k];
  // two of the three closes need nothing but the newest poll: the call ended, or the second stage was added
  if (!called(last, idx)) return v("ok", `stage ${stage} is not called`);
  const second = otherCalled(last);
  if (second) return v("ok", `stage ${second} is called too: the HBX has added the second pump`);

  /** the curve in force at a poll (the newest version observed at or before it) at that poll's outdoor; null = not known */
  const targetAt = (x: TankReading): number | null => {
    let c: CurveVersion | null = null;
    for (const cv of curves) { if (cv.ts <= x.ts) c = cv; else break; }
    return c?.curve ? curveTargetF(c.curve, O(x)) : null;
  };
  /** when this stage's call alone began, as far back as the polls stay contiguous */
  const aloneSince = (at: number): number => {
    let i = at;
    while (i > 0 && slx[i].ts - slx[i - 1].ts <= PH.MAX_SLX_GAP_S && called(slx[i - 1], idx) && !otherCalled(slx[i - 1])) i--;
    return slx[i].ts;
  };

  if (open) {
    // the third close: the tank is back within the band. Anything else holds the episode open
    const target = targetAt(last);
    if (target == null) return v("unknown", "not judged: the curve in force is not known at the newest HBX poll");
    const below = target - T(last);
    const m = { tank_f: r1(T(last)), target_f: r1(target), below_f: r1(below), outdoor_f: r1(O(last)), alone_min: Math.round((last.ts - aloneSince(k)) / 60) };
    if (below < PH.ONE_PUMP_BELOW_F) {
      return v("ok", `the tank is back within ${PH.ONE_PUMP_BELOW_F} °F of the curve in force (${r1(T(last))} °F against ${r1(target)} °F)`, m);
    }
    return v("tripped", `is still carrying stage ${stage} alone: the tank is ${r1(below)} °F below the curve in force ` +
      `(${r1(T(last))} °F against ${r1(target)} °F) and no other stage is called`, m);
  }

  /** the polls from the newest one at least `s` (less the poll slack) before poll `at`, through `at`; null = they do not reach back that far, or have a gap */
  const pollsOver = (at: number, s: number): TankReading[] | null => {
    let b = at;
    while (b >= 0 && slx[at].ts - slx[b].ts < s - PH.ONE_PUMP_POLL_SLACK_S) b--;
    if (b < 0) return null;
    for (let i = b + 1; i <= at; i++) if (slx[i].ts - slx[i - 1].ts > PH.MAX_SLX_GAP_S) return null;
    return slx.slice(b, at + 1);
  };
  /** a pump's newest mirror reading at or before `t`, no older than the reading gap; null = none (blind) */
  const pumpAt = (id: string, t: number): PumpReading | null => {
    let p: PumpReading | null = null;
    for (const r of readings[id] ?? []) { if (r.ts <= t) p = r; else break; }
    return p && t - p.ts <= PH.MAX_READING_GAP_S ? p : null;
  };
  const callMin = PH.ONE_PUMP_CALL_S / 60, fallMin = PH.ONE_PUMP_FALL_WINDOW_S / 60;
  /** one poll: is this pump carrying the call alone and losing at it? */
  const judge = (at: number): Verdict => {
    const x = slx[at];
    const call = pollsOver(at, PH.ONE_PUMP_CALL_S), fall = pollsOver(at, PH.ONE_PUMP_FALL_WINDOW_S);
    if (!call || !fall) return v("unknown", `not judged: the HBX readings do not cover the ${Math.max(callMin, fallMin)} min before ${etClock(x.ts)} (blind)`);
    if (!call.every((y) => called(y, idx))) return v("ok", `stage ${stage} has been called for less than ${callMin} min`);
    const also = call.find((y) => otherCalled(y) != null);
    if (also) return v("ok", `stage ${otherCalled(also)} was called at ${etClock(also.ts)}: not one pump alone for ${callMin} min`);
    const target = targetAt(x);
    if (target == null) return v("unknown", `not judged: the curve in force is not known at ${etClock(x.ts)}`);
    const below = target - T(x), fell = T(fall[0]) - T(x);
    const m = { tank_f: r1(T(x)), target_f: r1(target), below_f: r1(below), fell_f: r1(fell), outdoor_f: r1(O(x)), alone_min: Math.round((x.ts - aloneSince(at)) / 60) };
    if (below < PH.ONE_PUMP_BELOW_F) return v("ok", `the tank is within ${PH.ONE_PUMP_BELOW_F} °F of the curve in force (${r1(T(x))} °F against ${r1(target)} °F)`, m);
    if (fell < PH.ONE_PUMP_FALL_F) {
      return v("ok", `the tank is ${r1(below)} °F below the curve in force but ${fell >= 0 ? `fell only ${r1(fell)} °F` : `rose ${r1(-fell)} °F`} ` +
        `in ${fallMin} min (one pump is holding or gaining)`, m);
    }
    const lead = pumpAt(pumpId, x.ts);
    if (!lead || !lead.online) return v("unknown", `not judged: ${lead ? "its pump was offline" : "no mirror reading of its pump"} at ${etClock(x.ts)} (blind)`, m);
    if (!heating(lead) && !defrosting(lead)) return v("ok", `stage ${stage} is called but its pump reports ${lead.state ?? "no state"}, not heating (stage_unserved's case)`, m);
    // the capacity left out: a mapped pump that is online and idle. Faulted or running is not idle; offline or unread is blind
    let idle: string | null = null, blind: string | null = null, busy: string | null = null;
    for (const [s, id] of others) {
      const r = pumpAt(id, x.ts);
      if (!r || !r.online) blind ??= `${r ? `${id} (stage ${s}) was offline` : `no mirror reading of ${id} (stage ${s})`} at ${etClock(x.ts)}`;
      else if (idleish(r)) idle ??= `${id} (stage ${s})`;
      else busy ??= `${id} (stage ${s}) reports ${r.state ?? "no state"}`;
    }
    if (!idle) return blind ? v("unknown", `not judged: ${blind} (blind)`, m) : v("ok", `no idle pump to add: ${busy}`, m);
    return v("tripped", `is carrying stage ${stage} alone and losing: called alone for ${m.alone_min} min with its pump engaged (${lead.state}), the tank fell ${r1(fell)} °F in ${fallMin} min ` +
      `to ${r1(T(x))} °F, ${r1(below)} °F below the curve in force (${r1(target)} °F at ${r1(O(x))} °F outdoor), while ${idle} is online and idle: not faulted, ` +
      `not switched off, and not called (the HBX adds the lag stage only after lagT of continuous call)`, m);
  };
  const latest = judge(k);
  if (latest.state !== "tripped") return latest;
  for (let n = 1; n < PH.ONE_PUMP_POLLS; n++) {
    const w = k - n >= 0 ? judge(k - n) : null;
    if (!w || w.state === "unknown") return v("unknown", `losing at ${etClock(last.ts)}, but the poll before it is unknown (${w?.reason ?? "no earlier poll"})`, latest.metrics);
    if (w.state === "ok") {
      return v("ok", `losing at ${etClock(last.ts)}, but not for ${PH.ONE_PUMP_POLLS} polls in a row yet (the poll before: ${w.reason})`, latest.metrics);
    }
  }
  return v("tripped", `${latest.reason}. That held on ${PH.ONE_PUMP_POLLS} HBX polls in a row`, latest.metrics);
}

/**
 * one_pump_losing for every stage in the STAGE_PUMP_MAP, one verdict per stage's pump in stage order: with HBX rotation
 * either pump can be the one carrying the call. `isOpen` = whether that pump's episode is open (PumpHealthWatch.isOpen).
 */
export function onePumpLosingVerdicts(stageMap: Record<string, string>, readings: Record<string, PumpReading[]>, tank: TankReading[], curves: CurveVersion[],
  stopped: StoppedPump[], now: number, isOpen: (pumpId: string) => boolean = () => false): Verdict[] {
  return Object.entries(stageMap).map(([stage, pumpId]) => evaluateOnePumpLosing(stage, pumpId, stageMap, readings, tank, curves, stopped, now, isOpen(pumpId)));
}

// ── episodes ──────────────────────────────────────────────────────────────────────────────────────────────────────────
export interface HealthEvent { kind: "open" | "close"; check: CheckKind; pumpId: string; title: string; body: string }

/** Edge-triggered episodes over the verdicts: tripped opens once, ok closes, unknown moves nothing (stagewatch's rule). */
export class PumpHealthWatch {
  private open = new Set<string>();
  private last = new Map<string, Verdict>();
  constructor(private names: Record<string, string> = {}) {}
  /** pump id → display name (the hub's), used in titles */
  setNames(n: Record<string, string>): void { this.names = n; }
  private key = (c: CheckKind, p: string) => `${c}\u0000${p}`;
  /** Re-adopt episodes still open in the DB, so they close (not re-open) when the condition clears. */
  restore(open: { check: CheckKind; pumpId: string }[]): void { for (const o of open) this.open.add(this.key(o.check, o.pumpId)); }
  isOpen(c: CheckKind, p: string): boolean { return this.open.has(this.key(c, p)); }

  step(verdicts: Verdict[]): HealthEvent[] {
    const out: HealthEvent[] = [];
    for (const x of verdicts) {
      const k = this.key(x.kind, x.pumpId);
      this.last.set(k, x);
      const label = this.names[x.pumpId] ?? x.pumpId;
      if (x.state === "tripped") {
        if (!this.open.has(k)) {
          this.open.add(k);
          out.push({ kind: "open", check: x.kind, pumpId: x.pumpId, title: `${label}: ${TITLES[x.kind]}`, body: `${label} ${x.reason}. No fault code is active — this is what the pump-health check exists to catch.` });
        }
      } else if (x.state === "ok") {
        if (this.open.has(k)) {
          this.open.delete(k);
          out.push({ kind: "close", check: x.kind, pumpId: x.pumpId, title: `${label}: ${TITLES[x.kind]} cleared`, body: x.reason });
        }
      }
    }
    return out;
  }

  status(): Record<string, Record<string, { state: VerdictState; open: boolean; reason: string; metrics: Record<string, number | null> }>> {
    const out: ReturnType<PumpHealthWatch["status"]> = {};
    for (const [k, x] of this.last) {
      const [c, p] = k.split("\u0000");
      (out[p] ??= {})[c] = { state: x.state, open: this.open.has(k), reason: x.reason, metrics: x.metrics };
    }
    return out;
  }
}

const TITLES: Record<CheckKind, string> = {
  running_no_lift: "running but not lifting water temperature",
  heating_no_draw: "reports heating but draws no power",
  idle_draw: "idle but drawing power",
  defrost_overlong: "stuck in defrost",
  called_tank_flat: "called and heating but the tank is flat",
  stage_never_called: "tank below target for 2 h but never called",
  one_pump_losing: "heating alone and losing the tank while the other pump idles",
};

/** PUMP_HEALTH_LIVE env: comma-separated check kinds the owner has promoted to paging. Unknown names are reported. */
export function parseLiveChecks(raw: string | undefined): { live: Set<CheckKind>; error: string | null } {
  const live = new Set<CheckKind>();
  const bad: string[] = [];
  for (const s of (raw ?? "").split(",").map((x) => x.trim()).filter(Boolean)) {
    if ((CHECK_KINDS as readonly string[]).includes(s)) live.add(s as CheckKind); else bad.push(s);
  }
  return { live, error: bad.length ? `PUMP_HEALTH_LIVE ignored unknown check(s): ${bad.join(", ")}` : null };
}
/** alert_episodes kind: shadow checks are `shadow_pump_<check>` (logged, never paged); a promoted one `pump_<check>`. */
export const episodeKind = (c: CheckKind, live: boolean) => `${live ? "" : "shadow_"}pump_${c}`;
export function parseEpisodeKind(kind: string): { check: CheckKind; live: boolean } | null {
  const m = /^(shadow_)?pump_(.+)$/.exec(kind);
  return m && (CHECK_KINDS as readonly string[]).includes(m[2]) ? { check: m[2] as CheckKind, live: !m[1] } : null;
}

/**
 * The checks this tick's verdicts actually judged: an "unknown" verdict judged nothing. index.ts accumulates these after
 * the alert restore, because the checks read DIFFERENT sources — the mirror (readings / span_readings) for the four
 * per-pump checks and called_tank_flat, the HBX series for stage_never_called — and either can be blind while the other
 * answers. One flag for all of them (#257) let a stage-2 verdict release a re-adopted, unheard pump_idle_draw row that
 * no mirror check had looked at yet, and alerts.retry re-paged it unevaluated.
 */
export function evaluatedChecks(verdicts: Verdict[]): Set<CheckKind> {
  const out = new Set<CheckKind>();
  for (const x of verdicts) if (x.state !== "unknown") out.add(x.kind);
  return out;
}
/**
 * alerts.retry's gate for a promoted pump_* row adopted at restore: re-sent only once ITS check has judged its own data
 * since the restore, so a resolved incident is closed by that judgement instead of re-paged. `evaluated` is the union of
 * evaluatedChecks over the ticks since the restore. A kind no check owns any more waits for any check at all.
 */
export function pumpRetryAllowed(kind: string, evaluated: ReadonlySet<CheckKind>): boolean {
  const p = parseEpisodeKind(kind);
  return p ? evaluated.has(p.check) : evaluated.size > 0;
}

// ── daily rollup ──────────────────────────────────────────────────────────────────────────────────────────────────────
export interface BinAcc { deg_h: number; kwh: number; run_h: number }
export interface DayMetrics {
  kwh: number;               // SPAN-metered, whole day (|W| integrated over gaps ≤ 120 s)
  kwh_heating: number;       // of which while the pump reported heating
  span_coverage: number;     // fraction of the day the SPAN integration covers
  reading_coverage: number;  // same for the mirror readings
  run_h: number;
  starts: number;
  max_starts_60min: number;
  defrosts: number;
  defrost_min: number;
  longest_defrost_min: number;
  mean_dt_c: number | null;  // while heating
  mean_ambient_c: number | null;
  /** lift index Σ(ΔT·h)/Σ kWh while heating — a RELATIVE heat-per-kWh index (no flow meter) */
  lift_index: number | null;
  bins: Record<string, BinAcc>; // by 5 °C outdoor bin (floor), e.g. "-5", "0", "5"
}

const binOf = (c: number) => String(Math.floor(c / TREND.BIN_C) * TREND.BIN_C);

/** One pump's day [fromS, toS) from mirror readings + its SPAN circuit (both ascending, Pi clock). */
export function rollupDay(readings: PumpReading[], span: SpanSample[], fromS: number, toS: number): DayMetrics {
  const rd = readings.filter((r) => r.ts >= fromS && r.ts < toS);
  const sp = span.filter((s) => s.ts >= fromS && s.ts < toS && s.power_w != null && Number.isFinite(s.power_w));
  const bins: Record<string, BinAcc> = {};
  let runS = 0, readS = 0, starts = 0, defrosts = 0, defrostS = 0, longestS = 0, curDefrost = 0, dtSum = 0, dtN = 0, ambSum = 0, ambN = 0;
  const startTs: number[] = [];
  for (let i = 0; i < rd.length; i++) {
    const r = rd[i], next = rd[i + 1];
    const dt = next && next.ts - r.ts <= PH.MAX_READING_GAP_S ? next.ts - r.ts : 0;
    readS += dt;
    if (r.ambient_c != null) { ambSum += r.ambient_c; ambN++; }
    const prev = rd[i - 1];
    const contiguous = !!prev && r.ts - prev.ts <= PH.MAX_READING_GAP_S;
    if (heating(r)) {
      runS += dt;
      if (contiguous && !heating(prev) && !defrosting(prev)) { starts++; startTs.push(r.ts); }
      if (r.inlet_c != null && r.outlet_c != null) {
        const d = r.outlet_c - r.inlet_c;
        dtSum += d; dtN++;
        if (r.ambient_c != null) {
          const b = (bins[binOf(r.ambient_c)] ??= { deg_h: 0, kwh: 0, run_h: 0 });
          b.deg_h += (d * dt) / 3600; b.run_h += dt / 3600;
        }
      }
    }
    if (defrosting(r)) {
      if (!contiguous || !defrosting(prev)) { defrosts++; curDefrost = 0; }
      defrostS += dt; curDefrost += dt; longestS = Math.max(longestS, curDefrost);
    }
  }
  // SPAN energy, attributed to the state of the newest reading at or before each sample (within the reading gap)
  let kwh = 0, kwhHeat = 0, spanS = 0, j = 0;
  for (let i = 0; i + 1 < sp.length; i++) {
    const dt = sp[i + 1].ts - sp[i].ts;
    if (dt > PH.MAX_SPAN_GAP_S) continue;
    const e = (Math.abs(sp[i].power_w as number) * dt) / 3.6e6;
    kwh += e; spanS += dt;
    while (j + 1 < rd.length && rd[j + 1].ts <= sp[i].ts) j++;
    const r = rd[j];
    if (r && r.ts <= sp[i].ts && sp[i].ts - r.ts <= PH.MAX_READING_GAP_S && heating(r)) {
      kwhHeat += e;
      if (r.ambient_c != null && r.inlet_c != null && r.outlet_c != null) (bins[binOf(r.ambient_c)] ??= { deg_h: 0, kwh: 0, run_h: 0 }).kwh += e;
    }
  }
  let max60 = 0;
  for (let a = 0, b = 0; b < startTs.length; b++) { while (startTs[b] - startTs[a] > 3600) a++; max60 = Math.max(max60, b - a + 1); }
  const degH = Object.values(bins).reduce((s, b) => s + b.deg_h, 0);
  const binKwh = Object.values(bins).reduce((s, b) => s + b.kwh, 0);
  const round = (x: number, d = 3) => Math.round(x * 10 ** d) / 10 ** d;
  for (const b of Object.values(bins)) { b.deg_h = round(b.deg_h); b.kwh = round(b.kwh); b.run_h = round(b.run_h); }
  return {
    kwh: round(kwh), kwh_heating: round(kwhHeat), span_coverage: round(spanS / (toS - fromS)), reading_coverage: round(readS / (toS - fromS)),
    run_h: round(runS / 3600), starts, max_starts_60min: max60, defrosts, defrost_min: round(defrostS / 60, 1), longest_defrost_min: round(longestS / 60, 1),
    mean_dt_c: dtN ? round(dtSum / dtN, 2) : null, mean_ambient_c: ambN ? round(ambSum / ambN, 1) : null,
    lift_index: binKwh > 0.2 ? round(degH / binKwh) : null, bins,
  };
}

// ── trend ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
export interface DayRow { day: string; pumpId: string; m: DayMetrics }
export interface BinDrift { bin: string; pct: number; cur_run_h: number; base_run_h: number }
export interface PumpTrend { lift_drift: BinDrift | null; flags: string[] }
export interface TrendOut { pumps: Record<string, PumpTrend>; twin: (BinDrift & { pumps: [string, string] }) | null; twin_flag: boolean; through_day: string | null }

const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
function pool(rows: DayRow[], pumpId: string, from: string, toIncl: string): Record<string, BinAcc> {
  const out: Record<string, BinAcc> = {};
  for (const r of rows) {
    if (r.pumpId !== pumpId || r.day < from || r.day > toIncl) continue;
    for (const [b, x] of Object.entries(r.m.bins ?? {})) {
      const o = (out[b] ??= { deg_h: 0, kwh: 0, run_h: 0 });
      o.deg_h += x.deg_h; o.kwh += x.kwh; o.run_h += x.run_h;
    }
  }
  return out;
}
const idx = (b: BinAcc | undefined) => (b && b.kwh > 0 && b.run_h >= TREND.MIN_RUN_H ? b.deg_h / b.kwh : null);

/**
 * Per pump: the trailing 7-day pooled lift index vs that pump's own 14 days before it, same 5 °C outdoor bin, ≥ 2 run-h on
 * each side — the bin with the largest |drift| is reported; ≤ −20 % flags (measured noise max 12.7 %). Twin: the p1/p2
 * index ratio vs its own baseline ratio (the twins are NOT equal — pump1 sits ~16 % below pump2), ≥ 20 % either way.
 * short_cycling: > 6 starts in any 60 min on the newest day (measured max 4).
 */
export function trend(rows: DayRow[], pumpIds: string[], throughDay: string): TrendOut {
  const curFrom = addDays(throughDay, -(TREND.CUR_DAYS - 1));
  const baseTo = addDays(curFrom, -1), baseFrom = addDays(curFrom, -TREND.BASE_DAYS);
  const pumps: Record<string, PumpTrend> = {};
  const cur: Record<string, Record<string, BinAcc>> = {}, base: Record<string, Record<string, BinAcc>> = {};
  for (const p of pumpIds) {
    cur[p] = pool(rows, p, curFrom, throughDay); base[p] = pool(rows, p, baseFrom, baseTo);
    let worst: BinDrift | null = null;
    for (const b of Object.keys(cur[p])) {
      const c = idx(cur[p][b]), bl = idx(base[p][b]);
      if (c == null || bl == null || bl <= 0) continue;
      const pct = Math.round((c / bl - 1) * 1000) / 10;
      if (!worst || Math.abs(pct) > Math.abs(worst.pct)) worst = { bin: b, pct, cur_run_h: Math.round(cur[p][b].run_h * 10) / 10, base_run_h: Math.round(base[p][b].run_h * 10) / 10 };
    }
    const flags: string[] = [];
    if (worst && worst.pct <= -TREND.DRIFT_PCT) flags.push("lift_drift");
    const newest = rows.find((r) => r.pumpId === p && r.day === throughDay);
    if (newest && newest.m.max_starts_60min > TREND.SHORT_CYCLE_STARTS_60) flags.push("short_cycling");
    pumps[p] = { lift_drift: worst, flags };
  }
  let twin: TrendOut["twin"] = null;
  if (pumpIds.length === 2) {
    const [a, b] = pumpIds;
    for (const bin of Object.keys(cur[a] ?? {})) {
      const ca = idx(cur[a][bin]), cb = idx(cur[b]?.[bin]), ba = idx(base[a]?.[bin]), bb = idx(base[b]?.[bin]);
      if (ca == null || cb == null || ba == null || bb == null || cb <= 0 || bb <= 0 || ba <= 0) continue;
      const pct = Math.round(((ca / cb) / (ba / bb) - 1) * 1000) / 10;
      if (!twin || Math.abs(pct) > Math.abs(twin.pct)) {
        twin = { bin, pct, cur_run_h: Math.round(Math.min(cur[a][bin].run_h, cur[b][bin].run_h) * 10) / 10,
          base_run_h: Math.round(Math.min(base[a][bin].run_h, base[b][bin].run_h) * 10) / 10, pumps: [a, b] };
      }
    }
  }
  return { pumps, twin, twin_flag: !!twin && Math.abs(twin.pct) >= TREND.DRIFT_PCT, through_day: throughDay };
}

// ── days + digest ─────────────────────────────────────────────────────────────────────────────────────────────────────
const ET = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" });
/** The America/New_York calendar day of an epoch-seconds instant, "YYYY-MM-DD". */
export const etDay = (s: number) => ET.format(s * 1000).slice(0, 10);
/** Local hour (0–23) in America/New_York. */
export const etHour = (s: number) => Number(ET.format(s * 1000).slice(-2));
/** Epoch seconds of local midnight starting `day` in America/New_York (EDT 04:00Z or EST 05:00Z). */
export function etDayStart(day: string): number {
  for (const h of [4, 5]) {
    const t = Date.parse(`${day}T0${h}:00:00Z`);
    if (ET.format(t) === `${day}, 00`) return t / 1000;
  }
  return Date.parse(`${day}T05:00:00Z`) / 1000;
}

export interface EpisodeLine { kind: string; pumpId: string | null; title: string; started_at: string; cleared_at: string | null }
/** The daily digest email: yesterday per pump, drift flags, shadow episodes of the last 24 h, current check states. */
export function digest(day: string, rows: DayRow[], t: TrendOut, episodes: EpisodeLine[], status: ReturnType<PumpHealthWatch["status"]>,
  names: Record<string, string>, live: Set<CheckKind>): { title: string; body: string; html: string } {
  const lines: string[] = [];
  const flagged = Object.values(t.pumps).some((p) => p.flags.length) || t.twin_flag;
  const opened = episodes.length;
  lines.push(`Pump health for ${day} (America/New_York). Checks are SHADOW unless listed as live: ${live.size ? [...live].join(", ") : "none live"}.`, "");
  for (const r of rows.filter((x) => x.day === day)) {
    const m = r.m;
    const tr = t.pumps[r.pumpId];
    lines.push(`${names[r.pumpId] ?? r.pumpId}: ${m.kwh.toFixed(1)} kWh (${m.kwh_heating.toFixed(1)} heating), ${m.run_h.toFixed(1)} h run, ${m.starts} starts (max ${m.max_starts_60min}/h), ` +
      `${m.defrosts} defrosts / ${m.defrost_min} min (longest ${m.longest_defrost_min}), mean ΔT ${m.mean_dt_c ?? "—"} °C, outdoor ${m.mean_ambient_c ?? "—"} °C, ` +
      `lift index ${m.lift_index ?? "—"} ΔT·h/kWh. Coverage: readings ${Math.round(m.reading_coverage * 100)} %, SPAN ${Math.round(m.span_coverage * 100)} %.`);
    if (tr?.lift_drift) lines.push(`   7-day vs own 14-day baseline at ${tr.lift_drift.bin} °C: ${tr.lift_drift.pct > 0 ? "+" : ""}${tr.lift_drift.pct} % (${tr.lift_drift.cur_run_h} h vs ${tr.lift_drift.base_run_h} h)${tr.flags.includes("lift_drift") ? "  ⚠ DRIFT" : ""}`);
    else lines.push(`   7-day vs 14-day baseline: not enough run-hours in a shared outdoor bin yet (≥ ${TREND.MIN_RUN_H} h each side).`);
    if (tr?.flags.includes("short_cycling")) lines.push(`   ⚠ SHORT CYCLING: ${m.max_starts_60min} starts in one hour (measured normal ≤ 4).`);
  }
  if (t.twin) lines.push("", `Twin (p1/p2 lift ratio vs its baseline) at ${t.twin.bin} °C: ${t.twin.pct > 0 ? "+" : ""}${t.twin.pct} %${t.twin_flag ? "  ⚠ DRIFT" : ""}`);
  else lines.push("", "Twin comparison: the pumps have not shared an outdoor bin with enough run-hours yet.");
  lines.push("", opened ? `Pump-health episodes opened in the last 24 h (${opened}):` : "No pump-health episodes in the last 24 h.");
  for (const e of episodes) lines.push(`  • ${e.started_at.slice(0, 16).replace("T", " ")}Z ${e.title}${e.cleared_at ? ` (cleared ${e.cleared_at.slice(11, 16)}Z)` : " — STILL OPEN"}${e.kind.startsWith("shadow_") ? " [shadow]" : ""}`);
  const openNow = Object.entries(status).flatMap(([p, cs]) => Object.entries(cs).filter(([, x]) => x.open).map(([c]) => `${names[p] ?? p} ${c}`));
  if (openNow.length) lines.push("", `Open right now: ${openNow.join(", ")}.`);
  lines.push("", "Thresholds and the data behind them: knowledge/reference/pump-health-baseline-20261019.md. Promote a check with PUMP_HEALTH_LIVE.");
  const title = `A2W pump health ${day}: ${flagged ? "drift flagged" : opened ? `${opened} shadow episode(s)` : "normal"}`;
  return { title, body: lines.join("\n"), html: digestHtml(day, rows.filter((x) => x.day === day), t, episodes, openNow, names, flagged) };
}

/**
 * The digest as a skimmable email (owner 2026-10-20: the text version was "really hard to skim"): a verdict banner,
 * one plain-English sentence, then the pumps side by side with the numbers that matter. Technical notes go last.
 */
function digestHtml(day: string, rows: DayRow[], t: TrendOut, episodes: EpisodeLine[], openNow: string[],
                    names: Record<string, string>, flagged: boolean): string {
  const nm = (id: string) => names[id] ?? id;
  const when = new Date(`${day}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
  const issues: string[] = [];
  for (const r of rows) {
    const tr = t.pumps[r.pumpId];
    if (tr?.flags.includes("lift_drift") && tr.lift_drift) issues.push(`${nm(r.pumpId)} is getting ${Math.abs(tr.lift_drift.pct)} % ${tr.lift_drift.pct < 0 ? "less" : "more"} heat per kWh than its own two-week baseline.`);
    if (tr?.flags.includes("short_cycling")) issues.push(`${nm(r.pumpId)} started ${r.m.max_starts_60min} times in one hour (normal is 4 or fewer).`);
  }
  if (t.twin_flag && t.twin) issues.push(`The two pumps' efficiency has moved ${Math.abs(t.twin.pct)} % apart relative to each other.`);
  if (openNow.length) issues.push(`Still open: ${openNow.join(", ")}.`);
  const b = flagged ? { label: "NEEDS A LOOK · efficiency drift", ...C.attention }
    : episodes.length ? { label: `FYI · ${episodes.length} test-mode episode${episodes.length === 1 ? "" : "s"}`, ...C.info }
    : { label: "✅ ALL NORMAL", ...C.resolved };
  const share = rows.length === 2 && rows[0].m.run_h + rows[1].m.run_h > 0
    ? (() => { const [a, c] = rows[0].m.run_h >= rows[1].m.run_h ? [rows[0], rows[1]] : [rows[1], rows[0]];
               return a.m.run_h > c.m.run_h * 1.25 ? ` ${nm(a.pumpId)} did more of the work (${a.m.run_h.toFixed(1)} h vs ${c.m.run_h.toFixed(1)} h).` : ""; })()
    : "";
  const sentence = issues.length ? issues.join(" ") : `Both pumps ran normally.${share}`;

  const n = (v: number | null | undefined, d = 1) => (v == null ? "—" : v.toFixed(d));
  const trend = (id: string) => {
    const d = t.pumps[id]?.lift_drift;
    if (!d) return "—";
    const warn = t.pumps[id]?.flags.includes("lift_drift");
    return `${d.pct > 0 ? "+" : ""}${d.pct} %${warn ? " ⚠" : ""}`;
  };
  const metrics: [string, (r: DayRow) => string][] = [
    ["Electricity", (r) => `${n(r.m.kwh)} kWh`],
    ["Run time", (r) => `${n(r.m.run_h)} h`],
    ["Starts", (r) => `${r.m.starts}`],
    ["Most starts in 1 h", (r) => `${r.m.max_starts_60min}`],
    ["Defrosts", (r) => r.m.defrosts ? `${r.m.defrosts} · ${Math.round(r.m.defrost_min)} min` : "none"],
    ["Avg outdoor", (r) => r.m.mean_ambient_c == null ? "—" : `${Math.round(r.m.mean_ambient_c * 9 / 5 + 32)} °F`],
    ["Efficiency trend", (r) => trend(r.pumpId)],
  ];
  const th = (x: string, al = "right") => `<th style="text-align:${al};font-size:12px;color:${C.ink2};font-weight:600;padding:6px 0 6px 10px;border-bottom:2px solid ${C.rule}">${esc(x)}</th>`;
  const td = (x: string, al = "right", bold = false) => `<td style="text-align:${al};font-size:14px;padding:7px 0 7px 10px;border-bottom:1px solid ${C.rule};${bold ? "font-weight:600;" : ""}color:${al === "left" ? C.ink2 : C.ink}">${esc(x)}</td>`;
  const table = rows.length
    ? `<table role="presentation" cellpadding="0" cellspacing="0" style="border-collapse:collapse;width:100%;margin:0 0 16px">` +
      `<tr>${th("", "left")}${rows.map((r) => th(nm(r.pumpId).replace(/^Heat Pump\s*/i, "HP "))).join("")}</tr>` +
      metrics.map(([label, f]) => `<tr>${td(label, "left")}${rows.map((r) => td(f(r), "right", true)).join("")}</tr>`).join("") +
      `</table>`
    : "";
  const eps = episodes.length
    ? `<div style="font-size:12px;font-weight:700;letter-spacing:.04em;color:${C.muted};margin:0 0 4px">EPISODES (LAST 24 H)</div><ul style="margin:0 0 14px;padding-left:18px;font-size:13px;line-height:1.45;color:${C.ink2}">` +
      episodes.map((e) => `<li>${esc(e.title)}${e.cleared_at ? " · cleared" : " · <b>still open</b>"}${e.kind.startsWith("shadow_") ? " · test mode" : ""}</li>`).join("") + `</ul>`
    : "";
  const tech = `<p style="margin:0;font-size:12px;line-height:1.45;color:${C.muted}">Efficiency trend: heat delivered per kWh over the last ` +
    `7 days vs the pump's own 2-week baseline, at the same outdoor temperature (— = not enough run time yet). Normal starts: 4 or fewer per hour. Checks run in test mode until promoted with PUMP_HEALTH_LIVE; thresholds in ` +
    `knowledge/reference/pump-health-baseline-20261019.md.</p>`;
  return shell(
    `<div style="display:inline-block;background:${b.bg};color:${b.fg};font-size:12px;font-weight:700;letter-spacing:.04em;padding:5px 9px;border-radius:4px;margin:4px 0 10px">${esc(b.label)}</div>` +
    `<h1 style="font-size:21px;line-height:1.25;margin:0 0 8px;font-weight:700">Heat pump health · ${esc(when)}</h1>` +
    `<p style="font-size:16px;line-height:1.45;margin:0 0 16px">${esc(sentence)}</p>` +
    (flagged ? `<div style="border-left:4px solid #c98a00;background:${C.tile};padding:10px 12px;margin:0 0 16px;border-radius:0 6px 6px 0">` +
      `<div style="font-size:12px;font-weight:700;letter-spacing:.04em;color:${C.ink2};margin-bottom:3px">WHAT TO DO</div>` +
      `<div style="font-size:16px;line-height:1.4">Nothing today. If it is still flagged after a week, ask the installer to check the outdoor coil, ` +
      `the water flow and the refrigerant charge.</div></div>` : "") +
    table + eps + tech +
    footer("A2W planner", new Date(), flagged ? "You got this because a pump's efficiency has drifted from its own baseline." : "Daily pump report."));
}
