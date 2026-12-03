/**
 * @purpose Phase B — the tracking loop (plan §7): every poll cycle, each enrolled pump's
 * setpoint is driven to (live HBX tank target + I1 margin), LEASED through the hub so a
 * dead planner lapses back to the Pi's baseline (the §4 degradation ladder — never a
 * stale optimizer value). Renewals ride the Pi's renew-without-rewrite (same value =
 * lease refresh only, no EEPROM churn, no audit spam). FLAG-OFF by default:
 * PHASE_B_ENABLED=1 turns it on; PHASE_B_DRY_RUN=1 computes and logs without sending.
 * Rollback = unset the flag → leases lapse → Pi reverts to baseline_setpoint_c on its own.
 *
 * Guards, in order: fresh SensorLinx reading required (no tracking on stale targets);
 * whole-°C rounding gives natural hysteresis vs the continuously-moving curve target;
 * clamp to [floor 45 °C, cap 55 °C] — if the required setpoint exceeds the cap we send
 * the cap (best achievable) and the standing I1 monitor raises the alarm; per-pump
 * results are edge-alerted via ntfy only on sustained failure, never per write.
 *
 * The plan lead (2026-10-20, after #220): the plan's term in the max() is what the auto-pilot COMMANDS for the
 * block in force — autopilot.commandForBlock. Under SHAPED_CURVE live a non-excursion block is commanded as its
 * stamped curve, so the lead is that curve's output at the live outdoor; an excursion (bank / soak / pre-boost /
 * storm) or a curve-less block is its flat tank_target_f, led exactly as before. Before this the lead read
 * block.tank_target_f, and on every "winter guard: mimic HBX curve" hour (tank_target_f 135 from the as-found
 * curve, stamped curve 120/118) both pumps were sent 60 °C while the plant sat at 120 °F — 13 of the 20 such
 * hours Oct 15–19 (identification-plan-vs-command-2026-10-20.md §5). A COP cost, never a safety issue; the
 * change keeps every lead at or above what the auto-pilot writes (planLeadF).
 *
 * The operative term (2026-10-20, after #215): SensorLinx's report (temp1.target) is a frozen snapshot while the
 * device is idle — after every soak / bank LOWERING it keeps reading the old, higher target for 7–16 h while the
 * device sits on the new curve without calling (stale-slx-target-2026-10-19.md). When stale-target.ts PROVES the
 * report frozen (report > command + 3 °F; three consecutive idle polls with demand present, the tank below the
 * report's call threshold and not below the command's own) the operative term is the curve in force's output at the
 * live outdoor — the identification driver's base since #215 (operativeLeadF). Anything short of proof and the report
 * leads exactly as before. On the Oct 15–19 restore the frozen report sat ≥ 3 °F above the curve on 39 of 78 floor
 * hours and set 62–63 °C on half of them; the proof clears 19 of the 39 (the rest: the tank still above the old
 * threshold, or a call in progress) and 6 of the 10 report-dominated winter-guard hours. The device-curve term and
 * the plan term stay in the max, so the lead never drops below what the device is actually driving to.
 *
 * The pending-boost term (#231): a dashboard boost above the lead is armed rather than refused — writes.ts publishes
 * it here (setPendingBoost), it joins the max for at most 20 min, and the writer lands the boost once the setpoints
 * cover it (the identification up-probe's arming, applied to a human boost).
 *
 * LAG HOLD (owner design 2026-12-03, laghold.ts; env LAG_HOLD off | shadow | live, default shadow): the value is per
 * pump. Every cycle laghold.ts decides, for each pump, `track` (the value above) or `hold` (a lower setpoint for the
 * pump on the stage that is not leading, so it starts on its own thermostat only on a real dip). SHADOW records the
 * decision on /health.phase_b.lag_hold and sends the tracking value to every pump, exactly as before. LIVE sends the
 * hold value to the held pump, on the same 90-minute lease: a planner that dies lets the Pi revert it to baseline.
 * A hold is also capped in time: the tank more than 3 °F under the curve for 20 min of one call releases it
 * (stuck_under, laghold.ts). A release is the next cycle's ordinary tracking write; Phase B has no rate limit of its own, so the only wait is the
 * poll period and the Pi's per-pump write interval. A cycle that cannot run (no fresh HBX target, a failed poll) raises
 * a held pump back to the last tracking value (releaseLagHolds): unknown ⇒ track. liveHolds() tells the alarms and the
 * I1 cross-checks which pumps a hold is legitimately in force on.
 */

import { HubClient } from "./hub";
import type { Notify } from "./alertpolicy";
import { Store } from "./store";
import { DEFAULT_OPTS } from "./shadow";
import { curveOutputF } from "./curve";
import { commandForBlock, blockInForce, curveDecision } from "./autopilot";
import { PENDING_BOOST_MAX_MS } from "./writes";
import { decideLagHold, trackAll, LH, type LagHoldDecision, type LagHoldMode, type LagHoldSignals } from "./laghold";
import { staleReportedTarget, ADOPTION_TOLERANCE_F, type RecentPoll, type StaleReportVerdict } from "./stale-target";
import type { HubPump, HubState } from "./hub";
import {
  SustainedEpisode, SAFETY_NET_OFF_MS, CONTROL_FAILING_STREAK, SAFETY_NET_KEY, CONTROL_KEY, controlOutcome,
  safetyNetOffMessage, safetyNetBackMessage, controlFailingMessage, controlBackMessage, type OwnerMessage,
} from "./owneralerts";

const SLX_FRESH_MS = 15 * 60 * 1000;
const LEASE_MINUTES = 90;
const FLOOR_C = 45; // unattended_min_setpoint_c — the Pi enforces this too
// 75 = the bridge config clamp. NOT the reg-2027 factory default (55): these units run
// with 2027 raised (the Pi accepted 68/71 °C writes on 2026-07-14), and a 55 cap here
// would clamp tracking BELOW the as-found curve target — manufacturing the exact
// deadlock Phase B prevents (caught by the first dry-run). The Pi's live bounds remain
// authoritative; this only avoids pointless nacks. Override: PHASE_B_CAP_C.
const CAP_C = Number(process.env.PHASE_B_CAP_C ?? "75");

const fToC = (f: number) => ((f - 32) * 5) / 9;

export interface TrackDecision {
  pump_id: string;
  value_c: number;
  reason: string;
}

/**
 * #133 (b): with a SHAPED curve the operative target moves with outdoor between planner writes, so the
 * setpoints must lead the curve's OUTPUT — now and over the next hour of forecast — not the last commanded
 * scalar (setTarget's own Phase C caveat). Pure. null when the config is not a usable curve.
 */
