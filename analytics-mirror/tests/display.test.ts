// @purpose node:assert suite for lib/display.ts — the pure classifiers behind what the owner sees on the
// Activity and Advanced pages and the home pump cards: result word → tone (green/amber/grey), event →
// chip class, Pi metric → level → chip class, uptime seconds → text, comm error rate → suffix. Every
// branch is pinned against the literal strings the pages switch on, so a silent recolour fails here
// instead of being misread on the dashboard. Run: npx tsx tests/display.test.ts
import assert from "node:assert/strict";
import {
  autopilotTone, writeTone, phasebTone, eventChip, level, chipClass, fmtUptime, commPct,
} from "../lib/display";

let n = 0;
const t = (name: string, fn: () => void) => { fn(); n++; console.log(`  ✓ ${name}`); };

// --- autopilotTone: autopilot_log.result ∈ set | held | would-set | rejected… | rate-limited ------
t("autopilotTone: set / held (live) → ok", () => {
  assert.equal(autopilotTone("set", false), "ok");
  assert.equal(autopilotTone("held", false), "ok");
});
t("autopilotTone: would-set → shadow even when dry_run is false", () => {
  assert.equal(autopilotTone("would-set", false), "shadow");
  assert.equal(autopilotTone("would-hold", false), "shadow");
});
t("autopilotTone: dry_run forces shadow regardless of result word", () => {
  assert.equal(autopilotTone("set", true), "shadow");
  assert.equal(autopilotTone("held", true), "shadow");
  assert.equal(autopilotTone("rejected", true), "shadow");
  assert.equal(autopilotTone("rate-limited", true), "shadow");
});
t("autopilotTone: rejected… / rate-limited (live) → warn", () => {
  assert.equal(autopilotTone("rejected", false), "warn");
  assert.equal(autopilotTone("rejected: winter guard", false), "warn");
  assert.equal(autopilotTone("rate-limited", false), "warn");
});
t("autopilotTone: an unknown word is amber, never green", () => {
  assert.equal(autopilotTone("", false), "warn");
  assert.equal(autopilotTone("error", false), "warn");
});

// --- writeTone: hbx_writes.result — only "accepted" is green ---------------------------------------
t("writeTone: accepted → ok", () => assert.equal(writeTone("accepted"), "ok"));
t("writeTone: anything else → warn", () => {
  assert.equal(writeTone("refused"), "warn");
  assert.equal(writeTone("rejected"), "warn");
  assert.equal(writeTone("rate-limited"), "warn");
  assert.equal(writeTone("Accepted"), "warn", "case-sensitive on purpose: the API writes lowercase");
  assert.equal(writeTone(""), "warn");
});

// --- phasebTone: phase_b_log.result is free text; loose, case-insensitive -------------------------
t("phasebTone: would… / …dry… → shadow", () => {
  assert.equal(phasebTone("would-set"), "shadow");
  assert.equal(phasebTone("WOULD send 45C"), "shadow");
  assert.equal(phasebTone("dry-run"), "shadow");
  assert.equal(phasebTone("set (DRY)"), "shadow", "dry wins over set");
});
t("phasebTone: sent / ok / set → ok", () => {
  assert.equal(phasebTone("sent"), "ok");
  assert.equal(phasebTone("Sent 45C to pump1"), "ok");
  assert.equal(phasebTone("ok"), "ok");
  assert.equal(phasebTone("OK"), "ok");
  assert.equal(phasebTone("set"), "ok");
  assert.equal(phasebTone("setpoint written"), "ok");
});
t("phasebTone: null / empty / refusal → warn", () => {
  assert.equal(phasebTone(null), "warn");
  assert.equal(phasebTone(""), "warn");
  assert.equal(phasebTone("rejected"), "warn");
  assert.equal(phasebTone("rate-limited"), "warn");
  assert.equal(phasebTone("error: modbus timeout"), "warn");
});

// --- eventChip: pump_events type/severity → chip class --------------------------------------------
t("eventChip: fault_on / fault_off → offline (red)", () => {
  assert.equal(eventChip({ type: "fault_on", severity: null }), "offline");
  assert.equal(eventChip({ type: "fault_off", severity: "info" }), "offline");
});
t("eventChip: critical severity is red whatever the type", () => {
  assert.equal(eventChip({ type: "state", severity: "critical" }), "offline");
  assert.equal(eventChip({ type: "setpoint_write", severity: "CRITICAL" }), "offline");
  assert.equal(eventChip({ type: null, severity: "critical" }), "offline");
});
t("eventChip: *_write → warn", () => {
  assert.equal(eventChip({ type: "setpoint_write", severity: null }), "warn");
  assert.equal(eventChip({ type: "mode_write", severity: "info" }), "warn");
  assert.equal(eventChip({ type: "_write", severity: null }), "warn");
});
t("eventChip: state → cooling (blue)", () => {
  assert.equal(eventChip({ type: "state", severity: null }), "cooling");
  assert.equal(eventChip({ type: "state", severity: "info" }), "cooling");
});
t("eventChip: other / unknown → no extra class", () => {
  assert.equal(eventChip({ type: "defrost", severity: null }), "");
  assert.equal(eventChip({ type: "comm_drop", severity: "high" }), "");
  assert.equal(eventChip({ type: null, severity: null }), "");
  assert.equal(eventChip({ type: "write_done", severity: null }), "", "only a _write suffix counts");
});

