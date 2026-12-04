/**
 * @purpose LAG HOLD (owner design, 2026-12-03): never a cold tank from waiting on the second heat pump, and no second-pump
 * run on a small dip. The HBX is to call the lag stage early (lagT ≈ 10 min, an owner setting on the device), and A2W
 * holds the LAG pump's own setpoint lower, so that pump starts on its own thermostat only once its return has fallen
 * LAG_HOLD_DEPTH_F under the curve in force. This module is the decision, per pump: `track` (the normal Phase B
 * setpoint) or `hold` at a hold setpoint. Pure, no I/O. phaseb.ts runs it every cycle: SHADOW (default) records the
 * would-be hold on /health.phase_b.lag_hold and sends the normal value; LIVE sends the hold value to the held pump.
 *
 * Measured 2026-12-03 ET (31 °F outdoor, baseboard zone as load): the HBX honoured lagT 5 to the minute; a held pump
 * (setpoint 49 °C) started on its own within ~1 min of being called with its return at 108 °F — it self-starts when
 * return < setpoint − the reg 2010 differential (~5 °C ≈ 9 °F, RESTART_DIFF_F); an idle uncalled pump's inlet reads
 * cold (~50 °F, no flow) and jumps to loop temperature once called; the lead pump reached full power ~4 min after its
 * call; and the tank sensor fell 125 → 112 °F in ~3 min as a cold zone's water returned, then held. So no release here
 * reads a single poll: the deep-deficit rule needs two polls in a row, and the trend rule is one_pump_losing's
 * (≥ 8 °F under and falling ≥ 3 °F per 20 min on two polls).
 *
 * HOLD only the pump on a stage that is NOT the current lead, and only while the lead pump is healthy and engaged
 * (heating or defrost). The lead is the one mapped stage called at the newest HBX poll; with more than one called, the
 * stage that was called alone most recently in this unbroken call (HBX rotation lets either stage lead). The caller
 * hands in the last POLL_WINDOW_MIN (180 min) of polls, so the poll that shows the lead alone is still there on a long
 * two-stage call; with 45 min the lead was lost once both relays had been closed that long (2026-10-17 21:40 in the
 * replay). Both relays closed for longer than the window is still "not known" ⇒ track.
 *   hold °C = ceil(°C of (target − depth + RESTART_DIFF_F)), never below MIN_C (Phase B's 45 °C floor), never above the
 *   tracking setpoint. Rounded UP: the held pump then starts at a dip no deeper than `depth`. Not below tracking →
 *   there is nothing to hold, and the pump tracks.
 * TRACK (release) at once when: an owner boost, an identification probe or an excursion block (DHW pre-boost, sanitize,
 * bank, storm) is in force; the lead pump is faulted, offline, switched off by a person (#212), has a stage episode
 * open, or is not engaged; one_pump_losing is tripped or open for the lead pump; the tank is ≥ DEEP_DEFICIT_F under the
 * curve in force on two consecutive polls; the tank is stuck under (below); or anything needed is stale or unknown (HBX
 * reading older than MAX_SLX_GAP_S, relays or tank missing, which stage leads not known, curve unknown, hub state
 * unverifiable). Unknown ⇒ track: every failure adds heat. Beyond this module the same holds: a planner, hub or cloud
 * that dies lets the Pi's lease revert the pump to its 52 °C baseline, and a Pi that dies leaves a held pump that still
 * starts on its own thermostat. one_pump_losing's own blindness is NOT a release: what blinds it (HBX series, curve)
 * blinds this decision directly, and its mirror pump readings are replaced here by the hub's live frame.
 *
 * STUCK UNDER (stuck_under; owner 2026-12-03: the tank must never sit below target for ~30 min without both pumps). The
 * replay at lagT 5 found calls where the held pump waited 30–40 min with the tank 6–8 °F under target: above its own
 * start (hold − 9 °F) and above the 12 °F deep deficit, so nothing released it. The time cap: the tank MORE than
 * stuckUnderF (LAG_HOLD_STUCK_UNDER_F, 3 °F = the HBX's ±2 °F band + 1) under the curve in force at every poll of the
 * last stuckUnderMin (LAG_HOLD_STUCK_UNDER_MIN, 20 min) of this call ⇒ track. It reads the deep-deficit rule's tank,
 * target and subtraction: today's target against each poll's tank. The run goes back from the newest poll and is ended
 * only by evidence: a poll with no stage called (the call began after it) or a tank reading back within stuckUnderF.
 * A poll without a tank reading or without relays, and a hole in the series, do not end it; and when the polls on hand
 * stop before either is found (a long outage, a new database), where the run began is unknown ⇒ track. Missing data
 * never delays this release. 20 min on the polls + up to one poll before the first reading + one cycle to write is the
 * owner's ~30. Checked after the deep deficit and before the hot-water draw.
 *
 * HOT WATER FLOWING (dhwDraw, from dhwflow.ts; owner 2026-12-03: a shower must never go cold). Checked LAST of the
 * releases, after every one above and before the hold: while a hot-water draw is active and the tank is under the curve
 * in force by ANY amount (the same tank and target the deep-deficit rule reads), track — one poll is enough, there is no
 * 12 °F. With the tank at or above the curve there is nothing to recover and the hold stands. The signal can only
 * release: absent, null, not active, stale or unknown leaves every rule above exactly as it was, and it never holds.
 *
 * LEARNED SHOWER WINDOW (showerWindow, from shower-window.ts; owner 2026-12-04). Checked right after the excursions: in
 * an hour the hot-water meter says a shower is likely (or when that is unknown) every pump tracks, so the tank is kept
 * topped up BEFORE the water runs; most cold showers on the Nov 22–30 replay started from a tank already pulled down.
 * Outside those hours, or with the window off, every rule here is exactly as it was.
 */