export function curveLeadF(cfg: Record<string, any> | null, outdoorNowF: number | null, outdoorNextF: number | null): number | null {
  if (!cfg || [cfg.dot, cfg.wwsd, cfg.dbt, cfg.mbt].some((v) => typeof v !== "number")) return null;
  const c = { dot: cfg.dot as number, wwsd: cfg.wwsd as number, dbt: cfg.dbt as number, mbt: cfg.mbt as number };
  const outs = [outdoorNowF, outdoorNextF].filter((v): v is number => v != null && Number.isFinite(v)).map((o) => curveOutputF(c, o));
  return outs.length ? Math.max(...outs) : null;
}

/** The plan's contribution to the lead — planLeadF. Surfaced per cycle in /health.phase_b.lead. */
export interface PlanLead {
  /** the block in force: the auto-pilot's command for it (its curve's output, or its flat target), or its declared
   *  tank_target_f when the command cannot be evaluated (basis "declared") — never below what the auto-pilot writes */
  nowF: number | null;
  basis: "curve" | "flat" | "declared" | null;
  /** block.tank_target_f as declared — the lead before #220's resolver; kept beside nowF so /health shows the gap */
  declaredF: number | null;
  /** the NEXT block's command when it is a curve hour: its curve's output at its forecast outdoor. null for an
   *  excursion ahead — a soak / bank / pre-boost is led once its block is in force, as before, never an hour early */
  nextF: number | null;
  /** the next block's forecast outdoor, for the device-curve lead (curveLeadF) as before */
  nextOutdoorF: number | null;
}

const EMPTY_LEAD: PlanLead = { nowF: null, basis: null, declaredF: null, nextF: null, nextOutdoorF: null };

const num = (v: unknown): number | null => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
};

/** The operative term of the lead — operativeLeadF. Surfaced per cycle in /health.phase_b.lead and /health.i1. */
export interface OperativeLead {
  /** the term in the max: the report, or the curve in force's output when the report is provably frozen */
  f: number;
  basis: "report" | "stale→curve";
  /** the raw SensorLinx report (temp1.target) — what led before, and still leads unless proven frozen */
  reportedF: number;
  /** the curve in force's midpoint — writes.ts status().commanded_target_f; null without a usable config */
  commandedF: number | null;
  /** the curve in force's output at the live outdoor, 0.1 °F — status().curve_in_force.output_at_live_outdoor_f */
  curveNowF: number | null;
  verdict: StaleReportVerdict;
}

/** The curve in force's midpoint — the command writes.ts status() reports as commanded_target_f; null without one. */
export function commandedMidpointF(cfg: Record<string, any> | null): number | null {
  const dbt = num(cfg?.dbt), mbt = num(cfg?.mbt);
  return dbt != null && mbt != null ? Math.round((dbt + mbt) / 2) : null;
}

/**
 * Can the stale-report proof apply at all — does the report sit above the command by more than the adoption
 * tolerance (a lowering the report has not caught up with)? Callers read the last hour of polls only then; otherwise
 * the report leads and no series query is made (the common case, and every raise).
 */
export function staleProofApplicable(reportedF: number, cfg: Record<string, any> | null): boolean {
  const c = commandedMidpointF(cfg);
  return c != null && reportedF - c > ADOPTION_TOLERANCE_F;
}

/**
 * Pure: the operative term. The same inputs the identification driver hands stale-target.ts (identify.ts
 * staleReportVerdict): the report, the curve in force's midpoint as the command and its output at the live outdoor
 * (0.1 °F, as writer.status() reports it), the device's hot-tank differential, the last hour of polls. Proven stale →
 * the curve in force's output leads (its midpoint when there is no outdoor to evaluate at). Anything less than proof —
 * not applicable (within tolerance, or a report BELOW the command, for which no idle proof exists), or unproven for
 * any reason — and the report leads, byte-identical to before. A report below the curve is covered by the
 * device-curve term of the max, not here.
 */
export function operativeLeadF(a: { reportedF: number; cfg: Record<string, any> | null; outdoorNowF: number | null; recent: RecentPoll[]; nowMs: number }): OperativeLead {
  const commandedF = commandedMidpointF(a.cfg);
  const exact = curveLeadF(a.cfg, a.outdoorNowF, null);
  const curveNowF = exact == null ? null : Math.round(exact * 10) / 10;
  const verdict = staleReportedTarget({ reportedF: a.reportedF, commandedF, curveOutputF: curveNowF, htDifF: num(a.cfg?.htDif), recent: a.recent, nowMs: a.nowMs });
  const stale = verdict.kind === "stale";
  return { f: stale ? verdict.operativeF : a.reportedF, basis: stale ? "stale→curve" : "report", reportedF: a.reportedF, commandedF, curveNowF, verdict };
}

/** One line for /health and the I1 alert: what the proof found, or what it lacked. null when it did not apply. */
export function staleProofNote(v: StaleReportVerdict): string | null {
  if (v.kind === "stale") return `tank ${v.tankF.toFixed(1)} °F below the report's call threshold (margin ${v.marginF.toFixed(1)} °F) for ${v.polls} polls with demand and no call — the device is on the curve in force`;
  if (v.kind === "unproven") return v.why;
  return null;
}

/**
 * What the auto-pilot drives the plant to for `block`, as a LEAD: commandForBlock's number (#220 — the stamped
 * curve's output on a curve hour under SHAPED_CURVE live, tank_target_f flat otherwise), except that a curve hour
 * leads the curve's EXACT output rather than the resolver's whole-°F rounding: the setCurve I1 cross-check requires
 * setpoint ≥ exact output + margin, and the whole-°C ceil in computeTracking has zero slack at 117 / 126 / 135 /
 * 144 °F, so half a degree of rounding there would be an I1 refusal. null = nothing to lead (no finite
 * tank_target_f, or a curve hour with no outdoor to evaluate at).
 */
function commandLeadF(block: Record<string, any>, outdoorF: number | null, shapedCurve: boolean): { f: number; basis: "curve" | "flat" } | null {
  const cmd = commandForBlock(block, outdoorF, shapedCurve);
  if (!cmd) return null;
  if (cmd.basis !== "curve") return { f: cmd.targetF, basis: "flat" };
  const exact = curveLeadF(block.shaped_curve ?? null, outdoorF, null);
  return { f: Math.max(cmd.targetF, exact ?? -Infinity), basis: "curve" };
}

/**
 * Pure: the plan's lead terms for the block in force and the block after it.
 * (a) The block in force leads the auto-pilot's COMMAND for it (commandLeadF at the live outdoor; the block's own
 *     forecast outdoor stands in when there is no live reading). If that cannot be evaluated the declared
 *     tank_target_f leads, as it did before — the lead may overshoot, never undershoot, what the auto-pilot writes.
 * (b) The next block leads ITS command only when it is a curve hour (its curve's output at its forecast outdoor):
 *     the device's commanded curve, which curveLeadF reads, is a near-flat line after an excursion and would not
 *     cover the curve the auto-pilot writes back at the top of the hour.
 * (c) An excursion ahead (the daily soak, the bank, a pre-boost, a storm raise) is NOT led early: it is led from the
 *     moment its block is in force (its flat tank_target_f, as before) and the auto-pilot's write waits on the I1
 *     cross-check until the setpoints cover it — the same sequence as today, so the sanitize can never deadlock
 *     and the hour before it does not run hotter than it needs to.
 */
