/**
 * @purpose #185 (incident 2026-10-16, P0): the per-stage unserved-call alarm. The existing all-idle check pages only
 * when NO pump is heating, so a one-unit failure while the other unit carries — or idles uncalled — is invisible: on
 * Oct 16 00:30–00:54 ET the HBX called stage 2 only, HP2 was FAULT (E21) and HP1 sat idle, because the HBX stages by
 * dry contact, does not know a unit is faulted, and with rotation ON waits lagT (180 min) before adding the lag stage.
 *
 * Two edges per stage, both persisted as episodes and paged HIGH (emails):
 *   stage_unserved — stage N called, its mapped pump not heating for STAGE_START_GRACE_MS of called time (the clock is
 *                    SUSPENDED while the pump defrosts, and never runs on unverifiable hub state);
 *   fault_called   — stage N called while its mapped pump reports an active fault: immediate.
 * Deliberate stops (#212): a pump whose breaker a PERSON switched off (6bb, the SPAN app, the panel — the Pi's
 * deliberate_stop.py, relayed per pump as `deliberate_stop`) is not a fault: its stage's episodes close and stay closed
 * while the stop lasts. One edge instead, PAGED by policy (alertpolicy.ts episodeTier):
 *   stopped_reminder — stage N called while its pump has been switched off outside A2W for ≥ STOPPED_REMIND_MS: once
 *                      per stop (a forgotten switch-off in January matters); it closes when the pump is back.
 * Lag hold (laghold.ts, LIVE only): a called pump A2W is deliberately holding at a lower setpoint (`held`, from Phase B's
 * liveHolds) is waiting by design, not unserved. While the hold is in force the stage_unserved clock is SUSPENDED, as in
 * defrost: it neither runs nor resets, and an episode already open stays open. Once the hold is released the pump is
 * judged as usual. A fault is still a fault: fault_called is unchanged, and a faulted pump is never excused as held.
 * Pure (no I/O): index.ts feeds it the poll's HBX stages, the hub's pump states (only when piStateUnverifiable says
 * they are live), fault codes (from the hub's fault list on #190 bridges, else the mirror's pump_snapshots), and lagT
 * from the HBX config.
 */
import { faultList, type HubActiveFaults } from "./hub";

export const STAGE_START_GRACE_MS = 10 * 60 * 1000;
/**
 * A gap between steps longer than this credits no called time at all: the normal 5-min poll cadence plus jitter. A
 * skipped poll (10 min) may hide a heating or defrost spell, so it is never counted as unserved (codex pass 6).
 */
export const MAX_STEP_MS = 7.5 * 60 * 1000;
export const DEFAULT_STAGE_PUMP_MAP: Readonly<Record<string, string>> = { "1": "pump1", "2": "pump2" };
/** #212: how long a pump may stay switched off outside A2W before a heating call on its stage sends the one reminder. */
export const STOPPED_REMIND_MS = 4 * 3_600_000;

/**
 * STAGE_PUMP_MAP env → map of HBX stage number → hub pump id. It is the PHYSICAL stage-relay → heat-pump wiring
 * (planner/README.md says how to verify it at the panel). Invalid JSON or entries → the default, with the reason.
 */