export const LH = {
  /** LAG_HOLD_DEPTH_F default: how deep a dip under the curve in force one pump handles alone */
  DEPTH_F: 8,
  DEPTH_MIN_F: 4,
  /** below DEEP_DEFICIT_F, so the held pump's own start always comes before the planner's deep-deficit release */
  DEPTH_MAX_F: 11,
  /** the pump's restart differential (reg 2010, ~5 °C): it starts when return < setpoint − this. Measured 2026-12-03 */
  RESTART_DIFF_F: 9,
  /** release when the tank is this far under the curve in force … */
  DEEP_DEFICIT_F: 12,
  /** … on this many consecutive HBX polls (the code reads the newest poll and the one before it) */
  DEEP_POLLS: 2,
  /** LAG_HOLD_STUCK_UNDER_F default: release when the tank has been MORE than this far under the curve in force … */
  STUCK_UNDER_F: 3,
  STUCK_UNDER_F_LO: 1,
  /** below DEEP_DEFICIT_F: from 12 °F the deep-deficit rule has already released on the second poll */
  STUCK_UNDER_F_HI: 11,
  /** LAG_HOLD_STUCK_UNDER_MIN default: … at every poll of this many minutes of one call */
  STUCK_UNDER_MIN: 20,
  /** two poll periods: like every release here, never a single poll */
  STUCK_UNDER_MIN_LO: 10,
  STUCK_UNDER_MIN_HI: 60,
  /** a 5-min poll lands a few seconds either side of the mark (pumphealth's ONE_PUMP_POLL_SLACK_S) */
  POLL_SLACK_S: 60,
  /**
   * The minutes of HBX polls a decision is handed (index.ts lagHoldSignals; the replay's default). It bounds how long
   * both relays may be closed with the lead still known, and must cover STUCK_UNDER_MIN_HI. ~37 rows of slx_readings.
   */
  POLL_WINDOW_MIN: 180,
  /** an HBX reading older than this, or a gap longer than this between polls, is stale (pumphealth's MAX_SLX_GAP_S) */
  MAX_SLX_GAP_S: 450,
  /** Phase B never sends below this (phaseb.ts FLOOR_C; the Pi's unattended floor) */
  MIN_C: 45,
  /** live: a hold counts as "in force" for the alarms and I1 only while the Phase B cycle that decided it is this recent */
  FRESH_MS: 12 * 60_000,
} as const;

export type LagHoldMode = "off" | "shadow" | "live";

export interface LagHoldConfig { mode: LagHoldMode; depthF: number; stuckUnderF: number; stuckUnderMin: number; errors: string[] }

