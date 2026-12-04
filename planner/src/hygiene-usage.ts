/**
 * @purpose I8 usage gate (owner 2026-12-04): the daily 140 °F sanitize exists to pasteurize the DHW coil's
 * potable slug (a ~2 gal copper coil inside the buffer). Water that has been pushed through the coil by real use
 * is not stagnant, so the soak only needs to run when the coil has NOT been flushed in the last
 * HYGIENE_STAGNATION_H. "Flushed" comes from the real hot-water meter (TempIQ GET /api/insights/water-flow/history),
 * never from tank drops (those are mostly zone calls in winter). Any doubt about the meter ⇒ "unknown", and the
 * caller keeps the plain interval rule: a missing feed can never skip a needed soak.
 */

export interface UsageCfg {
  enabled: boolean;
  /** the coil counts as stagnant after this many hours without a flush */
  stagnationH: number;
  /** flushed by volume: draws in the window total at least this many gallons (when every draw has gallons) */
  flushGallons: number;
  /** flushed by time: draws in the window total at least this many minutes (fallback when gallons are missing) */
  flushMinutes: number;
}

export const USAGE_DEFAULTS: UsageCfg = { enabled: true, stagnationH: 24, flushGallons: 3, flushMinutes: 2 };
/** the meter's newest sample must be this fresh … */
export const USAGE_FRESH_MS = 15 * 60_000;
/** … and no hole in its samples inside the window may be longer than this */
export const USAGE_MAX_GAP_MIN = 60;
/** history is re-read at most this often */
export const USAGE_REFRESH_MS = 10 * 60_000;
export const USAGE_TIMEOUT_MS = 5_000;

export function parseUsageCfg(env: Record<string, string | undefined>): { cfg: UsageCfg; errors: string[] } {
  const errors: string[] = [];
  const num = (key: string, dflt: number, lo: number, hi: number) => {
    const raw = env[key];
    if (raw == null || raw.trim() === "") return dflt;
    const v = Number(raw);
    if (!Number.isFinite(v) || v < lo || v > hi) {
      errors.push(`${key}="${raw}" is not a number from ${lo} to ${hi}; using ${dflt}`);
      return dflt;
    }
    return v;
  };
  const gate = (env.HYGIENE_USAGE_GATE ?? "on").trim().toLowerCase();
  if (!["on", "off", ""].includes(gate)) errors.push(`HYGIENE_USAGE_GATE="${env.HYGIENE_USAGE_GATE}" is not on|off; using on`);
  return {
    cfg: {
      enabled: gate !== "off",
      stagnationH: num("HYGIENE_STAGNATION_H", USAGE_DEFAULTS.stagnationH, 6, 72),
      flushGallons: num("HYGIENE_FLUSH_GALLONS", USAGE_DEFAULTS.flushGallons, 0.5, 50),
      flushMinutes: num("HYGIENE_FLUSH_MINUTES", USAGE_DEFAULTS.flushMinutes, 0.25, 60),
    },
    errors,
  };
}

export interface UsageDraw { startMs: number; endMs: number; minutes: number; gallons: number | null; openEnd: boolean }
export interface UsageHistory {
  lastSampleAtMs: number | null;
  gaps: { fromMs: number; toMs: number; minutes: number }[];
  gapCount: number;
  truncated: boolean;
  draws: UsageDraw[];
}

const ms = (v: unknown): number | null => {
  if (typeof v !== "string") return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
};

/** Defensive parse of the TempIQ history payload; throws on a shape it cannot trust. */
export function parseUsageHistory(body: unknown): UsageHistory {
  const b = body as Record<string, any>;
  if (!b || typeof b !== "object" || !Array.isArray(b.draws) || !b.coverage || typeof b.coverage !== "object") {
    throw new Error("water-flow history: unexpected payload");
  }
  const draws: UsageDraw[] = [];
  for (const d of b.draws as any[]) {
    const s = ms(d?.start), e = ms(d?.end);
    const minutes = Number(d?.minutes);
    if (s == null || e == null || !Number.isFinite(minutes)) throw new Error("water-flow history: malformed draw");
    const g = d?.gallons;
    draws.push({ startMs: s, endMs: e, minutes, gallons: typeof g === "number" && Number.isFinite(g) ? g : null, openEnd: d?.open_end === true });
  }
  const gaps = Array.isArray(b.coverage.gaps)
    ? (b.coverage.gaps as any[]).map((g) => ({ fromMs: ms(g?.from) ?? NaN, toMs: ms(g?.to) ?? NaN, minutes: Number(g?.minutes) }))
    : [];
  return {
    lastSampleAtMs: ms(b.coverage.lastSampleAt),
    gaps,
    gapCount: Number(b.coverage.gapCount ?? gaps.length) || 0,
    truncated: b.truncated === true,
    draws,
  };
}