export function parseStagePumpMap(raw: string | undefined): { map: Record<string, string>; error: string | null } {
  if (raw == null || raw.trim() === "") return { map: { ...DEFAULT_STAGE_PUMP_MAP }, error: null };
  try {
    const v = JSON.parse(raw) as unknown;
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("not an object");
    const out: Record<string, string> = {};
    for (const [k, id] of Object.entries(v as Record<string, unknown>)) {
      if (!/^[1-9]\d*$/.test(k) || typeof id !== "string" || !id.trim()) throw new Error(`bad entry ${JSON.stringify(k)}: ${JSON.stringify(id)}`);
      out[k] = id.trim();
    }
    // every physical stage 1..N must be mapped (N ≥ 2 — this plant has two units) to DISTINCT pumps: a partial map
    // silently leaves a stage unwatched, a duplicate makes one unit "serve" two stages (codex pass 2)
    const keys = Object.keys(out).map(Number).sort((a, b) => a - b);
    if (keys.length < 2) throw new Error("fewer than 2 stages mapped");
    if (keys.some((k, i) => k !== i + 1)) throw new Error(`stages must be 1..${keys.length} with no gaps`);
    if (new Set(Object.values(out)).size !== keys.length) throw new Error("two stages map to the same pump");
    return { map: out, error: null };
  } catch (e) {
    return { map: { ...DEFAULT_STAGE_PUMP_MAP }, error: `STAGE_PUMP_MAP ignored (${(e as Error).message}) — using the default` };
  }
}

export interface StagePump {
  id: string;
  name?: string | null;
  online: boolean;
  /** the bridge's derived state: heating | idle | off | defrost | fault | cooling | offline */
  state?: string | null;
  /** the hub's state frame: a count (older bridges) or the fault list (#190) — StageWatch never reads it; `state` is the signal */
  active_faults?: HubActiveFaults;
  /** codes from the mirror's pump_snapshots, when known */
  fault_codes?: string[];
  /** #212: set by the Pi while a PERSON has this pump's breaker off — since = Pi wall seconds */
  deliberate_stop?: { circuit?: string; since: number; announced?: boolean } | null;
}

/** A pump's codes from the frame's own list on #190 bridges (non-info only: P17 is normal); null = an older bridge's count. */
export function liveCodes(p: StagePump): string[] | null {
  const list = faultList(p.active_faults);
  return list ? [...new Set(list.filter((f) => f.severity !== "info").map((f) => f.code))] : null;
}

/** Codes only ANNOTATE a live fault: the frame's own, else (an older bridge's count) a mirror snapshot ≤ 15 min old (the
 *  Pi attaches one every ~5 min). `mirror` is store.pumpFaultCodes(); {} when it failed or was not needed. */
export function annotateFaultCodes(pumps: StagePump[], mirror: Record<string, { codes: string[]; ts: number }>, nowS: number): StagePump[] {
  return pumps.map((p) => {
    if (p.state !== "fault") return p;
    const own = liveCodes(p);
    if (own) return { ...p, fault_codes: own };
    const c = mirror[p.id];
    return c && Math.abs(nowS - c.ts) <= 15 * 60 ? { ...p, fault_codes: c.codes } : p;
  });
}

export type StageEpisodeKind = "stage_unserved" | "fault_called" | "stopped_reminder";
export interface StageEvent {
  kind: "open" | "close";
  type: StageEpisodeKind;
  stage: string;
  pumpId: string;
  title: string;
  body: string;
  priority: "high" | "default";
}

interface StageState {
  calledMs: number;      // called-and-not-heating time accumulated (excluding defrost)
  /** the previous observation, when it was itself called-not-heating-not-defrost — only then does the next credit */
  lastStepMs: number | null;
  unservedOpen: boolean;
  faultOpen: boolean;
  lastPumpState: string | null;
  /** #212: the reminder episode is open / the stop (its `since`) already reminded about — one reminder per stop */
  reminderOpen: boolean;
  remindedFor: number | null;
  /** the last step saw this stage called with its pump under a lag hold: the unserved clock was suspended */
  lagHold: boolean;
}

const label = (p: StagePump | undefined, id: string) => p?.name?.trim() || id;
/** "3:12 PM" in the house's time zone */
const hhmm = (sinceS: number) => new Date(sinceS * 1000).toLocaleTimeString("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" });
// a pump that answers Modbus has power, so it cannot be switched off — whatever the frame's deliberate_stop says (defence in
// depth: the Pi already drops the stop when the pump answers)
export const stopOf = (p: StagePump | undefined) =>
  (p?.deliberate_stop && Number.isFinite(p.deliberate_stop.since) && p.online !== true ? p.deliberate_stop : null);