/**
 * LAG_HOLD (off | shadow | live; default shadow — live is the owner's call), LAG_HOLD_DEPTH_F (4–11, default 8) and the
 * stuck-under release: LAG_HOLD_STUCK_UNDER_F (1–11 °F, default 3) and LAG_HOLD_STUCK_UNDER_MIN (10–60 min, default 20).
 * An invalid value falls back to its default, with the reason. An unknown mode is shadow, never live.
 */
export function parseLagHoldConfig(env: Record<string, string | undefined>): LagHoldConfig {
  const errors: string[] = [];
  const raw = (env.LAG_HOLD ?? "").trim().toLowerCase();
  let mode: LagHoldMode = "shadow";
  if (raw === "off" || raw === "0") mode = "off";
  else if (raw === "live") mode = "live";
  else if (raw !== "" && raw !== "shadow") errors.push(`LAG_HOLD=${JSON.stringify(env.LAG_HOLD)} ignored — shadow`);
  const num = (name: string, dflt: number, lo: number, hi: number): number => {
    const v = env[name];
    if (v == null || v.trim() === "") return dflt;
    const n = Number(v);
    if (Number.isFinite(n) && n >= lo && n <= hi) return n;
    errors.push(`${name}=${JSON.stringify(v)} ignored (must be ${lo}–${hi}) — ${dflt}`);
    return dflt;
  };
  const depthF = num("LAG_HOLD_DEPTH_F", LH.DEPTH_F, LH.DEPTH_MIN_F, LH.DEPTH_MAX_F);
  const stuckUnderF = num("LAG_HOLD_STUCK_UNDER_F", LH.STUCK_UNDER_F, LH.STUCK_UNDER_F_LO, LH.STUCK_UNDER_F_HI);
  const stuckUnderMin = num("LAG_HOLD_STUCK_UNDER_MIN", LH.STUCK_UNDER_MIN, LH.STUCK_UNDER_MIN_LO, LH.STUCK_UNDER_MIN_HI);
  return { mode, depthF, stuckUnderF, stuckUnderMin, errors };
}

const fToC = (f: number) => ((f - 32) * 5) / 9;
const cToF = (c: number) => (c * 9) / 5 + 32;
const r1 = (v: number) => Math.round(v * 10) / 10;
/** float noise: 119.9 − 116.9 is 3.0000000000000142, and exactly 3 °F under is not "more than 3" */
const EPS = 1e-9;

/**
 * The hold setpoint in whole °C for a curve-in-force target: the smallest whole °C at or above
 * (target − depth + RESTART_DIFF_F), so the held pump starts at a dip of at most `depth`; then never below MIN_C and
 * never above the tracking setpoint. Equal to `trackC` means there is nothing to hold.
 */
export function holdSetpointC(targetF: number, trackC: number, depthF: number = LH.DEPTH_F): number {
  const raw = Math.ceil(fToC(targetF - depthF + LH.RESTART_DIFF_F) - 1e-9); // the epsilon: 49.000000001 is 49, not 50
  return Math.min(Math.max(raw, LH.MIN_C), trackC);
}