export function planLeadF(plan: any[] | null | undefined, nowMs: number, outdoorNowF: number | null, shapedCurve: boolean): PlanLead {
  if (!Array.isArray(plan) || plan.length === 0) return EMPTY_LEAD;
  let idx = 0;
  for (let n = 0; n < plan.length; n++) if (new Date(plan[n].ts).getTime() <= nowMs) idx = n;
  const block = plan[idx] ?? null;
  const next = plan[idx + 1] ?? null;
  const declaredF = num(block?.tank_target_f);
  const outdoorF = outdoorNowF ?? num(block?.outdoor_f);
  const cmd = block ? commandLeadF(block, outdoorF, shapedCurve) : null;
  const nextOutdoorF = num(next?.outdoor_f);
  const nextCmd = next ? commandLeadF(next, nextOutdoorF ?? outdoorF, shapedCurve) : null;
  return {
    nowF: cmd ? cmd.f : declaredF,
    basis: cmd ? cmd.basis : declaredF != null ? "declared" : null,
    declaredF,
    nextF: nextCmd?.basis === "curve" ? nextCmd.f : null,
    nextOutdoorF,
  };
}

/**
 * Pure: why the plan block in force is an excursion (a DHW pre-boost, the sanitize soak, the bank, a storm raise — by
 * flag or by the legacy reason regex, autopilot.ts curveDecision), or null. Phase B leads such a block's flat target
 * from the moment it is in force (planLeadF (a)); the lag hold is released for as long as it is.
 */
export function excursionInForce(plan: any[] | null | undefined, nowMs: number): string | null {
  if (!Array.isArray(plan) || plan.length === 0) return null;
  const d = curveDecision(blockInForce(plan, nowMs));
  return d.kind === "excursion" ? `the plan block in force is an excursion (${d.reason || "flagged"})` : null;
}

/** LAG HOLD wiring (laghold.ts), handed to the constructor by index.ts. Absent / null = off: nothing is decided. */
export interface LagHoldSource {
  mode: Exclude<LagHoldMode, "off">;
  /** LAG_HOLD_DEPTH_F */
  depthF: number;
  /** LAG_HOLD_STUCK_UNDER_F / LAG_HOLD_STUCK_UNDER_MIN: the stuck-under release; absent = laghold.ts's defaults (3 °F, 20 min) */
  stuckUnderF?: number;
  stuckUnderMin?: number;
  /** this poll's signals: the HBX polls, the hub's live pump states, the stage map, one_pump_losing, the hot-water draw */
  signals(): Promise<LagHoldSignals>;
}

/** Pure: what should each enrolled pump's setpoint be right now? */
export function computeTracking(
  targetF: number,
  pumpIds: string[],
  marginF: number = DEFAULT_OPTS.i1MarginF,
): TrackDecision[] {
  const requiredF = targetF + marginF;
  // CEIL, not round: setpoints are sent as whole °C, and round-to-nearest can land the setpoint
  // ~0.2°F BELOW target+margin (e.g. 140.2°F → 60.1°C → round 60°C = 140.0°F < 140.2), tripping the
  // I1 monitor for a phantom shortfall. Ceil sends the smallest whole °C that still covers
  // target+margin — I1 guaranteed, minimal COP cost (≤1.8°F above the ideal setpoint).
  const raw = Math.ceil(fToC(requiredF));
  const value = Math.min(Math.max(raw, FLOOR_C), CAP_C);
  const note =
    raw > CAP_C ? ` (required ${raw}°C exceeds cap ${CAP_C} — sending cap; I1 monitor will flag)` :
    raw < FLOOR_C ? ` (required ${raw}°C below floor ${FLOOR_C} — floor applied)` : "";
  return pumpIds.map((pump_id) => ({
    pump_id,
    value_c: value,
    reason: `track: HBX target ${targetF.toFixed(1)}°F + ${marginF}°F margin → ${value}°C${note}`,
  }));
}

/** Consecutive verifies without a lease before it is believed (each is one ~5-min Phase B cycle). */
const NO_LEASE_STREAK = 3;

export class PhaseB {
  private failStreak: Record<string, number> = {};
  /** paging latch: a "tracking failing" page went out for the current failure run; cleared by success or a dry-run cycle */
  private alerted: Record<string, boolean> = {};
  /** recovery gate (codex pass 3 on #158): a failure page went out and its "recovered" page has not — survives a
   *  dry-run interlude (dry-run proves nothing was attempted, not that the failure recovered); cleared only by a
   *  successful ACTIVE write, which emits "Phase B recovered". */
  private recoveryPending: Record<string, boolean> = {};
  /** eval 2026-09-30 F4: consecutive write failures per pump, for /health — the alert fires at 3; the count says how long.
   *  Every configured pump is present (0 when never failed, or reset by a success or a dry-run cycle), so the map is a
   *  CURRENT count, never a sparse history. */
  streaks(): Record<string, number> { return Object.fromEntries(this.pumpIds.map((id) => [id, this.failStreak[id] ?? 0])); }
  /** Per-pump: did the Pi actually ARM the lease we asked for? null = not yet observed.
   *  See verifyLeases() — this is the FINDING-1b fix. */
  private leaseArmed: Record<string, boolean | null> = {};
  private leaseAlerted: Record<string, boolean> = {};
  /** consecutive verifies that saw no lease — one is usually the hub's pre-write snapshot (see verifyLeases) */
  private noLeaseStreak: Record<string, number> = {};
  /** owner email (owner 2026-10-29, owneralerts.ts): when a write of this pump's LANDED and the Pi showed no lease, the
   *  start of that run. A write that fails against a connected Pi leaves it running; ownerAlerts lists what ends it. */
  private unarmedSince: Record<string, number | null> = {};
  /** what this cycle's verify saw per pump: "unarmed" only after a write that landed */
  private leaseSeen: Record<string, "armed" | "unarmed" | null> = {};
  /** this cycle's write outcome per pump: true landed, false failed, null not attempted (dry-run / no writer lease) */
  private cycleOk: Record<string, boolean | null> = {};
  /** this cycle's failure detail per pump (the bridge's refusal text, relayed by the hub) */
  private cycleDetail: Record<string, string> = {};
  /** the owner's failure count: failStreak minus deliberate refusals, and (by default) minus cycles the Pi was unreachable */
  private controlStreak: Record<string, number> = {};
  /** when the current owner failure run began (its first counted failure) */
  private failingSince: Record<string, number> = {};
  private readonly safetyNet = new SustainedEpisode();
  private readonly control = new SustainedEpisode();
  /** the open episodes were re-read from notify_latches once, so a redeploy still sends the all-clear it owes */
  private adopted = false;
  /** for /health.phase_b.owner_alerts */
  ownerEpisodes(): { safety_net_off: boolean; control_failing: boolean } {
    return { safety_net_off: this.safetyNet.open, control_failing: this.control.open };
  }
  public lastRunAt: string | null = null;
  public lastResults: Record<string, string> = {};
  /** #190: the Pi's remote_lease_until (UNIX seconds, null = no lease) at the last verify, per pump — GET /api/status */
  public leaseUntilS: Record<string, number | null> = {};