// The bridge's LIVE derived `fault` state is the only fault signal: it already excludes info-level protections (P17
// anti-freeze is NORMAL — poller.py _derive_state), while the hub's raw active_faults COUNT includes them (codex pass
// 1), and the mirror's pump_snapshots codes can be minutes stale (codex pass 2) — they only ANNOTATE a live fault.
const faulted = (p: StagePump | undefined) => !!p && p.online && p.state === "fault";
const describe = (p: StagePump | undefined, id: string): string => {
  if (!p) return `${id} is not in the hub's state (no data)`;
  const codes = p.fault_codes?.length ? `, ${p.fault_codes.join("/")}` : "";
  return `${label(p, id)} is ${p.online ? (p.state ?? "unknown") : "offline"}${codes}`;
};

export class StageWatch {
  private st: Record<string, StageState> = {};

  constructor(private readonly map: Record<string, string>, private readonly graceMs = STAGE_START_GRACE_MS,
              private readonly remindMs = STOPPED_REMIND_MS) {
    for (const k of Object.keys(map)) this.st[k] = { calledMs: 0, lastStepMs: null, unservedOpen: false, faultOpen: false, lastPumpState: null, reminderOpen: false, remindedFor: null, lagHold: false };
  }

  /** true while a stopped-pump reminder is open: index.ts then reads the hub even without a call, so it can close */
  remindersOpen(): boolean { return Object.values(this.st).some((s) => s.reminderOpen); }

  /** Re-adopt episodes still open in the DB after a restart, so they close (not re-page) when the condition clears. */
  restore(open: { type: StageEpisodeKind; stage: string }[]): void {
    for (const o of open) {
      const s = this.st[o.stage];
      if (!s) continue;
      if (o.type === "stage_unserved") { s.unservedOpen = true; s.calledMs = this.graceMs; }
      else if (o.type === "stopped_reminder") s.reminderOpen = true; // still open: never re-sent for this stop
      else s.faultOpen = true;
    }
  }