export type UsageState = "flushed" | "not_flushed" | "unknown";
export interface UsageVerdict {
  state: UsageState;
  basis: "gallons" | "minutes" | null;
  /** the total in the window, in the basis' unit */
  total: number | null;
  lastFlushAtMs: number | null;
  reason: string;
}

const r1 = (v: number) => Math.round(v * 10) / 10;

export function decideUsage(h: UsageHistory | null, nowMs: number, cfg: UsageCfg, fetchError: string | null = null): UsageVerdict {
  const unknown = (why: string): UsageVerdict => ({ state: "unknown", basis: null, total: null, lastFlushAtMs: null, reason: `meter unknown (${why}) ⇒ interval rule` });
  if (!cfg.enabled) return unknown("usage gate off");
  if (fetchError) return unknown(fetchError);
  if (!h) return unknown("no history read yet");
  if (h.truncated) return unknown("history truncated");
  if (h.lastSampleAtMs == null || nowMs - h.lastSampleAtMs > USAGE_FRESH_MS) {
    return unknown(h.lastSampleAtMs == null ? "no samples" : `newest sample ${Math.round((nowMs - h.lastSampleAtMs) / 60_000)} min old`);
  }
  const fromMs = nowMs - cfg.stagnationH * 3_600_000;
  const badGap = h.gaps.find((g) => g.minutes > USAGE_MAX_GAP_MIN && g.toMs > fromMs);
  if (badGap) return unknown(`${Math.round(badGap.minutes)}-min gap in the meter's samples`);

  // a draw counts if it reached into the window; only its part inside the window counts toward minutes
  const inWin = h.draws.filter((d) => d.endMs > fromMs && d.startMs <= nowMs);
  const useGallons = inWin.length > 0 && inWin.every((d) => d.gallons != null);
  let total = 0;
  let lastFlushAtMs: number | null = null;
  if (useGallons) {
    total = inWin.reduce((s, d) => s + (d.gallons as number), 0);
  } else {
    // an open_end draw is still running (or its end was not seen): its minutes so far count
    for (const d of inWin) total += Math.max(0, (Math.min(d.endMs, nowMs) - Math.max(d.startMs, fromMs)) / 60_000);
  }
  if (inWin.length) lastFlushAtMs = Math.max(...inWin.map((d) => d.endMs));
  const need = useGallons ? cfg.flushGallons : cfg.flushMinutes;
  const unit = useGallons ? "gal" : "min";
  const basis = useGallons ? "gallons" : "minutes";
  if (total >= need) {
    const agoH = lastFlushAtMs != null ? r1((nowMs - lastFlushAtMs) / 3_600_000) : null;
    return {
      state: "flushed", basis, total: r1(total), lastFlushAtMs,
      reason: `hot water used: ${r1(total)} ${unit} in ${cfg.stagnationH} h (${inWin.length} draw${inWin.length === 1 ? "" : "s"}, last ${agoH} h ago) ≥ ${need} ${unit} — coil flushed, sanitize skipped`,
    };
  }
  return {
    state: "not_flushed", basis, total: r1(total), lastFlushAtMs,
    reason: `only ${r1(total)} ${unit} of hot water in ${cfg.stagnationH} h (< ${need} ${unit}) — coil stagnant, sanitize by the interval rule`,
  };
}

/** One history read covering the stagnation window plus an hour, newest first from TempIQ. */
export async function fetchUsageHistory(baseUrl: string, token: string, deviceId: string | null, nowMs: number, cfg: UsageCfg): Promise<UsageHistory> {
  const from = new Date(nowMs - (cfg.stagnationH + 1) * 3_600_000).toISOString();
  const to = new Date(nowMs).toISOString();
  const q = new URLSearchParams({ from, to });
  if (deviceId) q.set("device", deviceId);
  const res = await fetch(`${baseUrl}/api/insights/water-flow/history?${q}`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(USAGE_TIMEOUT_MS),
  });
  if (res.status !== 200) throw new Error(`water-flow history HTTP ${res.status}`);
  return parseUsageHistory(await res.json());
}