  constructor(
    private readonly store: Store,
    private readonly hub: HubClient,
    private readonly pumpIds: string[],
    private dryRun: boolean,
    private readonly notify: Notify,
    /** #133 (b): lead the shaped curve's output (SHAPED_CURVE=1). Off = the pre-#133 tracking, byte-identical. */
    private readonly shapedCurve = false,
    /** Graceful handover (2026-10-01): the pump setpoint goes through the hub, not writes.ts, so Phase B asks this
     *  before every send — a FRESH answer (the DB lease row, not a cached flag: a planner whose renews have been
     *  failing for 12 min may still believe it holds the lease while a successor has claimed it — codex pass 2 on
     *  #162), false while the planner does not hold the writer lease or is shutting down. */
    private readonly canWrite: () => Promise<boolean> = async () => true,
    /** LAG HOLD (laghold.ts): null = off — no decision, no extra read, every pump is sent the tracking value. */
    private readonly lagHold: LagHoldSource | null = null,
  ) {}

  // ── LAG HOLD ──────────────────────────────────────────────────────────────────────────────────────────────────────
  /** the last cycle's decision, what was sent per pump, and when — /health.phase_b.lag_hold */
  private lagLast: { atMs: number; d: LagHoldDecision; sentC: Record<string, number | null> } | null = null;
  /** LIVE: pump → the hold °C the Pi last acked from this process, until an acked tracking write replaces it */
  private heldC: Record<string, number> = {};
  /** the tracking value of the last cycle that ran: what a held pump is raised back to when a cycle cannot run */
  private lastTrackC: number | null = null;
  /** when a pump's decision (or its hold value) last changed, for the 24-h count: live, each one is a real setpoint write */
  private lagChanges: number[] = [];

  /**
   * LIVE only: pump → hold °C for the pumps a hold is legitimately in force on — this process's last cycle decided
   * `hold`, the Pi acked that value, and the cycle is no older than LH.FRESH_MS. Empty in shadow, in dry-run and after
   * a release. The stage watch, the backup gate and the I1 cross-checks read it.
   */
  liveHolds(nowMs: number = Date.now()): Record<string, number> {
    const last = this.lagLast;
    if (this.lagHold?.mode !== "live" || !last || nowMs - last.atMs > LH.FRESH_MS) return {};
    return Object.fromEntries(Object.entries(this.heldC).filter(([id]) => last.d.pumps[id]?.decision === "hold"));
  }

  /** Record a decision: one log line per pump whose decision or hold value changed, and the 24-h change count. */
  private noteLagHold(d: LagHoldDecision, sentC: Record<string, number | null>): void {
    const now = Date.now();
    const prev = this.lagLast?.d.pumps ?? {};
    for (const [id, x] of Object.entries(d.pumps)) {
      const was = prev[id];
      if (was && was.decision === x.decision && was.would_send_c === x.would_send_c) continue;
      if (!was && x.decision === "track") continue; // the first cycle of a process tracking: nothing changed
      this.lagChanges.push(now);
      const live = this.lagHold?.mode === "live";
      console.log(`[lag-hold][${this.lagHold?.mode}] ${id}: ${x.decision === "hold" ? `${live ? "hold" : "would hold"} at ${x.would_send_c} °C` : `${live ? "track" : "would track"} at ${x.would_send_c} °C`} — ${x.reason}`);
    }
    this.lagChanges = this.lagChanges.filter((t) => now - t <= 86_400_000);
    this.lagLast = { atMs: now, d, sentC };
  }

  /** This cycle's decision (laghold.ts), or null when the lag hold is off. Never throws: unreadable signals ⇒ track. */
  private async lagHoldDecision(trackC: number, targetF: number | null, planExcursion: string | null, boostF: number | null): Promise<LagHoldDecision | null> {
    const src = this.lagHold;
    if (!src) return null;
    // boost / probe / pre-boost: the terms Phase B leads upward in its max() release the hold for as long as they stand
    let excursion = planExcursion
      ?? (boostF != null ? `a dashboard boost to ${boostF} °F is arming` : null)
      ?? (this.probeTargetF != null ? `an identification probe to ${this.probeTargetF} °F is being led` : null);
    if (!excursion) {
      try {
        const b = await this.store.activeBoost();
        if (b) excursion = `an owner boost to ${b.targetF} °F is active`;
      } catch { excursion = "the boost state could not be read (unknown ⇒ track)"; }
    }
    // decideLagHold's own first rule, answered here so a boost or an excursion hour costs no signal read
    if (excursion) return trackAll(this.pumpIds, trackC, `released: ${excursion}`, targetF);
    try {
      const s = await src.signals();
      return decideLagHold({ ...s, nowS: Date.now() / 1000, targetF, trackC, excursion, depthF: src.depthF,
        stuckUnderF: src.stuckUnderF, stuckUnderMin: src.stuckUnderMin }, this.pumpIds);
    } catch (e) {
      return trackAll(this.pumpIds, trackC, `the lag-hold signals could not be read: ${(e as Error).message} (unknown ⇒ track)`, targetF);
    }
  }

  /**
   * LIVE only: a cycle that could not run (no fresh HBX target, a failed poll) re-judged nothing, so a held pump is
   * raised back to the last tracking value — the one the other pump still holds under its own lease. Unknown ⇒ track.
   * A no-op unless this process has a hold in force, so shadow never sends anything here. A send that fails leaves the
   * pump marked held and is retried on the next such cycle; the lease reverts it to baseline regardless.
   */
  async releaseLagHolds(why: string): Promise<void> {
    const held = Object.keys(this.heldC);
    if (this.lagHold?.mode !== "live" || !held.length || this.dryRun || this.lastTrackC == null) return;
    if (!(await this.canWrite().catch(() => false))) return;
    const trackC = this.lastTrackC;
    const sentC: Record<string, number | null> = {};
    for (const id of held) {
      const res = await this.hub.sendSetpoint(id, trackC, LEASE_MINUTES, "phase-b");
      await this.store.insertPhaseBLog({ pumpId: id, mode: "active", valueC: trackC, result: res.ok ? "sent" : `failed: ${res.detail}` }).catch(() => {});
      sentC[id] = res.ok ? trackC : null;
      if (res.ok) delete this.heldC[id];
      else console.warn(`[lag-hold][live] ${id}: release to ${trackC} °C failed (${res.detail}) — retried next cycle`);
    }
    this.noteLagHold(trackAll(this.pumpIds, trackC, `released: ${why} (unknown ⇒ track)`), sentC);
  }