  /**
   * One poll. `stagesCalled` = the HBX's stage relays (index 0 = stage 1), null when unknown; `pumps` = the hub's pump
   * states, or null when they cannot stand in for the live pumps (hub unreachable, Pi disconnected, stale frame) — then
   * nothing moves: no clock, no page, no close. `held` = the pump ids a LIVE lag hold is in force on right now
   * (phaseb.ts liveHolds; absent or empty = none, which is always the case in shadow).
   */
  step(i: { nowMs: number; stagesCalled: boolean[] | null; pumps: StagePump[] | null; lagTMin: number | null; held?: ReadonlySet<string> | null }): StageEvent[] {
    const out: StageEvent[] = [];
    if (i.stagesCalled == null || i.pumps == null) {
      for (const s of Object.values(this.st)) s.lastStepMs = null; // a blind spell never counts as called time
      return out;
    }
    const lagT = i.lagTMin != null ? `${i.lagTMin} min` : "lagT";
    for (const [stage, pumpId] of Object.entries(this.map)) {
      const s = this.st[stage];
      s.lagHold = false;
      const called = i.stagesCalled[Number(stage) - 1] === true;
      const pump = i.pumps.find((p) => p.id === pumpId);
      const stop = stopOf(pump);
      s.lastPumpState = stop ? "switched off outside A2W" : pump ? (pump.online ? pump.state ?? null : "offline") : null;
      // #212: the reminder closes as soon as the pump is seen back, called or not
      if (s.reminderOpen && pump && !stop) {
        s.reminderOpen = false;
        out.push({ kind: "close", type: "stopped_reminder", stage, pumpId, priority: "default",
          title: `${label(pump, pumpId)} is switched back on`, body: `${label(pump, pumpId)} is no longer switched off outside A2W.` });
      }
      const others = Object.entries(this.map).filter(([k]) => k !== stage).map(([k, id]) => {
        const p = i.pumps!.find((x) => x.id === id);
        const c = i.stagesCalled![Number(k) - 1] === true;
        return c ? `Stage ${k} (${label(p, id)}) is called too — ${describe(p, id)}.`
          : `${label(p, id)} (stage ${k}) is not called — the HBX waits up to lagT (${lagT}) of continuous call before adding the lag stage.`;
      }).join(" ");

      if (!called) {
        if (s.unservedOpen) out.push(this.close(stage, pumpId, "stage_unserved", `Stage ${stage} is no longer called.`));
        if (s.faultOpen) out.push(this.close(stage, pumpId, "fault_called", `Stage ${stage} is no longer called.`));
        s.unservedOpen = false; s.faultOpen = false; s.calledMs = 0; s.lastStepMs = null;
        continue;
      }

      if (stop) {
        // #212: a PERSON switched this pump off — not a fault. Its episodes close (record), the clock stays at zero, and
        // a call on its stage after STOPPED_REMIND_MS of stop sends the one reminder for this stop.
        const why = `${label(pump, pumpId)} was switched off outside A2W at ${hhmm(stop.since)} — a deliberate stop, not a fault.`;
        if (s.unservedOpen) out.push(this.close(stage, pumpId, "stage_unserved", why));
        if (s.faultOpen) out.push(this.close(stage, pumpId, "fault_called", why));
        s.unservedOpen = false; s.faultOpen = false; s.calledMs = 0; s.lastStepMs = null;
        const offMs = i.nowMs - stop.since * 1000;
        if (!s.reminderOpen && s.remindedFor !== stop.since && offMs >= this.remindMs) {
          s.reminderOpen = true;
          s.remindedFor = stop.since;
          const h = Math.floor(offMs / 3_600_000);
          const circuit = stop.circuit ? `'${stop.circuit}'` : "its";
          out.push({
            kind: "open", type: "stopped_reminder", stage, pumpId, priority: "high",
            title: `⚠ ${label(pump, pumpId)} is still switched off and the HBX is calling for it`,
            body: `${label(pump, pumpId)}'s ${circuit} breaker was switched off outside A2W at ${hhmm(stop.since)} (${h} h ago: the 6bb app, ` +
              `the SPAN app or the panel), and the HBX is calling stage ${stage} for it now. ${others} ` +
              `If it was not meant to stay off, switch it back on.`,
          });
        }
        continue;
      }

      // fault while called: immediate, its own edge
      if (faulted(pump) && !s.faultOpen) {
        s.faultOpen = true;
        out.push({
          kind: "open", type: "fault_called", stage, pumpId, priority: "high",
          title: `⚠ Stage ${stage} called but ${label(pump, pumpId)} is FAULTED`,
          body: `The HBX is calling stage ${stage}, wired to ${label(pump, pumpId)}, which reports an active fault: ${describe(pump, pumpId)}. ` +
            `The HBX stages by dry contact and does not know the unit is faulted. ${others}`,
        });
      } else if (!faulted(pump) && s.faultOpen) {
        s.faultOpen = false;
        out.push(this.close(stage, pumpId, "fault_called", `${label(pump, pumpId)} no longer reports a fault.`));
      }

      const heating = !!pump && pump.online && pump.state === "heating";
      if (heating) {
        if (s.unservedOpen) out.push(this.close(stage, pumpId, "stage_unserved", `${label(pump, pumpId)} is heating again.`));
        s.unservedOpen = false; s.calledMs = 0; s.lastStepMs = null;
        continue;
      }
      const defrost = !!pump && pump.online && pump.state === "defrost";
      // Time is credited only BETWEEN two observations that were both called-not-heating-not-defrost (codex pass 5):
      // an interval that began heating or in defrost is not unserved time; a gap longer than MAX_STEP_MS (skipped
      // polls) credits nothing (pass 1). Defrost SUSPENDS the clock — it neither runs nor resets.
      // So does a lag hold in force (laghold.ts, live): the pump is online, not faulted, and waiting on its own
      // thermostat because A2W set it lower on purpose. The first observation after the release starts crediting again.
      s.lagHold = i.held?.has(pumpId) === true && !!pump && pump.online && !faulted(pump);
      if (defrost || s.lagHold) { s.lastStepMs = null; }
      else {
        const gap = s.lastStepMs == null ? 0 : Math.max(0, i.nowMs - s.lastStepMs);
        s.calledMs += gap > MAX_STEP_MS ? 0 : gap;
        s.lastStepMs = i.nowMs;
      }
      if (!s.unservedOpen && s.calledMs >= this.graceMs) {
        s.unservedOpen = true;
        out.push({
          kind: "open", type: "stage_unserved", stage, pumpId, priority: "high",
          title: `⚠ Stage ${stage} called ${Math.round(s.calledMs / 60_000)} min but ${label(pump, pumpId)} is not heating`,
          body: `Stage ${stage} called for ${Math.round(s.calledMs / 60_000)} min but ${describe(pump, pumpId)} — not heating. ${others} ` +
            `The tank is falling while the HBX waits.`,
        });
      }
    }
    return out;
  }

