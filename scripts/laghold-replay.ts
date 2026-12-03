/**
 * @purpose Replay the LAG HOLD (planner/src/laghold.ts decideLagHold) over a LOCAL restore (scripts/analyze-local.sh),
 * never production, for a HYPOTHETICAL HBX lagT instead of the one then in force: what the owner's 2026-12-03 design
 * (call the lag stage early, hold the lag pump's setpoint lower) would have done over the last weeks of real history,
 * without waiting on shadow mode. READ-ONLY: SELECTs on slx_readings, the mirror's readings, hbx_config_versions,
 * shadow_plans and hbx_boosts. Data is read the way backup-gate-replay.ts reads it — every slx_readings row is one
 * planner poll, the pump states are the mirror's `readings` at that instant (none within 150 s = blind) — plus the
 * curve versions (one_pump_losing; the curve target), and the excursions Phase B releases the hold on: the plan block
 * in force (phaseb.ts excursionInForce on the newest shadow_plans row of the last 6 h) and an owner boost (hbx_boosts,
 * created_at → restore_at; a boost cancelled early still counts to its restore_at). The simulation, its approximations
 * and the report are in scripts/laghold-replay-sim.ts (tested by scripts/laghold-replay-sim.test.ts).
 *
 * Prints: 1. totals (call episodes; why the second pump would run, by rule; held throughout); 2. every episode where the
 * tank fell ≥ 8 °F under target; 3. one window poll by poll (default 2026-11-29 04:00–10:00 ET); 4. the worst cases.
 *
 * Run from planner/:  LOCAL_DATABASE_URL=postgres://localhost:5432/a2w_local npx tsx ../scripts/laghold-replay.ts [--csv <path>]
 *   env REPLAY_LAGT_MIN (5) the hypothetical HBX lagT · REPLAY_DAYS (42) back from the newest slx_readings row ·
 *       REPLAY_TARGET slx (default: tank_target_f, as backup-gate-replay.ts) | curve (the curve in force at the poll's
 *       outdoor, what phaseb.ts hands decideLagHold) · LAG_HOLD_DEPTH_F / LAG_HOLD_STUCK_UNDER_F (3) /
 *       LAG_HOLD_STUCK_UNDER_MIN (20) / STAGE_PUMP_MAP (same parsers as index.ts) ·
 *       REPLAY_FOCUS_FROM / REPLAY_FOCUS_TO (ISO instants with an offset) move section 3 ·
 *       REPLAY_POLL_WINDOW_MIN (180 = laghold.ts LH.POLL_WINDOW_MIN, what index.ts lagHoldSignals reads; 45 replays
 *       the planner before the window was widened) the minutes of HBX polls decideLagHold is handed
 *   --csv <path> writes one row per poll: the lag pump's decision and why
 */
import { writeFileSync } from "node:fs";
import { Store } from "../planner/src/store";
import { assertLocalDatabaseUrl } from "../planner/src/local-db";
import { parseLagHoldConfig } from "../planner/src/laghold";
import { parseStagePumpMap } from "../planner/src/stagewatch";
import { computeTracking, excursionInForce } from "../planner/src/phaseb";
import type { PumpReading, CurveVersion } from "../planner/src/pumphealth";
import { replay, report, toCsv, et, POLL_WINDOW_MIN, type SlxRow } from "./laghold-replay-sim";

const url = process.env.LOCAL_DATABASE_URL ?? "";
try { assertLocalDatabaseUrl(url); } catch (e) { console.error(`refusing: ${(e as Error).message}`); process.exit(2); }