  /** /health.phase_b.lag_hold; null when the lag hold is off. */
  lagHoldStatus(nowMs: number = Date.now()): Record<string, unknown> | null {
    const src = this.lagHold;
    if (!src) return null;
    const last = this.lagLast;
    return {
      mode: src.mode,
      depth_f: src.depthF, restart_diff_f: LH.RESTART_DIFF_F, deep_deficit_f: LH.DEEP_DEFICIT_F, deep_polls: LH.DEEP_POLLS, min_c: LH.MIN_C,
      // the stuck-under release (more than stuck_under_f under the curve in force for stuck_under_min of one call), and
      // the minutes of HBX polls each decision reads (how long both relays may be closed with the lead still known)
      stuck_under_f: src.stuckUnderF ?? LH.STUCK_UNDER_F, stuck_under_min: src.stuckUnderMin ?? LH.STUCK_UNDER_MIN, poll_window_min: LH.POLL_WINDOW_MIN,
      at: last ? new Date(last.atMs).toISOString() : null,
      lead: last?.d.lead ?? null,
      target_f: last?.d.target_f ?? null, track_c: last?.d.track_c ?? null, hold_c: last?.d.hold_c ?? null,
      // why nothing is held; null while a hold is decided
      release: last ? last.d.release : "not evaluated yet",
      // per pump: the decision, why, what LIVE would send, and what this cycle actually sent (shadow: the tracking value)
      pumps: last ? Object.fromEntries(Object.entries(last.d.pumps).map(([id, x]) => [id, { ...x, sent_c: last.sentC[id] ?? null }])) : {},
      // live: the pumps a hold is in force on right now (what the stage watch, the backup gate and I1 excuse)
      holding: Object.keys(this.liveHolds(nowMs)),
      // decision changes in the last 24 h (in memory); live, each is one real setpoint write on the lag pump
      changes_24h: this.lagChanges.filter((t) => nowMs - t <= 86_400_000).length,
    };
  }

  /** Runtime override of the dry-run flag (W2-A) — flipped from the dashboard Off/Armed switch via
   *  the planner's controller_flags row each poll. The env value only seeds the constructor. */
  setDryRun(v: boolean): void { this.dryRun = v; }
  get isDryRun(): boolean { return this.dryRun; }

  // Identification probe target (identify.ts): an UP-probe above the operative target must be LED by
  // the setpoints exactly like the daily sanitize is led by the plan block — otherwise I1 rejects the
  // HBX write. Tracked through the same max() below, so it can only ever raise the setpoint.
  private probeTargetF: number | null = null;
  setProbeTarget(t: number | null): void { this.probeTargetF = t; }
  get probeTarget(): number | null { return this.probeTargetF; }

  // #231: a dashboard boost above the current lead (writes.ts boost() → 202 arming) is LED the same way an up-probe
  // is: published here, carried in the max() below, and the writer's poll-loop retry writes it once the setpoints
  // cover it. Time-bounded (PENDING_BOOST_MAX_MS from the moment it is set, whatever the caller asks) so an abandoned
  // request — a crashed retry, a refusal nobody cleared — cannot hold the setpoints up; an expired term is ignored
  // and cleared on the next read. It only ever raises the setpoint, like every other term.
  private pendingBoost: { targetF: number; expiresAtMs: number } | null = null;
  setPendingBoost(targetF: number | null, expiresAtMs: number = Date.now() + PENDING_BOOST_MAX_MS): void {
    this.pendingBoost = targetF == null || !Number.isFinite(targetF)
      ? null
      : { targetF, expiresAtMs: Math.min(expiresAtMs, Date.now() + PENDING_BOOST_MAX_MS) };
  }
  /** The pending boost's target, or null — none, or past its expiry (then cleared). */
  get pendingBoostF(): number | null {
    if (this.pendingBoost && Date.now() >= this.pendingBoost.expiresAtMs) {
      console.log(`[phase-b] pending boost to ${this.pendingBoost.targetF} °F expired — its lead is released`);
      this.pendingBoost = null;
    }
    return this.pendingBoost?.targetF ?? null;
  }

  /** The plan's lead terms from the latest shadow plan (planLeadF at the live outdoor, in this instance's shaped-curve
   *  mode — the same SHAPED_CURVE flag index.ts hands the AutoPilot, so the lead reads the block the way the auto-pilot
   *  writes it). Setpoints must LEAD the plan up (esp. the daily 140°F sanitize), or a rising target would deadlock
   *  I1. Empty on any read failure: the operative target and the device curve still lead.
   *  `excursion` rides along for the lag hold (excursionInForce): why the block in force is a pre-boost / soak / bank /
   *  storm raise, null when it is not — and, when the plan could not be read, that it is unknown (unknown ⇒ track). */
  private async currentPlanLead(outdoorNowF: number | null): Promise<PlanLead & { excursion: string | null }> {
    try {
      const plans = await this.store.recentPlans(6);
      const plan = plans.at(-1)?.plan ?? null;
      return { ...planLeadF(plan, Date.now(), outdoorNowF, this.shapedCurve), excursion: excursionInForce(plan, Date.now()) };
    } catch {
      return { ...EMPTY_LEAD, excursion: "the plan could not be read (unknown ⇒ track)" };
    }
  }

  /** The device's config in force (store.latestConfig). null on any read failure: no device-curve lead, no proof. */
  private async configInForce(): Promise<Record<string, any> | null> {
    try { return await this.store.latestConfig(); } catch { return null; }
  }

  /** The operative term — operativeLeadF on this cycle's report, the config in force and (only when the report sits
   *  above the command by more than the adoption tolerance — the post-soak / post-bank lowering) the last hour of
   *  polls. A failed series read leaves the proof unproven — the report leads — never an exception out of tracking. */
  private async operativeLead(reportedF: number, cfg: Record<string, any> | null, outdoorNowF: number | null): Promise<OperativeLead> {
    let recent: RecentPoll[] = [];
    if (staleProofApplicable(reportedF, cfg)) { try { recent = await this.store.getRecentSeries(1); } catch { recent = []; } }
    return operativeLeadF({ reportedF, cfg, outdoorNowF, recent, nowMs: Date.now() });
  }
  /** the operative basis of the previous cycle, so a flip is logged once, not every 5 min */
  private lastBasis: OperativeLead["basis"] | null = null;