  private close(stage: string, pumpId: string, type: StageEpisodeKind, why: string): StageEvent {
    return {
      kind: "close", type, stage, pumpId, priority: "default",
      title: type === "stage_unserved" ? `Stage ${stage} served again` : `Stage ${stage}: fault-while-called cleared`,
      body: why,
    };
  }

  status(): Record<string, { pump: string; called_not_heating_min: number; unserved_open: boolean; fault_open: boolean; stopped_reminder_open: boolean; pump_state: string | null; lag_hold: boolean }> {
    const out: ReturnType<StageWatch["status"]> = {};
    for (const [stage, pumpId] of Object.entries(this.map)) {
      const s = this.st[stage];
      out[stage] = { pump: pumpId, called_not_heating_min: Math.round(s.calledMs / 6_000) / 10, unserved_open: s.unservedOpen, fault_open: s.faultOpen, stopped_reminder_open: s.reminderOpen, pump_state: s.lastPumpState,
        lag_hold: s.lagHold }; // true = called, held by A2W's lag hold at the last step: the unserved clock is suspended
    }
    return out;
  }
}

/**
 * #212, for the all-idle "no heat" check: true when at least one stage is called and EVERY called stage's pump is
 * switched off outside A2W by a person. Then the missing heat is the owner's choice, not a failure — the stage watch's
 * stopped_reminder is the one page for it. Any called stage whose pump is available keeps the "no heat" logic as is.
 */
export function calledStagesAllStopped(stagesCalled: boolean[] | null, map: Record<string, string>, pumps: StagePump[]): boolean {
  if (!stagesCalled) return false;
  const called = Object.entries(map).filter(([k]) => stagesCalled[Number(k) - 1] === true);
  return called.length > 0 && called.every(([, id]) => !!stopOf(pumps.find((p) => p.id === id)));
}

/**
 * Restore (codex pass 10): an open stage episode is re-adopted only if it is about the pump that stage maps to NOW. After
 * STAGE_PUMP_MAP was corrected, an episode for the old unit would otherwise suppress the right one's page — it is closed
 * instead. SPAN and other kinds pass through untouched.
 */
export function partitionRestore<T extends { kind: string; key: string; pumpId: string | null }>(
  open: T[], map: Record<string, string>,
): { keep: T[]; stale: T[] } {
  const isStage = (o: T) => o.kind === "stage_unserved" || o.kind === "fault_called" || o.kind === "stopped_reminder";
  const stale = open.filter((o) => isStage(o) && map[o.key] !== o.pumpId);
  return { keep: open.filter((o) => !stale.includes(o)), stale };
}