/** One HBX poll (slx_readings): the stage relays (index 0 = stage 1) and the tank. Seconds, the caller's clock. */
export interface LagHoldPoll { ts: number; tank_f: number | null; stages_called: boolean[] | null }
/** One pump from the hub's live frame, with what the stage watch holds open for its stage. */
export interface LagHoldPump {
  id: string;
  name?: string | null;
  online: boolean;
  /** the bridge's derived state: heating | idle | off | defrost | fault | cooling | offline */
  state?: string | null;
  /** #212: set while a PERSON has this pump's breaker off */
  deliberate_stop?: { since: number } | null;
  /** stagewatch has stage_unserved or fault_called open for the stage wired to this pump */
  stageEpisode?: boolean;
}
/** What index.ts reads for one decision — everything Phase B does not hold itself. */
export interface LagHoldSignals {
  /** STAGE_PUMP_MAP: HBX stage number → hub pump id */
  stageMap: Record<string, string>;
  /** the HBX polls of the last LH.POLL_WINDOW_MIN, ascending: which stage leads, the deep deficit, the stuck-under run */
  polls: LagHoldPoll[];
  /** the hub's live pumps, or null when the frame cannot stand in for them (`pumpsBlind` says why) */
  pumps: LagHoldPump[] | null;
  pumpsBlind?: string | null;
  /** pump ids whose one_pump_losing verdict is tripped or whose episode is open */
  losing: string[];
  /**
   * Hot water is being drawn (dhwflow.ts dhwDrawActive: the monitor's sample is fresh, connected, flowing, and has
   * flowed long enough to be a shower rather than a sink); `reason` reads "hot water has been flowing for N min".
   * null or absent = no such signal (the poller is dormant). It only ever adds a release.
   */
  dhwDraw?: { active: boolean; reason: string } | null;
  /**
   * The learned shower window (shower-window.ts): `in_window` or `unknown` release the hold (the HBX's own lagT staging
   * runs, so the tank is kept topped up in the hours a shower is likely); `outside`, `off`, null or absent change nothing.
   */
  showerWindow?: { state: "in_window" | "outside" | "unknown" | "off"; reason: string } | null;
}
export interface LagHoldInput extends LagHoldSignals {
  /** now, in seconds, on the polls' clock */
  nowS: number;
  /** the curve in force's output at the live outdoor, °F; null = not known */
  targetF: number | null;
  /** this cycle's normal Phase B setpoint, whole °C */
  trackC: number;
  /** an owner boost, an identification probe or an excursion block in force (what it is), else null */
  excursion: string | null;
  depthF?: number;
  /** the stuck-under release (LAG_HOLD_STUCK_UNDER_F / _MIN); absent or not a number = LH's defaults */
  stuckUnderF?: number;
  stuckUnderMin?: number;
}
export interface LagHoldPumpDecision { decision: "track" | "hold"; reason: string; would_send_c: number }
export interface LagHoldDecision {
  /** the stage leading the call and its pump; null without a call, or when the lead is not known */
  lead: { stage: string; pump: string } | null;
  target_f: number | null;
  /** the hold setpoint, when the decision got as far as computing it */
  hold_c: number | null;
  track_c: number;
  /** why nothing is held; null while a hold is decided */
  release: string | null;
  pumps: Record<string, LagHoldPumpDecision>;
}

/** Every pump tracks, for one reason (also Phase B's answer when the signals cannot be read at all). */
export function trackAll(pumpIds: string[], trackC: number, why: string, targetF: number | null = null,
  lead: LagHoldDecision["lead"] = null, holdC: number | null = null): LagHoldDecision {
  return {
    lead, target_f: targetF == null || !Number.isFinite(targetF) ? null : r1(targetF), hold_c: holdC, track_c: trackC, release: why,
    pumps: Object.fromEntries(pumpIds.map((id) => [id, { decision: "track" as const, reason: why, would_send_c: trackC }])),
  };
}