  /** The terms of the last cycle's lead, for /health.phase_b.lead: the setpoints track the max of them (+ margin). */
  public lastLead: {
    at: string; effective_f: number;
    /** the operative term in the max — the report, or the curve in force's output when the report is provably frozen */
    operative_f: number; operative_basis: OperativeLead["basis"]; reported_f: number; stale_proof: string | null;
    plan_f: number | null; plan_basis: PlanLead["basis"]; plan_declared_f: number | null; next_f: number | null;
    /** #231: the pending boost's target (setPendingBoost), null when none is armed */
    probe_f: number | null; boost_f: number | null; device_curve_f: number | null;
  } | null = null;

  async runOnce(): Promise<void> {
    const latest = await this.store.getLatestSlx();
    if (!latest || latest.targetF == null || Date.now() - latest.ts.getTime() > SLX_FRESH_MS) {
      this.lastResults = { _skip: "no fresh HBX target — not tracking on stale data" };
      this.unarmedSince = {}; // nothing written, nothing verified: a "safety net off" run must be unbroken
      // nothing re-judged the lag hold either: a pump held LIVE goes back to the last tracking value (no-op otherwise)
      await this.releaseLagHolds("no fresh HBX target").catch((e) => console.error("[lag-hold] release failed:", (e as Error).message));
      return;
    }
    // Track the HIGHER of the operative target and the planned current-hour target so the setpoints
    // LEAD an upward move (the daily sanitize to 140°F): the pump can serve the new target the instant
    // the auto-pilot commands it, instead of a target-up / setpoint-lagging I1 deadlock. max() never
    // drops the setpoint below tracking the operative target, so I1 is only ever strengthened.
    const reportedF = latest.targetF;
    // the device's config in force, read once: the device-curve lead (#133 b) and the stale-report proof both read it
    const cfg = await this.configInForce();
    const plan = await this.currentPlanLead(latest.outdoorF);
    // #133 (b): the DEVICE's commanded curve's output now and next hour — with a shaped curve the operative target
    // will climb on its own as it gets colder; the setpoints must already cover where it is going. Kept beside the
    // plan's command: the device may still be on an excursion's flat line, or on the as-found curve after a refused
    // set_curve, and the pumps must cover what the device is actually driving to.
    const curveLead = this.shapedCurve ? curveLeadF(cfg, latest.outdoorF, plan.nextOutdoorF) : null;
    // The operative term: the report — or, when stale-target.ts PROVES it a frozen post-lowering snapshot, the curve
    // in force's output, what the device is actually driving to (the identification driver's base since #215). The
    // device-curve and plan terms stay in the max, so this only ever removes a lead to a target nobody holds.
    const op = await this.operativeLead(reportedF, cfg, latest.outdoorF);
    if (op.basis !== this.lastBasis && (op.basis === "stale→curve" || this.lastBasis != null)) {
      console.log(op.basis === "stale→curve"
        ? `[phase-b] SensorLinx reports ${reportedF} °F but the report is provably frozen (${staleProofNote(op.verdict)}) — leading the curve in force, ${op.f} °F`
        : `[phase-b] leading the SensorLinx report again (${reportedF} °F${op.verdict.kind === "unproven" ? `; stale-report proof: ${op.verdict.why}` : ""})`);
    }
    this.lastBasis = op.basis;
    const boostF = this.pendingBoostF;
    const effectiveTarget = Math.max(op.f, plan.nowF ?? -Infinity, plan.nextF ?? -Infinity, this.probeTargetF ?? -Infinity, boostF ?? -Infinity, curveLead ?? -Infinity);
    const r1 = (v: number | null): number | null => (v == null ? null : Math.round(v * 10) / 10);
    this.lastLead = {
      at: new Date().toISOString(), effective_f: r1(effectiveTarget) as number,
      operative_f: r1(op.f) as number, operative_basis: op.basis, reported_f: reportedF, stale_proof: staleProofNote(op.verdict),
      plan_f: r1(plan.nowF), plan_basis: plan.basis, plan_declared_f: plan.declaredF, next_f: r1(plan.nextF),
      probe_f: this.probeTargetF, boost_f: boostF, device_curve_f: r1(curveLead),
    };
    const decisions = computeTracking(effectiveTarget, this.pumpIds);
    this.lastRunAt = new Date().toISOString();
    this.cycleOk = {};
    this.cycleDetail = {};
    this.leaseSeen = {};

    // LAG HOLD (laghold.ts): per pump, track or hold — against the curve in force's output (op.curveNowF), not the
    // lead above. SHADOW decides and records only: `sends` IS `decisions`, so every pump gets the tracking value exactly
    // as before. LIVE swaps in the hold value for the held pump; lease, logging and failure handling are the same.
    const trackC = decisions.length ? decisions[0].value_c : null;
    if (trackC != null) this.lastTrackC = trackC;
    const lag = trackC == null ? null : await this.lagHoldDecision(trackC, op.curveNowF, plan.excursion, boostF);
    const holdLive = (id: string): boolean => this.lagHold?.mode === "live" && lag?.pumps[id]?.decision === "hold";
    const sends: TrackDecision[] = decisions.map((d) => (holdLive(d.pump_id)
      ? { pump_id: d.pump_id, value_c: lag!.pumps[d.pump_id].would_send_c, reason: `lag hold: ${lag!.pumps[d.pump_id].reason}` }
      : d));
    const lagSentC: Record<string, number | null> = {};

    for (const d of sends) {
      lagSentC[d.pump_id] = null;
      if (this.dryRun) {
        // nothing was attempted, so nothing is failing — the streak and the PAGING latch reset so a later sustained
        // failure after the lane goes active again pages (codex pass 2 on #158); the RECOVERY gate stays, so the
        // operator still gets "recovered" once an active write succeeds (codex pass 3)
        this.failStreak[d.pump_id] = 0;
        this.alerted[d.pump_id] = false;
        this.cycleOk[d.pump_id] = null;
        delete this.heldC[d.pump_id]; // a dry-run cycle manages no hold: the alarms judge the pump as usual
        this.lastResults[d.pump_id] = `DRY-RUN would send ${d.value_c}°C — ${d.reason}`;
        console.log(`[phase-b] ${this.lastResults[d.pump_id]}`);
        await this.store.insertPhaseBLog({ pumpId: d.pump_id, mode: "dry-run", valueC: d.value_c, result: "would-send" }).catch(() => {});
        continue;
      }
      if (!(await this.canWrite().catch(() => false))) {
        // not this planner's turn (lease not held) or the process is handing over — do not touch the pumps; the
        // streak is untouched because nothing was attempted (a lease gap is not a Modbus failure)
        this.cycleOk[d.pump_id] = null;
        delete this.heldC[d.pump_id]; // not this planner's pump to hold any more
        this.lastResults[d.pump_id] = `skipped ${d.value_c}°C — writer lease not held / handing over`;
        await this.store.insertPhaseBLog({ pumpId: d.pump_id, mode: "active", valueC: d.value_c, result: "skipped: no writer lease" }).catch(() => {});
        continue;
      }
      const res = await this.hub.sendSetpoint(d.pump_id, d.value_c, LEASE_MINUTES, "phase-b");
      // NB: this string is provisional — it records what we ASKED for. verifyLeases() below
      // overwrites it with what the Pi actually did. Reporting the request as though it were
      // the outcome is exactly what hid FINDING-1 for two months (FINDING-1b).
      this.lastResults[d.pump_id] = res.ok
        ? `ok ${d.value_c}°C (lease ${LEASE_MINUTES}m requested)`
        : `failed: ${res.detail}`;
      await this.store.insertPhaseBLog({ pumpId: d.pump_id, mode: "active", valueC: d.value_c, result: res.ok ? "sent" : `failed: ${res.detail}` }).catch(() => {});
      this.cycleOk[d.pump_id] = res.ok;
      if (!res.ok) this.cycleDetail[d.pump_id] = res.detail;
      if (res.ok) {
        // the Pi has this value now: a hold is in force from here, and an acked tracking write ends one. A FAILED
        // release leaves heldC set (the pump may still sit at the hold) but liveHolds() no longer lists it: the
        // decision is `track`, so the alarms count the pump again at once.
        lagSentC[d.pump_id] = d.value_c;
        if (holdLive(d.pump_id)) this.heldC[d.pump_id] = d.value_c; else delete this.heldC[d.pump_id];
        this.failStreak[d.pump_id] = 0;
        this.alerted[d.pump_id] = false;
        if (this.recoveryPending[d.pump_id]) {
          this.recoveryPending[d.pump_id] = false;
          await this.notify("Phase B recovered", `${d.pump_id} tracking again (${d.value_c}°C).`, "default",
            { tier: "record", resolved: true, key: `phaseb-failing-${d.pump_id}` });
        }
      } else {
        this.failStreak[d.pump_id] = (this.failStreak[d.pump_id] ?? 0) + 1;
        console.warn(`[phase-b] ${d.pump_id} write failed (${this.failStreak[d.pump_id]}): ${res.detail}`);
        // 3 consecutive cycle failures ≈ 15 min without a renewal — lease will lapse to
        // baseline on its own (safe); page once so a human knows tracking stopped.
        if (this.failStreak[d.pump_id] === 3 && !this.alerted[d.pump_id]) {
          this.alerted[d.pump_id] = true;
          this.recoveryPending[d.pump_id] = true;
          await this.notify(
            "Phase B tracking failing",
            `${d.pump_id}: 3 consecutive write failures (${res.detail}). ` +
              (this.leaseArmed[d.pump_id] === false
                ? "⚠ NO LEASE IS ARMED on the Pi — the setpoint will NOT revert to baseline; " +
                  "it will stay where it is. See FINDING-1."
                : "Lease will lapse to baseline — house safe, savings paused."),
            "high",
            { tier: "record", key: `phaseb-failing-${d.pump_id}` }, // engineer-only (owner 2026-10-21)
          );
        }
      }
    }
    if (lag) this.noteLagHold(lag, lagSentC);
    const state = await this.verifyLeases(decisions.map((d) => d.pump_id));
    await this.ownerAlerts(latest.tankF ?? null, state).catch((e) => console.error("[phase-b] owner alerts failed:", (e as Error).message));
  }