const die = (msg: string): never => { console.error(msg); process.exit(2); };
const LAGT_MIN = Number(process.env.REPLAY_LAGT_MIN ?? "5");
if (!Number.isFinite(LAGT_MIN) || LAGT_MIN < 0) die(`REPLAY_LAGT_MIN=${JSON.stringify(process.env.REPLAY_LAGT_MIN)} must be a number of minutes ≥ 0`);
const DAYS = Number(process.env.REPLAY_DAYS ?? "42");
if (!Number.isFinite(DAYS) || DAYS <= 0) die(`REPLAY_DAYS=${JSON.stringify(process.env.REPLAY_DAYS)} must be a number of days > 0`);
const TARGET = (process.env.REPLAY_TARGET ?? "slx").trim().toLowerCase();
if (TARGET !== "slx" && TARGET !== "curve") die(`REPLAY_TARGET=${JSON.stringify(process.env.REPLAY_TARGET)} must be slx or curve`);
const POLL_WINDOW = Number(process.env.REPLAY_POLL_WINDOW_MIN ?? String(POLL_WINDOW_MIN));
if (!Number.isFinite(POLL_WINDOW) || POLL_WINDOW <= 0) die(`REPLAY_POLL_WINDOW_MIN=${JSON.stringify(process.env.REPLAY_POLL_WINDOW_MIN)} must be a number of minutes > 0`);
const FOCUS_FROM = Date.parse(process.env.REPLAY_FOCUS_FROM ?? "2026-11-29T04:00:00-05:00") / 1000;
const FOCUS_TO = Date.parse(process.env.REPLAY_FOCUS_TO ?? "2026-11-29T10:00:00-05:00") / 1000;
if (!Number.isFinite(FOCUS_FROM) || !Number.isFinite(FOCUS_TO) || FOCUS_TO <= FOCUS_FROM) die("REPLAY_FOCUS_FROM / REPLAY_FOCUS_TO must be ISO instants, FROM before TO");
const csvAt = process.argv.indexOf("--csv");
const CSV = csvAt > 0 ? process.argv[csvAt + 1] : null;
if (csvAt > 0 && !CSV) die("--csv needs a path");
// the thresholds, through the planner's own parser (the mode is not read: the replay always decides)
const cfg = parseLagHoldConfig({ LAG_HOLD_DEPTH_F: process.env.LAG_HOLD_DEPTH_F, LAG_HOLD_STUCK_UNDER_F: process.env.LAG_HOLD_STUCK_UNDER_F,
  LAG_HOLD_STUCK_UNDER_MIN: process.env.LAG_HOLD_STUCK_UNDER_MIN });
const stageMap = parseStagePumpMap(process.env.STAGE_PUMP_MAP);
for (const e of [...cfg.errors, ...(stageMap.error ? [stageMap.error] : [])]) console.warn(e);
if (Object.keys(stageMap.map).length !== 2) die("the replay needs exactly two mapped stages (STAGE_PUMP_MAP)");

/** the windows one_pump_losing, the stage watch and decideLagHold (its poll window, plus a poll of slack) read back before the first reported poll */
const WARMUP_S = Math.max(3 * 3600, POLL_WINDOW * 60 + 600);
/** phaseb.ts currentPlanLead reads store.recentPlans(6): the newest plan of the last 6 h */
const PLAN_MAX_AGE_MS = 6 * 3_600_000;
const num = (v: unknown): number | null => (v == null ? null : Number.isFinite(Number(v)) ? Number(v) : null);

