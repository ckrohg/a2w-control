/**
 * @purpose DhwFlow driven by the TempIQ source (dhwflow.ts + dhwflow-tempiq.ts): readings are applied at their own
 * sampledAt, a repeated reading is applied once, a 2-min draw seen in ~60-s samples is active, freshness is judged at
 * 3 × 60 s = 180 s, the 30-min carry-over still follows a draw, and /health.dhw_flow says source "tempiq". No network.
 * Run with: npx tsx planner/src/dhwflow-source.test.ts
 */
import assert from "node:assert/strict";
import { DhwFlow, parseDhwFlowConfig } from "./dhwflow";
import { TempiqFlowReader, parseWaterFlow, type WaterFlowReading } from "./dhwflow-tempiq";

const T0 = Date.parse("2026-12-03T06:30:00-05:00");
const s = (n: number) => T0 + n * 1000;
const iso = (ms: number) => new Date(ms).toISOString();

class FakeReader extends TempiqFlowReader {
  answer: unknown = null;
  constructor() { super("https://tempiq.test", "t"); }
  protected override async fetchReading(): Promise<WaterFlowReading> { return parseWaterFlow(this.answer); }
}
class Flow extends DhwFlow {
  nowMs = T0;
  protected override now(): number { return this.nowMs; }
}

(async () => {
  const L = console.log; console.log = () => {};
  try {
    const r = new FakeReader();
    const f = new Flow(parseDhwFlowConfig({}), r); // no Streamlabs login: the TempIQ source alone enables it
    assert.equal(f.enabled, true);
    // the meter reports at :05 each minute; flowing from 0:05 to 2:05, stopped at 3:05; the planner polls every 30 s
    for (let t = 20; t <= 170; t += 30) {
      const k = Math.floor((t - 5) / 60);
      r.answer = { flowing: k < 3, sampledAt: iso(s(5 + 60 * k)), connected: true, deviceName: "6BB Hot Water" };
      f.nowMs = s(t);
      await f.tick();
    }
    assert.equal(f.state.lastSampleMs, s(125), "applied at sampledAt, not the poll time");
    assert.equal(f.state.flowSinceMs, s(5));
    const d = f.draw(s(170));
    assert.deepEqual([d.active, d.flowing_min], [true, 2], "2 min seen across 60-s samples");
    assert.equal(f.draw(s(125 + 180)).active, true, "fresh up to 180 s");
    assert.equal(f.draw(s(125 + 181)).active, false, "stale after 180 s");
    // the draw ends: the carry-over keeps the lag hold released while the tank recovers
    r.answer = { flowing: false, sampledAt: iso(s(185)), connected: true };
    f.nowMs = s(200); await f.tick();
    assert.equal(f.draw(s(200)).active, false);
    assert.equal(f.release(s(200)).active, true);
    const st = f.status(s(200));
    assert.equal(st.source, "tempiq");
    assert.equal(st.device_name, "6BB Hot Water");
    assert.equal(st.sample_age_s, 15);
    assert.equal(st.enabled, true);
    // TempIQ never sends `connected` (null): a fresh reading still counts, so a draw can be active
    {
      const r2 = new FakeReader();
      const g = new Flow(parseDhwFlowConfig({}), r2);
      for (let k = 0; k <= 3; k++) {
        r2.answer = { flowing: k > 0, sampledAt: iso(s(60 * k)), connected: null };
        g.nowMs = s(60 * k + 10); await g.tick();
      }
      assert.equal(g.draw(s(190)).active, true, "connected null from TempIQ is not 'unknown'");
      r2.answer = { flowing: true, sampledAt: iso(s(240)), connected: false };
      g.nowMs = s(250); await g.tick();
      assert.equal(g.draw(s(250)).active, false, "an explicit false still blocks");
    }
    // dormant without a source
    assert.equal(new Flow(parseDhwFlowConfig({})).enabled, false);
  } finally { console.log = L; }
  console.log("dhwflow-source.test.ts: all assertions passed");
})().catch((e) => { console.error(e); process.exit(1); });