  /**
   * The two conditions the owner hears about by email (owneralerts.ts, owner 2026-10-29), in their words. Both are
   * SustainedEpisodes: one key each, so both pumps going wrong together (the usual case) is one email, not two.
   */
  private async ownerAlerts(tankF: number | null, state: HubState | null): Promise<void> {
    const now = Date.now();
    const pumps = state?.pumps ?? null;
    if (!this.adopted) {
      this.adopted = true;
      for (const [key, ep] of [[SAFETY_NET_KEY, this.safetyNet], [CONTROL_KEY, this.control]] as const) {
        try { if ((await this.store.getNotifyLatch(key))?.tier === "page") ep.open = true; } catch { /* none adopted */ }
      }
    }
    const floorF = DEFAULT_OPTS.dhwFloorF;
    const name = (id: string) => pumps?.find((p) => p.id === id)?.name || id;
    const send = async (m: OwnerMessage, key: string, resolved: boolean): Promise<boolean> => {
      const sent = await this.notify(m.title, m.body, resolved ? "default" : "high",
        resolved ? { tier: "page", resolved: true, key, html: m.html } : { tier: "page", key, action: m.action, facts: m.facts, html: m.html })
        .catch((e) => { console.error("[phase-b] owner page failed:", (e as Error).message); return false; });
      return sent !== false;
    };
    // An open nobody heard did not happen (post-merge review of #243): the episode stays shut, so the next cycle that
    // still sees the condition sends it again with fresh numbers, and a condition that clears first owes no all-clear.
    const openEpisode = async (ep: SustainedEpisode, m: OwnerMessage, key: string): Promise<void> => {
      if (await send(m, key, false)) return;
      ep.open = false;
      console.error(`[phase-b] no channel acknowledged "${m.title}": sending it again next cycle`);
    };

    // This cycle per pump, for the control alert below: landed, refused by a person's choice, unknown, or failed.
    const outcomes = this.pumpIds.map((id) => controlOutcome(this.cycleOk[id] ?? null, this.cycleDetail[id] ?? "",
      pumps?.find((p) => p.id === id), state));

    // "Heat-pump safety net is off": a pump without a countdown for > 30 min of writes that LANDED. A write that fails
    // against a connected Pi says nothing about the countdown, so it leaves the clock running: one failed write every
    // few cycles would otherwise keep both owner alerts silent for as long as the failsafe stayed off. A countdown seen,
    // an excused, skipped or dry-run cycle, no hub read, or an unreachable Pi restarts the clock. It fires only on a
    // cycle whose write landed, so "A2W is still setting the heat pumps" is true when it is sent; a run of failures with
    // nothing landing, or a Pi that drops off after one unarmed read, is the control alert's or the Pi page's business.
    // Good = every pump's read showed a countdown, or the pump is excused (a person stopped it or disabled writes), on a
    // frame from a connected Pi: the hub keeps serving the last frame after the Pi drops. Anything in between is unknown:
    // it neither opens nor counts towards the all-clear.
    this.pumpIds.forEach((id, i) => {
      const seen = this.leaseSeen[id];
      if (seen === "unarmed") this.unarmedSince[id] ??= now;
      else if (seen === "armed" || outcomes[i] !== "fail" || state?.pi_connected !== true) this.unarmedSince[id] = null;
    });
    const off = this.pumpIds.filter((id) => this.leaseSeen[id] === "unarmed" && now - (this.unarmedSince[id] as number) > SAFETY_NET_OFF_MS);
    const allArmed = pumps != null && state?.pi_connected !== false
      && this.pumpIds.every((id, i) => this.leaseArmed[id] === true || outcomes[i] === "excused");
    const net = this.safetyNet.step(off.length ? "bad" : allArmed ? "good" : "unknown", now);
    if (net === "open") {
      await openEpisode(this.safetyNet, safetyNetOffMessage({
        offPumps: off.map((id) => ({ name: name(id), forMs: now - (this.unarmedSince[id] as number) })),
        allPumps: this.pumpIds, pumps, tankF, floorF,
      }), SAFETY_NET_KEY);
    } else if (net === "close") {
      await send(safetyNetBackMessage({ pumps, tankF, allPumps: this.pumpIds }), SAFETY_NET_KEY, true);
    }

    // "A2W can't control the heat pumps": CONTROL_FAILING_STREAK counted failures in a row on any pump. A person's
    // choice is not a failure (#212 deliberate stop, write-disabled, a mode the unit can't be set in): it resets the
    // count and counts as clear. A cycle the Pi is unreachable is the Pi-unreachable page's (owneralerts.ts switch).
    // Good = every pump landed or was excused this cycle; a dry-run or skipped cycle proves nothing either way.
    this.pumpIds.forEach((id, i) => {
      const o = outcomes[i];
      if (o === "ok" || o === "excused") this.controlStreak[id] = 0;
      else if (o === "fail") {
        this.controlStreak[id] = (this.controlStreak[id] ?? 0) + 1;
        if (this.controlStreak[id] === 1) this.failingSince[id] = now;
      }
    });
    const failing = this.pumpIds.filter((id) => (this.controlStreak[id] ?? 0) >= CONTROL_FAILING_STREAK);
    const allClear = outcomes.every((o) => o === "ok" || o === "excused") && outcomes.includes("ok");
    const ctl = this.control.step(failing.length ? "bad" : allClear ? "good" : "unknown", now);
    if (ctl === "open") {
      const since = Math.min(...failing.map((id) => this.failingSince[id] ?? now));
      // A frame with no countdown does not mean "off": the bridge also clears it once the revert to baseline has landed
      // (poller.py check_lease), so only a landed write that left no countdown proves the safety net is missing.
      const netOff = this.safetyNet.open || failing.some((id) => this.unarmedSince[id] != null);
      const netOn = state?.pi_connected === true && failing.every((id) => this.leaseArmed[id] === true);
      await openEpisode(this.control, controlFailingMessage({
        failing, allPumps: this.pumpIds, sinceMs: now - since, pumps, tankF, floorF,
        safetyNet: netOff ? "off" : netOn ? "on" : "unknown",
      }), CONTROL_KEY);
    } else if (ctl === "close") {
      await send(controlBackMessage({ pumps, tankF, allPumps: this.pumpIds }), CONTROL_KEY, true);
    }
  }