/** The decision for the pumps Phase B drives (`pumpIds`), one entry each. See the header for the rules. */
export function decideLagHold(i: LagHoldInput, pumpIds: string[]): LagHoldDecision {
  const depthF = i.depthF ?? LH.DEPTH_F;
  const stuckF = Number.isFinite(i.stuckUnderF) ? (i.stuckUnderF as number) : LH.STUCK_UNDER_F;
  const stuckMin = Number.isFinite(i.stuckUnderMin) ? (i.stuckUnderMin as number) : LH.STUCK_UNDER_MIN;
  const track = (why: string, lead: LagHoldDecision["lead"] = null, holdC: number | null = null) =>
    trackAll(pumpIds, i.trackC, why, i.targetF, lead, holdC);

  if (i.excursion) return track(`released: ${i.excursion}`);
  const sw = i.showerWindow;
  if (sw && (sw.state === "in_window" || sw.state === "unknown")) return track(`released: ${sw.reason}`);
  const mapped = Object.keys(i.stageMap);
  if (mapped.length < 2) return track("no second stage is mapped: there is no lag pump to hold");

  // the relays: a poll counts only with a state for EVERY mapped stage
  const usable = i.polls.filter((p) => p.stages_called != null && mapped.every((s) => typeof p.stages_called![Number(s) - 1] === "boolean"));
  const k = usable.length - 1;
  if (k < 0) return track("no HBX reading with the stage relays (unknown ⇒ track)");
  const ageS = i.nowS - usable[k].ts;
  if (ageS > LH.MAX_SLX_GAP_S) return track(`the newest HBX reading is ${Math.round(ageS / 60)} min old: stale (unknown ⇒ track)`);
  const calledAt = (p: LagHoldPoll) => mapped.filter((s) => p.stages_called![Number(s) - 1] === true);
  const now = calledAt(usable[k]);
  if (!now.length) return track("no stage is called");
  let leadStage: string | null = now.length === 1 ? now[0] : null;
  if (!leadStage) {
    // more than one stage called: the lead is the stage that was called ALONE most recently in this unbroken call
    for (let j = k - 1; j >= 0 && usable[j + 1].ts - usable[j].ts <= LH.MAX_SLX_GAP_S; j--) {
      const c = calledAt(usable[j]);
      if (!c.length) break;
      if (c.length === 1) { leadStage = now.includes(c[0]) ? c[0] : null; break; }
    }
    if (!leadStage) return track(`stages ${now.join(" and ")} are called and which one leads is not known (unknown ⇒ track)`);
  }
  const leadPump = i.stageMap[leadStage];
  const lead = { stage: leadStage, pump: leadPump };

  if (i.targetF == null || !Number.isFinite(i.targetF)) return track("the curve in force's target is not known (unknown ⇒ track)", lead);
  const targetF = i.targetF;
  if (!i.pumps) return track(`the pump states cannot be verified: ${i.pumpsBlind ?? "no live hub state"} (unknown ⇒ track)`, lead);
  const p = i.pumps.find((x) => x.id === leadPump);
  if (!p) return track(`the lead pump ${leadPump} is not in the hub's state (unknown ⇒ track)`, lead);
  const name = p.name?.trim() || leadPump;
  // a pump that answers Modbus has power, so it cannot be switched off (stagewatch stopOf)
  if (p.deliberate_stop && p.online !== true) return track(`released: the lead pump ${name} was switched off outside A2W (a deliberate stop, #212)`, lead);
  if (!p.online) return track(`released: the lead pump ${name} is offline`, lead);
  if (p.state === "fault") return track(`released: the lead pump ${name} reports a fault`, lead);
  if (p.stageEpisode) return track(`released: the lead pump ${name} has a stage episode open (called but not heating, or faulted while called)`, lead);
  if (p.state !== "heating" && p.state !== "defrost") return track(`the lead pump ${name} reports ${p.state ?? "no state"}: called but not engaged`, lead);
  if (i.losing.includes(leadPump)) return track(`released: one_pump_losing is open for the lead pump ${name}`, lead);

  // deep deficit: two polls in a row, never one (a cold zone's return drops the sensor 13 °F in minutes, then it holds)
  const tank = usable[k].tank_f;
  if (tank == null || !Number.isFinite(tank)) return track("the newest HBX reading has no tank temperature (unknown ⇒ track)", lead);
  const deficit = targetF - tank;
  let dip = "";
  if (deficit >= LH.DEEP_DEFICIT_F) {
    const before = k > 0 && usable[k].ts - usable[k - 1].ts <= LH.MAX_SLX_GAP_S ? usable[k - 1].tank_f : null;
    if (before == null || !Number.isFinite(before)) {
      return track(`released: the tank is ${r1(deficit)} °F under the curve in force and the poll before it is missing (unknown ⇒ track)`, lead);
    }
    if (targetF - before >= LH.DEEP_DEFICIT_F) {
      return track(`released: the tank has been at least ${LH.DEEP_DEFICIT_F} °F under the curve in force for ${LH.DEEP_POLLS} polls ` +
        `(${r1(tank)} °F against ${r1(targetF)} °F)`, lead);
    }
    dip = ` The tank is ${r1(deficit)} °F under the curve on this poll only: one poll is a dip, not a trend.`;
  }

  // stuck under: more than stuckF under the curve in force at every poll of the last stuckMin of THIS call (the same
  // tank, target and subtraction as the deep deficit above). Only evidence ends the run: a poll with no stage called, or
  // a tank reading back within stuckF. A poll with no tank reading and a hole in the series do not, and polls that stop
  // before either is found leave the run's start unknown ⇒ track — missing data never delays this release. One pass
  // back over the window's polls, and only while the tank is under now.
  let stuck = "";
  if (deficit > stuckF + EPS) {
    let j = k - 1;
    for (; j >= 0; j--) {
      const t = usable[j].tank_f;
      if (!calledAt(usable[j]).length || (t != null && Number.isFinite(t) && targetF - t <= stuckF + EPS)) break;
    }
    const underS = usable[k].ts - usable[j + 1].ts; // back to the oldest poll of the run
    const underMin = Math.round(underS / 60);
    if (underS >= stuckMin * 60 - LH.POLL_SLACK_S) {
      return track(`released: stuck_under — the tank has been more than ${stuckF} °F under the curve in force for ${underMin} min of this call ` +
        `(${r1(tank)} °F against ${r1(targetF)} °F)`, lead);
    }
    if (j < 0) {
      return track(`released: the tank is ${r1(deficit)} °F under the curve in force and the polls on hand (${underMin} min) do not reach back to where that began — ` +
        `stuck_under cannot be ruled out (unknown ⇒ track)`, lead);
    }
    stuck = ` The tank has been more than ${stuckF} °F under the curve for ${underMin} of the ${stuckMin} min that release the hold.`;
  }

  // hot water is flowing (dhwflow.ts): a shower must never go cold, so ANY deficit releases — on one poll, with no
  // 12 °F. At or above the curve there is nothing to recover and the hold stands. This branch can only release.
  let dhw = "";
  const draw = i.dhwDraw ?? null;
  if (draw !== null && draw.active === true) {
    if (deficit > 0) {
      const under = r1(deficit) >= 0.1 ? `${r1(deficit)} °F` : "less than 0.1 °F";
      return track(`released: ${draw.reason || "hot water is flowing"} and the tank is ${under} under target ` +
        `(${r1(tank)} °F against ${r1(targetF)} °F)`, lead);
    }
    dhw = ` Hot water is flowing, but the tank (${r1(tank)} °F) is not under the curve in force: no release.`;
  }

  const holdC = holdSetpointC(targetF, i.trackC, depthF);
  if (holdC >= i.trackC) return track(`nothing to hold: the hold setpoint would be ${holdC} °C, not below the tracking ${i.trackC} °C`, lead, holdC);
  const startF = cToF(holdC) - LH.RESTART_DIFF_F;
  const pumps: Record<string, LagHoldPumpDecision> = {};
  for (const id of pumpIds) {
    const stage = mapped.find((s) => i.stageMap[s] === id);
    if (id === leadPump) pumps[id] = { decision: "track", reason: `lead: stage ${leadStage} leads the call and ${name} is ${p.state}`, would_send_c: i.trackC };
    else if (!stage) pumps[id] = { decision: "track", reason: "not mapped to an HBX stage", would_send_c: i.trackC };
    else {
      pumps[id] = {
        decision: "hold", would_send_c: holdC,
        reason: `stage ${stage} is not the lead (stage ${leadStage}: ${name}, ${p.state}): held at ${holdC} °C, so it starts on its own only when its return ` +
          `falls below about ${r1(startF)} °F, ${r1(targetF - startF)} °F under the curve in force (${r1(targetF)} °F).${dip}${stuck}${dhw}`,
      };
    }
  }
  const any = Object.values(pumps).some((x) => x.decision === "hold");
  return { lead, target_f: r1(targetF), hold_c: holdC, track_c: i.trackC, release: any ? null : "the pump on the lag stage is not one Phase B drives", pumps };
}

/**
 * I1 with a hold in force. The standing rule (index.ts checkI1, writes.ts setTarget / setCurve): every online pump's
 * setpoint must cover target + margin, or the tank sensor cannot end a call. A held pump sits below that on purpose, so
 * while a LIVE hold is in force (`held` non-empty) the rule is "the lead / tracking pump covers": the held pumps are
 * excused only when at least one online pump that is NOT held covers `requiredF` — that pump can lift the tank to the
 * target and end the call. No such pump → nobody is excused. `held` empty or absent → today's rule, unchanged.
 * Returns the pumps that fail it.
 */
export function i1Uncovered<T extends { id: string; online: boolean; setpoint_c: number | null }>(
  pumps: T[], requiredF: number, held?: ReadonlySet<string> | null): T[] {
  const below = pumps.filter((p) => p.online && p.setpoint_c != null && cToF(p.setpoint_c) < requiredF);
  if (!held || !held.size) return below;
  const leadCovers = pumps.some((p) => !held.has(p.id) && p.online && p.setpoint_c != null && cToF(p.setpoint_c) >= requiredF);
  return leadCovers ? below.filter((p) => !held.has(p.id)) : below;
}
