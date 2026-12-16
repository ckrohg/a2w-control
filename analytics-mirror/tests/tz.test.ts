// @purpose node:assert suite for lib/tz.ts — server-rendered timestamps must come out in Eastern time
// whatever the function's own TZ is. Pins: asDate reads numbers below 1e12 as epoch SECONDS and larger
// numbers as MILLISECONDS (a Date passes through); fmtTime / fmtDay / fmtDateTime honour DISPLAY_TZ;
// the EST↔EDT switch happens on the real 2026 DST dates (Mar 8 forward, Nov 1 back) so a March date
// and a November date each land on both sides. DISPLAY_TZ is forced to America/New_York before tz.ts
// is loaded (it reads process.env at import), and the process TZ is pinned to UTC so a pass here does
// not depend on the developer's machine. Run: npx tsx tests/tz.test.ts
import assert from "node:assert/strict";

process.env.DISPLAY_TZ = "America/New_York";
process.env.TZ = "UTC";

let n = 0;
const t = (name: string, fn: () => void) => { fn(); n++; console.log(`  ✓ ${name}`); };
// ICU ≥ 72 puts a narrow no-break space (U+202F) before AM/PM; normalise so the literals read plainly.
const norm = (s: string) => s.replace(/\s/g, " ");

(async () => {
  const { DISPLAY_TZ, fmtTime, fmtDay, fmtDateTime } = await import("../lib/tz");

  t("DISPLAY_TZ picked up the forced env", () => assert.equal(DISPLAY_TZ, "America/New_York"));

  // 2026-03-07T17:00Z: EST (UTC−5), the day before DST starts → 12:00 PM.
  const marEst = Date.parse("2026-03-07T17:00:00Z");
  // 2026-03-09T17:00Z: EDT (UTC−4), the day after DST starts → 01:00 PM.
  const marEdt = Date.parse("2026-03-09T17:00:00Z");
  // 2026-10-31T17:00Z: EDT, the day before DST ends → 01:00 PM.
  const novEdt = Date.parse("2026-10-31T17:00:00Z");
  // 2026-11-02T17:00Z: EST, the day after DST ends → 12:00 PM.
  const novEst = Date.parse("2026-11-02T17:00:00Z");

  t("asDate: epoch seconds (< 1e12) are scaled to ms", () => {
    assert.equal(norm(fmtTime(marEst / 1000)), "12:00 PM");
    assert.equal(norm(fmtDay(marEst / 1000)), "Mar 7");
    assert.equal(norm(fmtDateTime(marEst / 1000)), "Mar 7, 12:00 PM");
  });
  t("asDate: epoch milliseconds (≥ 1e12) pass through unscaled", () => {
    assert.equal(norm(fmtTime(marEst)), "12:00 PM");
    assert.equal(norm(fmtDay(marEst)), "Mar 7");
    assert.equal(norm(fmtDateTime(marEst)), "Mar 7, 12:00 PM");
  });
  t("asDate: a Date is used as-is", () => {
    const d = new Date(marEst);
    assert.equal(norm(fmtTime(d)), "12:00 PM");
    assert.equal(norm(fmtDay(d)), "Mar 7");
    assert.equal(norm(fmtDateTime(d)), "Mar 7, 12:00 PM");
  });
  t("asDate: seconds vs ms agree for the same instant across all three formatters", () => {
    for (const ms of [marEst, marEdt, novEdt, novEst]) {
      assert.equal(fmtTime(ms / 1000), fmtTime(ms));
      assert.equal(fmtDay(ms / 1000), fmtDay(ms));
      assert.equal(fmtDateTime(ms / 1000), fmtDateTime(new Date(ms)));
    }
  });
  t("asDate: the 1e12 boundary — 1e12−1 is seconds (year 33658), 1e12 is ms (Sep 2001)", () => {
    assert.equal(norm(fmtDay(1e12)), "Sep 8", "1e12 ms = 2001-09-09T01:46:40Z = Sep 8 evening Eastern");
    assert.notEqual(fmtDay(1e12 - 1), fmtDay(1e12), "just below 1e12 is scaled ×1000 into a far-future year");
  });

  t("March: 17:00Z is 12:00 PM EST the day before DST, 01:00 PM EDT the day after", () => {
    assert.equal(norm(fmtTime(marEst / 1000)), "12:00 PM");
    assert.equal(norm(fmtTime(marEdt / 1000)), "01:00 PM");
    assert.equal(norm(fmtDateTime(marEdt / 1000)), "Mar 9, 01:00 PM");
  });
  t("November: 17:00Z is 01:00 PM EDT the day before DST ends, 12:00 PM EST the day after", () => {
    assert.equal(norm(fmtTime(novEdt / 1000)), "01:00 PM");
    assert.equal(norm(fmtTime(novEst / 1000)), "12:00 PM");
    assert.equal(norm(fmtDateTime(novEdt / 1000)), "Oct 31, 01:00 PM");
    assert.equal(norm(fmtDateTime(novEst / 1000)), "Nov 2, 12:00 PM");
  });
  t("the DST edge itself: 2026-03-08 06:59Z is 01:59 AM EST, 07:00Z is 03:00 AM EDT", () => {
    assert.equal(norm(fmtTime(Date.parse("2026-03-08T06:59:00Z") / 1000)), "01:59 AM");
    assert.equal(norm(fmtTime(Date.parse("2026-03-08T07:00:00Z") / 1000)), "03:00 AM");
  });
  t("the DST edge itself: 2026-11-01 05:59Z is 01:59 AM EDT, 06:00Z is 01:00 AM EST", () => {
    assert.equal(norm(fmtTime(Date.parse("2026-11-01T05:59:00Z") / 1000)), "01:59 AM");
    assert.equal(norm(fmtTime(Date.parse("2026-11-01T06:00:00Z") / 1000)), "01:00 AM");
  });

  t("fmtDay: a UTC-evening instant that is already the next day in UTC still shows the Eastern day", () => {
    // 2026-11-02T03:30Z = Nov 1, 10:30 PM EST — the bug the module exists to fix.
    const lateEst = Date.parse("2026-11-02T03:30:00Z") / 1000;
    assert.equal(norm(fmtDay(lateEst)), "Nov 1");
    assert.equal(norm(fmtTime(lateEst)), "10:30 PM");
    assert.equal(norm(fmtDateTime(lateEst)), "Nov 1, 10:30 PM");
    // 2026-07-15T02:15Z = Jul 14, 10:15 PM EDT
    const lateEdt = Date.parse("2026-07-15T02:15:00Z") / 1000;
    assert.equal(norm(fmtDateTime(lateEdt)), "Jul 14, 10:15 PM");
  });

  console.log(`tz.test.ts: ${n} groups passed`);
})().catch((e) => { console.error(e); process.exit(1); });
