/**
 * @purpose LEARNED SHOWER WINDOW for the lag hold (owner 2026-12-04: "a shower must never go cold", and the window must
 * follow the household's real habits as they shift). Most cold showers on the Nov 22–30 replay STARTED from a tank the
 * zones had already pulled down, so reacting once the water runs is too late. The fix is to let the second pump keep
 * the tank topped up in the hours a shower is likely: inside the window the lag hold is released (laghold.ts
 * showerWindow) and the HBX's own lagT staging runs exactly as it did before the hold existed.
 *
 * The hours are learned each day from the real hot-water meter (TempIQ GET /api/insights/water-flow/history, never
 * tank drops): a "shower" is a draw of at least SW.MIN_GALLONS (or, for a draw without gallons, SW.MIN_MINUTES_NO_GAL
 * minutes). For each local hour, p = Σ decay^age over the showers that started in that hour in the last lookbackD days,
 * divided by Σ decay^age over those days: a decay-weighted share of days with a shower in that hour. An hour with
 * p ≥ threshold is in the window, and so are the preH hours before it (the tank must be topped up BEFORE the water
 * runs).
 *
 * Walk-forward replay (Nov 22–30, 30 showers ≥ 8 gal, local restore + meter history): today's hold left 12
 * troughs under 113 °F; this window (14 d, p ≥ 0.15, 1 h before; ~11 h/day) left 7; no hold at all left 5. Narrower
 * learned windows (p ≥ 0.2, ~7 h) left 9.
 *
 * Unknown ⇒ release: no learned window yet, a failed read with nothing learned in the last SW.MAX_AGE_MS, or the gate
 * cannot run ⇒ `unknown`, and laghold.ts treats unknown as in-window (track). A missing meter can cost money, never a
 * shower. LAG_HOLD_SHOWER_WINDOW=off removes the rule entirely (the hold behaves as before this module).
 */
import { parseUsageHistory, type UsageDraw } from "./hygiene-usage";

export interface ShowerWindowCfg {
  enabled: boolean;
  lookbackD: number;
  threshold: number;
  preH: number;
  minGallons: number;
  decay: number;
  tz: string;
}

export const SW = {
  LOOKBACK_D: 14, LOOKBACK_LO: 7, LOOKBACK_HI: 28,
  THRESHOLD: 0.15, THRESHOLD_LO: 0.05, THRESHOLD_HI: 0.5,
  PRE_H: 1, PRE_LO: 0, PRE_HI: 3,
  MIN_GALLONS: 8, MIN_GAL_LO: 2, MIN_GAL_HI: 30,
  /** a draw without gallons counts as a shower from this many minutes */
  MIN_MINUTES_NO_GAL: 5,
  DECAY: 0.93,
  TZ: "America/New_York",
  /** re-learn at most this often */
  REFRESH_MS: 6 * 3_600_000,
  /** a learned window older than this is not trusted (⇒ unknown ⇒ release) */
  MAX_AGE_MS: 48 * 3_600_000,
  /** TempIQ serves ≤ 7 days per read comfortably (longer windows time out); the lookback is read in chunks */
  CHUNK_D: 7,
  TIMEOUT_MS: 8_000,
} as const;

export function parseShowerWindowCfg(env: Record<string, string | undefined>): { cfg: ShowerWindowCfg; errors: string[] } {
  const errors: string[] = [];
  const num = (key: string, dflt: number, lo: number, hi: number) => {
    const raw = env[key];
    if (raw == null || raw.trim() === "") return dflt;
    const v = Number(raw);
    if (!Number.isFinite(v) || v < lo || v > hi) {
      errors.push(`${key}=${JSON.stringify(raw)} ignored (must be ${lo}–${hi}) — ${dflt}`);
      return dflt;
    }
    return v;
  };
  const gate = (env.LAG_HOLD_SHOWER_WINDOW ?? "on").trim().toLowerCase();
  if (!["on", "off", ""].includes(gate)) errors.push(`LAG_HOLD_SHOWER_WINDOW=${JSON.stringify(env.LAG_HOLD_SHOWER_WINDOW)} is not on|off — on`);
  return {
    cfg: {
      enabled: gate !== "off",
      lookbackD: Math.round(num("LAG_HOLD_SHOWER_LOOKBACK_D", SW.LOOKBACK_D, SW.LOOKBACK_LO, SW.LOOKBACK_HI)),
      threshold: num("LAG_HOLD_SHOWER_THRESHOLD", SW.THRESHOLD, SW.THRESHOLD_LO, SW.THRESHOLD_HI),
      preH: Math.round(num("LAG_HOLD_SHOWER_PRE_H", SW.PRE_H, SW.PRE_LO, SW.PRE_HI)),
      minGallons: num("LAG_HOLD_SHOWER_MIN_GALLONS", SW.MIN_GALLONS, SW.MIN_GAL_LO, SW.MIN_GAL_HI),
      decay: SW.DECAY,
      tz: SW.TZ,
    },
    errors,
  };
}

