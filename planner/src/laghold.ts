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
 * stage that was called alone most recently in this unbroken call (HBX rotation lets either stage lead).
 *   hold °C = ceil(°C of (target − depth + RESTART_DIFF_F)), never below MIN_C (Phase B's 45 °C floor), never above the
 *   tracking setpoint. Rounded UP: the held pump then starts at a dip no deeper than `depth`. Not below tracking →
 *   there is nothing to hold, and the pump tracks.
 * TRACK (release) at once when: an owner boost, an identification probe or an excursion block (DHW pre-boost, sanitize,
 * bank, storm) is in force; the lead pump is faulted, offline, switched off by a person (#212), has a stage episode
 * open, or is not engaged; one_pump_losing is tripped or open for the lead pump; the tank is ≥ DEEP_DEFICIT_F under the
 * curve in force on two consecutive polls; or anything needed is stale or unknown (HBX reading older than MAX_SLX_GAP_S,
 * relays or tank missing, which stage leads not known, curve unknown, hub state unverifiable). Unknown ⇒ track: every
 * failure adds heat. Beyond this module the same holds: a planner, hub or cloud that dies lets the Pi's lease revert
 * the pump to its 52 °C baseline, and a Pi that dies leaves a held pump that still starts on its own thermostat.
 * one_pump_losing's own blindness is NOT a release: what blinds it (HBX series, curve) blinds this decision directly,
 * and its mirror pump readings are replaced here by the hub's live frame.
 *
 * HOT WATER FLOWING (dhwDraw, from dhwflow.ts; owner 2026-12-03: a shower must never go cold). Checked LAST of the
 * releases, after every one above and before the hold: while a hot-water draw is active and the tank is under the curve
 * in force by ANY amount (the same tank and target the deep-deficit rule reads), track — one poll is enough, there is no
 * 12 °F. With the tank at or above the curve there is nothing to recover and the hold stands. The signal can only
 * release: absent, null, not active, stale or unknown leaves every rule above exactly as it was, and it never holds.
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
  /** an HBX reading older than this, or a gap longer than this between polls, is stale (pumphealth's MAX_SLX_GAP_S) */
  MAX_SLX_GAP_S: 450,
  /** Phase B never sends below this (phaseb.ts FLOOR_C; the Pi's unattended floor) */
  MIN_C: 45,
  /** live: a hold counts as "in force" for the alarms and I1 only while the Phase B cycle that decided it is this recent */
  FRESH_MS: 12 * 60_000,
} as const;

export type LagHoldMode = "off" | "shadow" | "live";

/**
 * LAG_HOLD (off | shadow | live; default shadow — live is the owner's call) and LAG_HOLD_DEPTH_F (4–11, default 8).
 * An invalid value falls back to its default, with the reason. An unknown mode is shadow, never live.
 */
export function parseLagHoldConfig(env: Record<string, string | undefined>): { mode: LagHoldMode; depthF: number; errors: string[] } {
  const errors: string[] = [];
  const raw = (env.LAG_HOLD ?? "").trim().toLowerCase();
  let mode: LagHoldMode = "shadow";
  if (raw === "off" || raw === "0") mode = "off";
  else if (raw === "live") mode = "live";
  else if (raw !== "" && raw !== "shadow") errors.push(`LAG_HOLD=${JSON.stringify(env.LAG_HOLD)} ignored — shadow`);
  let depthF: number = LH.DEPTH_F;
  const d = env.LAG_HOLD_DEPTH_F;
  if (d != null && d.trim() !== "") {
    const n = Number(d);
    if (!Number.isFinite(n) || n < LH.DEPTH_MIN_F || n > LH.DEPTH_MAX_F) {
      errors.push(`LAG_HOLD_DEPTH_F=${JSON.stringify(d)} ignored (must be ${LH.DEPTH_MIN_F}–${LH.DEPTH_MAX_F}) — ${LH.DEPTH_F}`);
    } else depthF = n;
  }
  return { mode, depthF, errors };
}

const fToC = (f: number) => ((f - 32) * 5) / 9;
const cToF = (c: number) => (c * 9) / 5 + 32;
const r1 = (v: number) => Math.round(v * 10) / 10;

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
  /** the HBX polls of the last half hour or more, ascending */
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
  const track = (why: string, lead: LagHoldDecision["lead"] = null, holdC: number | null = null) =>
    trackAll(pumpIds, i.trackC, why, i.targetF, lead, holdC);

  if (i.excursion) return track(`released: ${i.excursion}`);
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
          `falls below about ${r1(startF)} °F, ${r1(targetF - startF)} °F under the curve in force (${r1(targetF)} °F).${dip}${dhw}`,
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
