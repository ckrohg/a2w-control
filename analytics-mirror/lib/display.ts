// @purpose Pure display classifiers shared by the server-rendered pages: which colour / chip
// class / label the owner sees for an autopilot result, a Phase B setpoint result, a guarded
// write result, a pump event, a Pi health metric, an uptime, or a comm error rate. No React,
// no DB — string/number in, string out — so tests/display.test.ts can pin every branch under
// plain tsx. Pages (app/activity, app/advanced, app/page) import from here; a change to any
// literal below changes what the dashboard says, so keep the tests in step.

// --- Activity timeline tones --------------------------------------------------------------
// ok = it acted (or was already right) → green; warn = a guardrail / rate limiter / refusal
// held it back (the system working as designed, not an error to alarm on) → amber;
// shadow = dry-run / advisory, computed but wrote nothing → grey.
export type Tone = "ok" | "warn" | "shadow";

// Raw autopilot_log.result: "set" | "held" | "would-set" | "rejected…" | "rate-limited".
export function autopilotTone(result: string, dryRun: boolean): Tone {
  if (dryRun || result.startsWith("would")) return "shadow";
  if (result === "set" || result === "held") return "ok";
  return "warn"; // rejected / rate-limited
}

// hbx_writes.result: "accepted" is the only green; anything else was refused.
export function writeTone(result: string): Tone {
  return result === "accepted" ? "ok" : "warn";
}

// phase_b_log.result is free text per pump; match loosely and case-insensitively.
export function phasebTone(result: string | null): Tone {
  const r = (result ?? "").toLowerCase();
  if (r.startsWith("would") || r.includes("dry")) return "shadow";
  if (r.includes("sent") || r.includes("ok") || r.includes("set")) return "ok";
  return "warn";
}

// --- Advanced page: event log chip ----------------------------------------------------------
// Colored chip mirroring the Pi UI: fault/critical → red ("offline"), write → "warn",
// state → blue ("cooling"), anything else → no extra class. Structural subset of lib/db Event.
export type EventLike = { type: string | null; severity: string | null };

export function eventChip(e: EventLike): string {
  const sev = (e.severity ?? "").toLowerCase();
  if (e.type === "fault_on" || e.type === "fault_off" || sev === "critical") return "offline";
  if (e.type && e.type.endsWith("_write")) return "warn";
  if (e.type === "state") return "cooling";
  return "";
}

// --- Advanced page: Pi health card ----------------------------------------------------------
// Green = healthy, amber = watch, red = act, na = metric absent (Linux-only field off the Pi,
// or pre-first-delta CPU%) → grey.
export type Level = "ok" | "warn" | "bad" | "na";

// higher value = worse (temp, cpu, mem, load); pass invert for "lower = worse" (free disk).
export function level(v: number | null | undefined, warn: number, bad: number, invert = false): Level {
  if (v == null || !isFinite(v)) return "na";
  const isBad = invert ? v <= bad : v >= bad;
  const isWarn = invert ? v <= warn : v >= warn;
  return isBad ? "bad" : isWarn ? "warn" : "ok";
}

export const chipClass = (l: Level): string =>
  l === "bad" ? "offline" : l === "warn" ? "warn" : l === "ok" ? "heating" : "off";

// Seconds of uptime → "3d 4h" past a day, else "4h 07m"-style "Hh Mm"; null/NaN → "—".
export function fmtUptime(s: number | null | undefined): string {
  if (s == null || !isFinite(s)) return "—";
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600);
  return d > 0 ? `${d}d ${h}h` : `${h}h ${Math.floor((s % 3600) / 60)}m`;
}

// --- Home page: comm health suffix ----------------------------------------------------------
// The Pi pushes readings.error_rate as a fraction (≤ 1) or a percentage; render " · N% comm err"
// either way, or nothing when the sample has no rate.
export const commPct = (er: number | null): string =>
  er == null ? "" : ` · ${(er <= 1 ? er * 100 : er).toFixed(0)}% comm err`;