  /**
   * FINDING-1b — report what the Pi DID, not what we asked for.
   *
   * The Pi records a setpoint lease only `if lease_minutes and baseline_setpoint_c is not
   * None` (poller.py:600). With baseline_setpoint_c unset the lease is silently dropped:
   * check_lease() then returns early every tick, so the revert to baseline, its "optimizer
   * stale" alert, and the 15-min warning can never fire. Before this, Phase B rendered
   * "lease 90m" from its own LEASE_MINUTES constant regardless — so /health asserted a
   * failsafe that did not exist, and two months of green dashboards hid it.
   *
   * Best-effort: a hub read failure must never break tracking, so we leave the provisional
   * string in place and try again next cycle.
   */
  private async verifyLeases(pumpIds: string[]): Promise<HubState | null> {
    let state: HubState, pumps: HubPump[];
    try {
      state = await this.hub.getState();
      pumps = state.pumps;
    } catch (e) {
      console.warn(`[phase-b] lease verify skipped (hub read failed): ${(e as Error).message}`);
      return null;
    }
    for (const id of pumpIds) {
      const p = pumps.find((x) => x.id === id);
      // Field absent (older hub build) is UNKNOWN, not "unarmed" — don't cry wolf.
      if (!p || p.remote_lease_until === undefined) continue;
      const armed = p.remote_lease_until !== null;
      this.leaseArmed[id] = armed;
      this.leaseUntilS[id] = typeof p.remote_lease_until === "number" ? p.remote_lease_until : null;
      if (armed) this.leaseSeen[id] = "armed";
      const prev = this.lastResults[id] ?? "";
      if (!prev.startsWith("ok ")) continue; // the write itself failed; that message wins
      if (armed) {
        this.noLeaseStreak[id] = 0;
        const mins = Math.max(0, Math.round((p.remote_lease_until! * 1000 - Date.now()) / 60000));
        this.lastResults[id] = `${prev.replace(/ \(lease .*\)$/, "")} (lease ${mins}m armed)`;
        if (this.leaseAlerted[id]) {
          this.leaseAlerted[id] = false;
          await this.notify("Phase B lease armed", `${id}: the Pi is now holding a lease again.`, "default",
            { tier: "record", resolved: true, key: `phaseb-nolease-${id}` });
        }
      } else {
        this.lastResults[id] = `${prev.replace(/ \(lease .*\)$/, "")} — ⚠ NO LEASE ARMED`;
        this.noLeaseStreak[id] = (this.noLeaseStreak[id] ?? 0) + 1;
        this.leaseSeen[id] = "unarmed";
        console.warn(`[phase-b] ${id}: wrote setpoint but the hub shows NO lease (${this.noLeaseStreak[id]} in a row)`);
        // The hub serves the Pi's LAST push, which can predate the write this verify follows: right after a Pi
        // reconnect or bridge restart (the lease lives in the bridge's memory) one verify reads "no lease" although the
        // write armed one — 2026-10-21 08:19 ET, three minutes after a 16 s Pi dropout. Only a lease missing across
        // NO_LEASE_STREAK consecutive writes is real. Record tier (owner 2026-10-21): only an engineer can act on it,
        // and drift-check's FINDING-1 section watches it daily.
        if (this.noLeaseStreak[id] >= NO_LEASE_STREAK && !this.leaseAlerted[id]) {
          this.leaseAlerted[id] = true;
          await this.notify(
            "Phase B: no lease armed",
            `${id}: ${NO_LEASE_STREAK} setpoint writes in a row were accepted but the Pi shows no revert lease. If ` +
              "baseline_setpoint_c is unset on the Pi the revert-to-baseline failsafe cannot fire (FINDING-1 runbook). " +
              "The house holds the last warm setpoint meanwhile.",
            "high",
            { tier: "record", key: `phaseb-nolease-${id}` },
          );
        }
      }
    }
    return state;
  }
}
