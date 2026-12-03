/**
 * @purpose Assertions for the TempIQ source of the hot-water flow watch (dhwflow-tempiq.ts). Pins: DHW_FLOW_SOURCE and
 * its defaults (tempiq with TEMPIQ_SURFACE_TOKEN, else off; an unknown value is the default with a config error; tempiq
 * without the token is off); the defensive response mapping; a repeated `sampledAt` is one sample however often it is
 * polled; a sample carries the meter's time, so a draw polled every 30 s comes out as samples 60 s apart; `flowing`
 * null or no `sampledAt` is no sample and does not use up that `sampledAt`; `connected` absent is null; the tempiq
 * sample interval is max(poll, 60 s), so three of them are 180 s; 401 / 403 / 404 back off 1 → 15 min doubling, log
 * once per streak and start over after the next answer; a 5xx, a timeout or a thrown non-Error is retried every poll
 * and leaves the last sample to age. The HTTP call is scripted by overriding TempiqFlowReader.fetchReading — no network.
 * Run with: npx tsx planner/src/dhwflow-tempiq.test.ts
 */
import assert from "node:assert/strict";
import {
  TempiqFlowReader, WaterFlowHttpError, failureKind, freshSample, nextBackoffMs, parseDhwFlowSource, parseWaterFlow,
  sampleIntervalSeconds, type WaterFlowReading,
} from "./dhwflow-tempiq";

const T0 = Date.parse("2026-12-03T06:30:00-05:00");
/** `n` seconds after T0, ms */
const s = (n: number) => T0 + n * 1000;
const iso = (ms: number) => new Date(ms).toISOString();
/** the body TempIQ sends for a reading taken at `sampledAtMs` */
const body = (sampledAtMs: number | null, flowing: boolean | null, over: Record<string, unknown> = {}) => ({
  propertyId: "prop-1", equipmentId: "eq-1", deviceName: "Main water meter", flowing,
  sampledAt: sampledAtMs == null ? null : iso(sampledAtMs), ageSec: sampledAtMs == null ? null : 12,
  connected: true, connectedAt: iso(T0 - 86_400_000), generatedAt: iso(T0), ...over,
});

/** A reader whose HTTP call answers `answer` (a body as TempIQ sends it) or throws `fail`. */
class FakeReader extends TempiqFlowReader {
  calls = 0;
  answer: unknown = body(null, null);
  fail: unknown = undefined;
  constructor() { super("https://tempiq.test", "token"); }
  protected override async fetchReading(): Promise<WaterFlowReading> {
    this.calls++;
    if (this.fail !== undefined) throw this.fail;
    return parseWaterFlow(this.answer);
  }
}

// the reader's log lines, captured: "log once per streak" is asserted on them
const logs: string[] = [];
const real = { warn: console.warn, log: console.log };
const warns = () => logs.filter((l) => l.startsWith("warn ")).length;