/** Local calendar day (YYYY-MM-DD) and hour (0–23) of an instant in `tz`. */
export function localDayHour(ms: number, tz: string): { day: string; hour: number } {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" })
    .formatToParts(new Date(ms));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return { day: `${get("year")}-${get("month")}-${get("day")}`, hour: Number(get("hour")) % 24 };
}

/** Whole days from local day a back to local day b (b − a), from their YYYY-MM-DD labels. */
function dayDiff(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

export function isShower(d: UsageDraw, cfg: ShowerWindowCfg): boolean {
  return d.gallons != null ? d.gallons >= cfg.minGallons : d.minutes >= SW.MIN_MINUTES_NO_GAL;
}

export interface ShowerWindow {
  /** local hours (0–23, ascending) in which the lag hold is released */
  hours: number[];
  /** per-hour decay-weighted share of days with a shower starting in that hour, rounded to 0.01 */
  p: number[];
  showers: number;
  learnedAtMs: number;
  /** the local day it was learned for: only showers on days BEFORE it count */
  forDay: string;
}

/** Pure: the window for the local day containing `nowMs`, from draws of the lookback days before it. */
export function learnShowerWindow(draws: UsageDraw[], nowMs: number, cfg: ShowerWindowCfg): ShowerWindow {
  const today = localDayHour(nowMs, cfg.tz).day;
  const w = new Array<number>(24).fill(0);
  let showers = 0;
  for (const d of draws) {
    if (!isShower(d, cfg)) continue;
    const { day, hour } = localDayHour(d.startMs, cfg.tz);
    const age = dayDiff(day, today);
    if (age < 1 || age > cfg.lookbackD) continue;
    w[hour] += Math.pow(cfg.decay, age);
    showers++;
  }
  let norm = 0;
  for (let a = 1; a <= cfg.lookbackD; a++) norm += Math.pow(cfg.decay, a);
  const p = w.map((v) => Math.round((v / norm) * 100) / 100);
  const hot = new Set<number>();
  for (let h = 0; h < 24; h++) {
    if (w[h] / norm >= cfg.threshold - 1e-9) for (let k = 0; k <= cfg.preH; k++) hot.add((h - k + 24) % 24);
  }
  return { hours: [...hot].sort((a, b) => a - b), p, showers, learnedAtMs: nowMs, forDay: today };
}

export type ShowerWindowState = "in_window" | "outside" | "unknown" | "off";
export interface ShowerWindowVerdict { state: ShowerWindowState; reason: string }

/** Pure: is `nowMs` inside the learned window? Unknown when there is no trustworthy window. */
export function showerWindowVerdict(win: ShowerWindow | null, nowMs: number, cfg: ShowerWindowCfg, error: string | null = null): ShowerWindowVerdict {
  if (!cfg.enabled) return { state: "off", reason: "learned shower window off (LAG_HOLD_SHOWER_WINDOW=off)" };
  if (!win || nowMs - win.learnedAtMs > SW.MAX_AGE_MS) {
    return { state: "unknown", reason: `no learned shower window${error ? ` (${error})` : ""} — unknown ⇒ treated as a shower hour` };
  }
  const { hour } = localDayHour(nowMs, cfg.tz);
  if (win.hours.includes(hour)) {
    return { state: "in_window", reason: `${String(hour).padStart(2, "0")}:00 is a learned shower hour (p ${win.p[hour]}, threshold ${cfg.threshold}, ${cfg.preH} h lead; ${win.showers} showers in ${cfg.lookbackD} d)` };
  }
  return { state: "outside", reason: `${String(hour).padStart(2, "0")}:00 is outside the learned shower hours` };
}

/** Reads the lookback (+1 day) of meter draws from TempIQ in ≤ CHUNK_D-day pieces and merges them by start. */
export async function fetchShowerDraws(baseUrl: string, token: string, deviceId: string | null, nowMs: number, cfg: ShowerWindowCfg): Promise<UsageDraw[]> {
  const fromMs = nowMs - (cfg.lookbackD + 1) * 86_400_000;
  const byStart = new Map<number, UsageDraw>();
  for (let a = fromMs; a < nowMs; a += SW.CHUNK_D * 86_400_000) {
    const b = Math.min(a + SW.CHUNK_D * 86_400_000, nowMs);
    const q = new URLSearchParams({ from: new Date(a).toISOString(), to: new Date(b).toISOString() });
    if (deviceId) q.set("device", deviceId);
    const res = await fetch(`${baseUrl}/api/insights/water-flow/history?${q}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(SW.TIMEOUT_MS),
    });
    if (res.status !== 200) throw new Error(`water-flow history HTTP ${res.status}`);
    const h = parseUsageHistory(await res.json());
    if (h.truncated) throw new Error("water-flow history truncated");
    for (const d of h.draws) byStart.set(d.startMs, d);
  }
  return [...byStart.values()].sort((x, y) => x.startMs - y.startMs);
}

/**
 * PRE-BOOST CAP OUTSIDE SHOWER HOURS (owner 2026-12-05). The #135 pre-boosts are learned from tank drops, which are
 * mostly zone calls in winter, so the afternoon/evening window was boosted to ~135 °F every day although the meter
 * shows few showers then. Closed-loop replay (Nov 22 – Dec 4): a boost whose window does NOT start in a learned
 * shower hour, capped at 130 °F, saved ~$5/month with 1 shower under 113 °F instead of 2 (same worst trough);
 * removing those boosts entirely brought back 4 more cold showers, so they are capped, not removed.
 * A window that starts in a learned shower hour is capped at showerCapF instead (owner 2026-12-05, default 127 °F):
 * the morning boost was sized from zone-driven tank drops (~137 °F). Replay with the 130 °F off-hours cap in force:
 * 127 °F saved ~$4/month, worst shower trough unchanged (109.7 vs 109.8 °F), showers under 113 °F 1 → 2, short
 * (<10 min) showers worst 111.6 °F; no morning boost at all brought back a 98 °F shower, so it is capped, not removed.
 * No trustworthy learned window (null) ⇒ no cap at all (the hotter, safe side).
 */
export interface PreBoostLike { windowStart: number; windowEnd: number; boostF: number }
export function capOffHoursPreBoosts<T extends PreBoostLike>(boosts: T[], floorF: number, showerHours: number[] | null, capF: number | null, showerCapF: number | null = null): { boosts: T[]; capped: string[] } {
  if (showerHours == null) return { boosts, capped: [] };
  const capped: string[] = [];
  const out = boosts.map((b) => {
    const inShower = showerHours.includes(b.windowStart);
    const cap = inShower ? showerCapF : capF;
    if (cap == null) return b;
    const maxBoost = Math.max(0, Math.floor(cap - floorF));
    if (b.boostF <= maxBoost) return b;
    capped.push(`${String(b.windowStart).padStart(2, "0")}:00 window +${b.boostF} → +${maxBoost} °F (${inShower ? "learned shower hour" : "not a learned shower hour"}; cap ${cap} °F)`);
    return { ...b, boostF: maxBoost };
  });
  return { boosts: out, capped };
}

function parseCap(env: Record<string, string | undefined>, name: string, dflt: number): { capF: number | null; errors: string[] } {
  const raw = (env[name] ?? "").trim().toLowerCase();
  if (raw === "") return { capF: dflt, errors: [] };
  if (raw === "off") return { capF: null, errors: [] };
  const v = Number(raw);
  if (Number.isFinite(v) && v >= 121 && v <= 140) return { capF: v, errors: [] };
  return { capF: dflt, errors: [`${name}=${JSON.stringify(env[name])} ignored (121–140 or off) — ${dflt}`] };
}
/** PREBOOST_OFFHOURS_CAP_F: a number 121–140 (default 130), or "off" for no cap. */
export function parsePreBoostCap(env: Record<string, string | undefined>): { capF: number | null; errors: string[] } {
  return parseCap(env, "PREBOOST_OFFHOURS_CAP_F", 130);
}
/** PREBOOST_SHOWER_CAP_F: cap for a window that starts in a learned shower hour, 121–140 (default 127), or "off". */
export function parseShowerPreBoostCap(env: Record<string, string | undefined>): { capF: number | null; errors: string[] } {
  return parseCap(env, "PREBOOST_SHOWER_CAP_F", 127);
}