async function main(): Promise<void> {
  const store = new Store(url);
  const pool = (store as unknown as { pool: { query: (q: string, p?: unknown[]) => Promise<{ rows: any[] }> } }).pool;
  const notes: string[] = [];
  /** a table the restore may lack (a rehearsal DB): its rows are then not replayed, and the report says so */
  const optional = async (table: string, q: string, p: unknown[]): Promise<any[]> => {
    try { return (await pool.query(q, p)).rows; } catch (e) {
      if ((e as { code?: string }).code !== "42P01") throw e;
      notes.push(`  NOT REPLAYED: ${table} is absent in this restore`);
      return [];
    }
  };

  const end = num((await pool.query(`SELECT extract(epoch FROM max(ts))::float8 AS t FROM slx_readings`)).rows[0]?.t);
  if (end == null) die("slx_readings is empty in this restore");
  const toS = end as number, fromS = toS - DAYS * 86400, loadFrom = fromS - WARMUP_S;

  const slx: SlxRow[] = (await pool.query(`SELECT extract(epoch FROM ts)::float8 ts, tank_f, tank_target_f, outdoor_f, stages_called FROM slx_readings WHERE ts >= to_timestamp($1) ORDER BY ts`, [loadFrom]))
    .rows.map((x) => ({ ts: Number(x.ts), tank: num(x.tank_f), tgt: num(x.tank_target_f), od: num(x.outdoor_f), stages: Array.isArray(x.stages_called) ? x.stages_called.map((b: unknown) => b === true) : null }));
  const readings: Record<string, PumpReading[]> = {};
  for (const p of Object.values(stageMap.map)) {
    readings[p] = (await pool.query(`SELECT ts::float8 ts, online, state FROM readings WHERE pump_id = $1 AND ts BETWEEN $2 AND $3 ORDER BY ts`, [p, loadFrom - 3600, toS + 60]))
      .rows.map((x) => ({ ts: Number(x.ts), online: x.online === true, state: String(x.state), inlet_c: null, outlet_c: null, ambient_c: null }));
  }
  // every config version: the curve in force at a poll is the newest one observed at or before it (store.curveVersionsSince)
  const versions = (await pool.query(`SELECT extract(epoch FROM observed_at)::float8 AS ts, config FROM hbx_config_versions ORDER BY observed_at, id`)).rows
    .map((x) => ({ ts: Number(x.ts), c: (x.config ?? {}) as Record<string, unknown> }));
  const curves: CurveVersion[] = versions.map(({ ts, c }) => {
    const ok = [c.dot, c.wwsd, c.dbt, c.mbt].every((v) => typeof v === "number" && Number.isFinite(v));
    return { ts, curve: ok ? { dot: c.dot as number, wwsd: c.wwsd as number, dbt: c.dbt as number, mbt: c.mbt as number } : null };
  });
  // the plan blocks, cut down to what autopilot.ts curveDecision reads to call an hour an excursion
  const plans = (await optional("shadow_plans", `SELECT computed_at, plan FROM shadow_plans WHERE computed_at >= to_timestamp($1) ORDER BY computed_at ASC`, [loadFrom - PLAN_MAX_AGE_MS / 1000]))
    .map((x) => ({ atMs: new Date(x.computed_at).getTime(), plan: Array.isArray(x.plan)
      ? x.plan.map((b: Record<string, unknown>) => ({ ts: b.ts, reason: b.reason, sani: b.sani, bank: b.bank, boost: b.boost, storm: b.storm })) : null }));
  const boosts = (await optional("hbx_boosts", `SELECT created_at, target_f, restore_at FROM hbx_boosts WHERE restore_at >= to_timestamp($1) ORDER BY id`, [loadFrom]))
    .map((x) => ({ fromMs: new Date(x.created_at).getTime(), toMs: new Date(x.restore_at).getTime(), targetF: Number(x.target_f) }));

  let pi = -1; // the polls arrive in time order, so the plan in force only ever moves forward
  const excursionAt = (ts: number): string | null => {
    const nowMs = ts * 1000;
    while (pi + 1 < plans.length && plans[pi + 1].atMs <= nowMs) pi++;
    const plan = pi >= 0 && nowMs - plans[pi].atMs <= PLAN_MAX_AGE_MS ? plans[pi].plan : null;
    const ex = excursionInForce(plan, nowMs);
    if (ex) return ex;
    const b = boosts.filter((x) => x.fromMs <= nowMs && nowMs < x.toMs).pop();
    return b ? `an owner boost to ${b.targetF} °F is active` : null;
  };

  // the lagT that really was in force, for the header: the replay swaps it for REPLAY_LAGT_MIN
  {
    const seen: { ts: number; v: number }[] = [];
    for (const { ts, c } of versions) if (typeof c.lagT === "number" && ts <= toS && seen[seen.length - 1]?.v !== c.lagT) seen.push({ ts, v: c.lagT });
    const before = seen.filter((x) => x.ts <= fromS).pop();
    const within = seen.filter((x) => x.ts > fromS);
    if (before || within.length) {
      notes.push(`  HBX lagT really in force: ${[...(before ? [`${before.v} min at the start`] : []), ...within.map((x) => `${x.v} min from ${et(x.ts)}`)].join(" → ")}`);
    }
  }
  notes.push(`  mirror readings ${Object.entries(readings).map(([id, a]) => `${id} ${a.length}`).join(", ")} · config versions ${versions.length} · plans ${plans.length} · boosts ${boosts.length}`);

  const mode = TARGET as "slx" | "curve";
  const res = replay({ slx, readings, curves, excursionAt },
    { lagTMin: LAGT_MIN, depthF: cfg.depthF, stuckUnderF: cfg.stuckUnderF, stuckUnderMin: cfg.stuckUnderMin, stageMap: stageMap.map, target: mode, fromS, pollWindowMin: POLL_WINDOW,
      trackC: (f) => computeTracking(f, ["lag"])[0].value_c });
  console.log(report(res, { lagTMin: LAGT_MIN, depthF: cfg.depthF, stuckUnderF: cfg.stuckUnderF, stuckUnderMin: cfg.stuckUnderMin, target: mode, stageMap: stageMap.map, pollWindowMin: POLL_WINDOW,
    focusFromS: FOCUS_FROM, focusToS: FOCUS_TO, notes }).join("\n"));
  if (CSV) { writeFileSync(CSV, toCsv(res.polls)); console.log(`\nwrote ${res.polls.length} polls to ${CSV}`); }

  await (store as unknown as { pool: { end: () => Promise<void> } }).pool.end().catch(() => {});
  await (store as unknown as { locked?: { end: () => Promise<void> } }).locked?.end().catch(() => {});
}
main().catch((e) => { console.error(e); process.exit(1); });