// --- level: Pi health thresholds, normal (higher = worse) and inverted (lower = worse) --------------
t("level normal: below warn → ok, at/above warn → warn, at/above bad → bad", () => {
  assert.equal(level(69.9, 70, 90), "ok");
  assert.equal(level(70, 70, 90), "warn");
  assert.equal(level(89.9, 70, 90), "warn");
  assert.equal(level(90, 70, 90), "bad");
  assert.equal(level(150, 70, 90), "bad");
  assert.equal(level(0, 70, 90), "ok");
});
t("level inverted (free disk %): above warn → ok, at/below warn → warn, at/below bad → bad", () => {
  assert.equal(level(15.1, 15, 8, true), "ok");
  assert.equal(level(15, 15, 8, true), "warn");
  assert.equal(level(8.1, 15, 8, true), "warn");
  assert.equal(level(8, 15, 8, true), "bad");
  assert.equal(level(0, 15, 8, true), "bad");
  assert.equal(level(100, 15, 8, true), "ok");
});
t("level: null / undefined / NaN / Infinity → na", () => {
  assert.equal(level(null, 70, 90), "na");
  assert.equal(level(undefined, 70, 90), "na");
  assert.equal(level(NaN, 70, 90), "na");
  assert.equal(level(Infinity, 70, 90), "na");
  assert.equal(level(null, 15, 8, true), "na");
});
t("level: the page's load thresholds scale with core count", () => {
  const ncpu = 4;
  assert.equal(level(3.9, ncpu, ncpu * 2), "ok");
  assert.equal(level(4, ncpu, ncpu * 2), "warn");
  assert.equal(level(8, ncpu, ncpu * 2), "bad");
});

// --- chipClass: level → CSS chip class -------------------------------------------------------------
t("chipClass: bad→offline, warn→warn, ok→heating, na→off", () => {
  assert.equal(chipClass("bad"), "offline");
  assert.equal(chipClass("warn"), "warn");
  assert.equal(chipClass("ok"), "heating");
  assert.equal(chipClass("na"), "off");
});

// --- fmtUptime: seconds → text ----------------------------------------------------------------------
t("fmtUptime: under an hour → 0h Nm", () => {
  assert.equal(fmtUptime(0), "0h 0m");
  assert.equal(fmtUptime(59), "0h 0m");
  assert.equal(fmtUptime(60), "0h 1m");
  assert.equal(fmtUptime(45 * 60 + 30), "0h 45m");
  assert.equal(fmtUptime(3599), "0h 59m");
});
t("fmtUptime: hours → Hh Mm (minutes floored)", () => {
  assert.equal(fmtUptime(3600), "1h 0m");
  assert.equal(fmtUptime(5 * 3600 + 7 * 60 + 59), "5h 7m");
  assert.equal(fmtUptime(23 * 3600 + 59 * 60), "23h 59m");
});
t("fmtUptime: a day or more → Dd Hh (minutes dropped)", () => {
  assert.equal(fmtUptime(86400), "1d 0h");
  assert.equal(fmtUptime(86400 + 3599), "1d 0h");
  assert.equal(fmtUptime(3 * 86400 + 4 * 3600 + 50 * 60), "3d 4h");
  assert.equal(fmtUptime(45 * 86400 + 23 * 3600), "45d 23h");
});
t("fmtUptime: null / undefined / NaN → —", () => {
  assert.equal(fmtUptime(null), "—");
  assert.equal(fmtUptime(undefined), "—");
  assert.equal(fmtUptime(NaN), "—");
  assert.equal(fmtUptime(Infinity), "—");
});

// --- commPct: readings.error_rate (fraction or %) → suffix -------------------------------------------
t("commPct: null → empty string (no suffix on the card)", () => assert.equal(commPct(null), ""));
t("commPct: 0 → 0% comm err", () => assert.equal(commPct(0), " · 0% comm err"));
t("commPct: a fraction is scaled to percent", () => {
  assert.equal(commPct(0.034), " · 3% comm err");
  assert.equal(commPct(0.125), " · 13% comm err");
  assert.equal(commPct(1), " · 100% comm err", "1 is read as a fraction (100%), not 1%");
});
t("commPct: a value above 1 is already a percentage", () => {
  assert.equal(commPct(1.4), " · 1% comm err");
  assert.equal(commPct(12.6), " · 13% comm err");
  assert.equal(commPct(100), " · 100% comm err");
});

console.log(`display.test.ts: ${n} groups passed`);