(async () => {
  console.warn = (...a: unknown[]) => { logs.push(`warn ${a.join(" ")}`); };
  console.log = (...a: unknown[]) => { logs.push(`log ${a.join(" ")}`); };
  try {
    // ── 1. DHW_FLOW_SOURCE: tempiq when the token is set, else off; unknown ⇒ the default + a config error ──────────────
    assert.deepEqual(parseDhwFlowSource({}), { source: "off", errors: [] });
    assert.deepEqual(parseDhwFlowSource({ TEMPIQ_SURFACE_TOKEN: "" }), { source: "off", errors: [] });
    assert.deepEqual(parseDhwFlowSource({ TEMPIQ_SURFACE_TOKEN: "t" }), { source: "tempiq", errors: [] });
    assert.deepEqual(parseDhwFlowSource({ DHW_FLOW_SOURCE: "", TEMPIQ_SURFACE_TOKEN: "t" }), { source: "tempiq", errors: [] });
    assert.deepEqual(parseDhwFlowSource({ DHW_FLOW_SOURCE: " TempIQ ", TEMPIQ_SURFACE_TOKEN: "t" }), { source: "tempiq", errors: [] });
    assert.deepEqual(parseDhwFlowSource({ DHW_FLOW_SOURCE: "off", TEMPIQ_SURFACE_TOKEN: "t" }), { source: "off", errors: [] });
    assert.deepEqual(parseDhwFlowSource({ DHW_FLOW_SOURCE: "streamlabs", TEMPIQ_SURFACE_TOKEN: "t" }), { source: "streamlabs", errors: [] });
    assert.deepEqual(parseDhwFlowSource({ DHW_FLOW_SOURCE: "streamlabs" }), { source: "streamlabs", errors: [] });
    assert.deepEqual(parseDhwFlowSource({ DHW_FLOW_SOURCE: "direct", TEMPIQ_SURFACE_TOKEN: "t" }),
      { source: "tempiq", errors: ['DHW_FLOW_SOURCE="direct" ignored (tempiq | streamlabs | off) — tempiq'] });
    assert.deepEqual(parseDhwFlowSource({ DHW_FLOW_SOURCE: "direct" }),
      { source: "off", errors: ['DHW_FLOW_SOURCE="direct" ignored (tempiq | streamlabs | off) — off'] });
    assert.deepEqual(parseDhwFlowSource({ DHW_FLOW_SOURCE: "tempiq" }),
      { source: "off", errors: ["DHW_FLOW_SOURCE=tempiq needs TEMPIQ_SURFACE_TOKEN — off"] });

    // ── 2. the response mapping: the fields the watch reads, and nulls for anything absent or mistyped ─────────────────
    const NOTHING = { flowing: null, sampledAtMs: null, connected: null, deviceName: null };
    assert.deepEqual(parseWaterFlow(body(s(5), true)), { flowing: true, sampledAtMs: s(5), connected: true, deviceName: "Main water meter" });
    assert.deepEqual(parseWaterFlow(body(null, null, { connected: null, deviceName: null })), NOTHING);
    for (const junk of [null, undefined, "nope", 42, [], { sampledAt: "yesterday" }, { flowing: "true", sampledAt: s(5), connected: 1, deviceName: "  " }]) {
      assert.deepEqual(parseWaterFlow(junk), NOTHING, `junk body ${JSON.stringify(junk)}`);
    }

    // ── 3. a sample needs a sampledAt, a boolean flowing, and a sampledAt NEWER than the last sample's ─────────────────
    const rd = (sampledAtMs: number | null, flowing: boolean | null): WaterFlowReading => ({ flowing, sampledAtMs, connected: null, deviceName: null });
    assert.deepEqual(freshSample(rd(s(60), true), null), { flowing: true, atMs: s(60), connected: null });
    assert.equal(freshSample(rd(null, true), null), null);
    assert.equal(freshSample(rd(s(60), null), null), null);
    assert.equal(freshSample(rd(s(60), true), s(60)), null, "the same sampledAt again");
    assert.equal(freshSample(rd(s(59), false), s(60)), null, "an older sampledAt");
    assert.deepEqual(freshSample(rd(s(61), false), s(60)), { flowing: false, atMs: s(61), connected: null });

    // ── 4. the sample interval: TempIQ's 60 s cadence for tempiq (three of them = 180 s), the poll for the direct path ──
    assert.equal(sampleIntervalSeconds("tempiq", 30), 60);
    assert.equal(3 * sampleIntervalSeconds("tempiq", 30), 180);
    assert.equal(sampleIntervalSeconds("tempiq", 90), 90);
    assert.equal(sampleIntervalSeconds("streamlabs", 30), 30);
    assert.equal(sampleIntervalSeconds("off", 30), 30);

    // ── 5. which failures back off, and the schedule ──────────────────────────────────────────────────────────────────
    assert.equal(failureKind(new WaterFlowHttpError(401)), "auth");
    assert.equal(failureKind(new WaterFlowHttpError(403)), "auth");
    assert.equal(failureKind(new WaterFlowHttpError(404)), "missing");
    assert.equal(failureKind(new WaterFlowHttpError(503)), null);
    assert.equal(failureKind(new Error("The operation was aborted due to timeout")), null);
    assert.equal(failureKind("socket hang up"), null);
    {
      const minutes: number[] = [];
      for (let i = 0, b = 0; i < 7; i++) { b = nextBackoffMs(b); minutes.push(b / 60_000); }
      assert.deepEqual(minutes, [1, 2, 4, 8, 15, 15, 15]);
    }

    // ── 6. the same sampledAt, polled twice, is one sample; the sample's time is sampledAt, not the poll's ─────────────
    {
      const r = new FakeReader();
      r.answer = body(s(5), true); // the meter reported at :05; the planner polls at :20 and :50
      assert.deepEqual(await r.poll(s(20)), { flowing: true, atMs: s(5), connected: true });
      assert.equal(await r.poll(s(50)), null, "a repeat of the same sampledAt is not a second sample");
      r.answer = body(s(65), true);
      assert.deepEqual(await r.poll(s(80)), { flowing: true, atMs: s(65), connected: true });
      assert.equal(r.calls, 3, "every poll asks TempIQ");
      assert.deepEqual(r.status(s(80)), { device_name: "Main water meter", last_sample_at: iso(s(65)), sample_age_s: 15, error: null, retry_at: null });
      assert.equal(r.status(s(245)).sample_age_s, 180, "the age runs from the sample's own time");
    }

    // ── 7. a draw of 2 min and more, polled every 30 s: four samples 60 s apart, at the meter's times ──────────────────
    {
      const r = new FakeReader();
      const got: { flowing: boolean; atMs: number }[] = [];
      // the meter reports flowing at 0:05, 1:05 and 2:05 and stopped at 3:05; TempIQ serves the newest reading
      for (let t = 20; t <= 230; t += 30) {
        const k = Math.floor((t - 5) / 60);
        r.answer = body(s(5 + 60 * k), k < 3);
        const x = await r.poll(s(t));
        if (x) got.push({ flowing: x.flowing, atMs: x.atMs });
      }
      assert.equal(r.calls, 8);
      assert.deepEqual(got, [
        { flowing: true, atMs: s(5) }, { flowing: true, atMs: s(65) }, { flowing: true, atMs: s(125) }, { flowing: false, atMs: s(185) },
      ]);
    }

    // ── 8. flowing null or no sampledAt is no sample, and does not use up that sampledAt; connected absent is null ─────
    {
      const r = new FakeReader();
      const w0 = warns();
      assert.equal(await r.poll(s(20)), null, "TempIQ has no reading yet");
      r.answer = body(s(65), null);
      assert.equal(await r.poll(s(80)), null, "flowing null is no sample");
      assert.equal(r.status(s(80)).last_sample_at, null);
      r.answer = body(s(65), false, { connected: undefined });
      assert.deepEqual(await r.poll(s(110)), { flowing: false, atMs: s(65), connected: null });
      r.answer = { flowing: true };
      assert.equal(await r.poll(s(140)), null, "no sampledAt is no sample");
      assert.equal(warns() - w0, 0, "none of that is a failure");
    }

    // ── 9. 401: 1 → 15 min doubling, one log line for the streak; the next answer ends it and a new streak starts over ──
    {
      const r = new FakeReader();
      const w0 = warns();
      r.answer = body(s(-25), true);
      assert.ok(await r.poll(s(-10)));
      r.fail = new WaterFlowHttpError(401);
      const fetchedAt: number[] = [];
      for (let t = 0; t <= 2700; t += 30) {
        const before = r.calls;
        assert.equal(await r.poll(s(t)), null);
        if (r.calls > before) fetchedAt.push(t);
      }
      assert.deepEqual(fetchedAt, [0, 60, 180, 420, 900, 1800, 2700], "1, 2, 4, 8, 15 and 15 min between tries");
      assert.equal(warns() - w0, 1, "logged once for the streak");
      assert.match(logs[logs.length - 1], /^warn .*HTTP 401.*TEMPIQ_SURFACE_TOKEN/);
      assert.deepEqual(r.status(s(2700)), {
        device_name: "Main water meter", last_sample_at: iso(s(-25)), sample_age_s: 2725, error: "tempiq water-flow: HTTP 401", retry_at: iso(s(3600)),
      }, "the last sample is kept and ages");

      r.fail = undefined;
      r.answer = body(s(3590), false);
      const c0 = r.calls;
      assert.equal(await r.poll(s(3570)), null);
      assert.equal(r.calls, c0, "still backing off");
      assert.deepEqual(await r.poll(s(3600)), { flowing: false, atMs: s(3590), connected: true });
      assert.match(logs[logs.length - 1], /^log .*answers again/);
      assert.equal(r.status(s(3600)).error, null);
      assert.equal(r.status(s(3600)).retry_at, null);

      r.fail = new WaterFlowHttpError(403);
      assert.equal(await r.poll(s(3630)), null); // asked: 403, back off 1 min
      assert.equal(await r.poll(s(3660)), null); // not asked
      assert.equal(await r.poll(s(3690)), null); // asked again
      assert.equal(r.calls - c0, 3, "a new streak starts at 1 min again");
      assert.equal(warns() - w0, 2, "…and is logged again");
    }

    // ── 10. 404 (no endpoint, or no meter): the same backoff, its own line ────────────────────────────────────────────
    {
      const r = new FakeReader();
      const w0 = warns();
      r.fail = new WaterFlowHttpError(404);
      assert.equal(await r.poll(s(0)), null);
      assert.equal(await r.poll(s(30)), null);
      assert.equal(r.calls, 1, "a 404 backs off too");
      assert.equal(await r.poll(s(60)), null);
      assert.equal(r.calls, 2);
      assert.equal(warns() - w0, 1);
      assert.match(logs[logs.length - 1], /^warn .*HTTP 404.*no meter is linked/);
    }

    // ── 11. a 5xx, a timeout, a thrown non-Error: asked again on every poll, one line, and the last sample ages ────────
    {
      const r = new FakeReader();
      const w0 = warns();
      r.answer = body(s(5), true);
      assert.ok(await r.poll(s(20)));
      r.fail = new WaterFlowHttpError(503);
      assert.equal(await r.poll(s(50)), null);
      r.fail = new Error("The operation was aborted due to timeout");
      assert.equal(await r.poll(s(80)), null);
      r.fail = "socket hang up";
      assert.equal(await r.poll(s(110)), null);
      assert.equal(r.calls, 4, "no backoff");
      assert.equal(warns() - w0, 1, "one line for the streak");
      assert.deepEqual(r.status(s(110)), { device_name: "Main water meter", last_sample_at: iso(s(5)), sample_age_s: 105, error: "socket hang up", retry_at: null });

      r.fail = new WaterFlowHttpError(401); // the streak turns into a refused token: that is said, and it backs off
      assert.equal(await r.poll(s(140)), null);
      assert.equal(warns() - w0, 2);
      assert.equal(await r.poll(s(170)), null);
      assert.equal(r.calls, 5);
      r.fail = undefined;
      r.answer = body(s(185), true);
      assert.deepEqual(await r.poll(s(200)), { flowing: true, atMs: s(185), connected: true });
    }
  } finally {
    console.warn = real.warn;
    console.log = real.log;
  }
  console.log("dhwflow-tempiq.test.ts: all assertions passed");
})().catch((e) => { console.error(e); process.exit(1); });
