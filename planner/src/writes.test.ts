/**
 * @purpose a2w#167 / #173 — the guarded HBX writer against the hub's copy of the Pi. #167: both I1 checks (setTarget,
 * setCurve) refuse 503 when the Pi is disconnected from the hub or the hub's frame is older than PI_STATE_FRESH_MS —
 * the hub keeps serving a dropped Pi's last pumps[] and the writer used to read it as live (the 2026-10-17 17:51Z
 * write → 17:55Z I1 VIOLATION). Connected + fresh is unchanged; restore() stays exempt. #173: status().curve_in_force
 * .shaped is the shared four-field predicate (curveAlreadyInForce), not the old dbt−mbt>4 spread. Lag hold
 * (laghold.ts): with a live hold in force both I1 checks ask that the lead pump covers; with none, every online pump.
 * Plain node:assert under tsx like the other planner suites: npx tsx planner/src/writes.test.ts
 */
import assert from "node:assert/strict";
import { HbxWriter, WriteError, PI_STATE_FRESH_MS, PI_CLOCK_SKEW_MAX_S, piStateUnverifiable, deviceWritesInFlight, withDeviceLock } from "./writes";
import type { HubState } from "./hub";

const nowS = () => Math.floor(Date.now() / 1000);

// ── 1. the pure verdict: the three refusal shapes and the one pass ───────────────────────────────────────────────
{
  // a fixed, whole-second `now` so the ages in the messages are exact (the harness sections below use the live clock)
  const now = Math.floor(Date.now() / 1000) * 1000;
  const nowS = () => now / 1000;
  assert.equal(piStateUnverifiable({ pi_connected: true, ts: nowS() - 20 }, now), null, "connected + 20 s old frame is live");
  assert.equal(piStateUnverifiable({ pi_connected: true, ts: nowS() - PI_STATE_FRESH_MS / 1000 + 5 }, now), null, "just inside the bound is live");
  const disc = piStateUnverifiable({ pi_connected: false, ts: nowS() - 134 }, now);
  assert.match(disc ?? "", /^Pi disconnected from the hub — cannot verify I1 \(last state 134 s ago\)$/, "disconnected names the age");
  const stale = piStateUnverifiable({ pi_connected: true, ts: nowS() - 11 * 60 }, now);
  assert.match(stale ?? "", /^Pi state at the hub is stale — cannot verify I1 \(last state 660 s ago, limit 600 s\)$/, "stale names the age and the bound");
  const none = piStateUnverifiable({ pi_connected: true, ts: null }, now);
  assert.match(none ?? "", /^no Pi state at the hub — cannot verify I1/, "a hub with no frame since it started is not evidence");
  assert.match(piStateUnverifiable({ pi_connected: false, ts: null }, now) ?? "", /^Pi disconnected/, "disconnected wins over no-frame");
  // units: the Pi sends time.time() seconds; a millisecond value is normalised, never read as far-future (fail-open)
  assert.equal(piStateUnverifiable({ pi_connected: true, ts: now - 20_000 }, now), null, "a ms frame 20 s old is live");
  assert.match(piStateUnverifiable({ pi_connected: true, ts: now - 11 * 60_000 }, now) ?? "", /stale/, "a ms frame 11 min old is stale");
  assert.equal(piStateUnverifiable({ pi_connected: true, ts: nowS() + 30 }, now), null, "a Pi clock slightly ahead is not stale (age clamps at 0)");
  // codex pass 1 on #179: a frame stamped in the FUTURE beyond honest skew is not evidence either (the Pi has no RTC —
  // a mis-set clock would otherwise make a frozen frame read fresh for a day: fail-open)
  assert.match(piStateUnverifiable({ pi_connected: true, ts: nowS() + 86_400 }, now) ?? "", /^Pi state is stamped in the future — cannot verify I1 \(86400 s ahead, clock skew beyond 300 s\)$/, "a frame stamped tomorrow (seconds) is refused");
  assert.match(piStateUnverifiable({ pi_connected: true, ts: now + 86_400_000 }, now) ?? "", /in the future/, "…and in milliseconds");
  assert.match(piStateUnverifiable({ pi_connected: true, ts: nowS() + PI_CLOCK_SKEW_MAX_S + 1 }, now) ?? "", /in the future/, "just past the skew allowance is refused");
  assert.equal(piStateUnverifiable({ pi_connected: true, ts: nowS() + PI_CLOCK_SKEW_MAX_S - 1 }, now), null, "inside the skew allowance is live");
  assert.match(piStateUnverifiable({ pi_connected: true, ts: Number.NaN }, now) ?? "", /no Pi state/, "NaN is no frame");
  console.log("writes.test.ts (#167 piStateUnverifiable): all assertions passed");
}

// ── harness: a writer over fake SLX / store / hub ───────────────────────────────────────────────────────────────
type Audit = { source: string; action: string; result: string; detail?: string | null };
function harness(state: () => HubState, cfg: Record<string, number> = { dot: 10, wwsd: 65, dbt: 130, mbt: 126 }) {
  const audits: Audit[] = []; const patches: Array<Record<string, number>> = []; const notes: string[] = [];
  let live: Record<string, number> = { ...cfg };
  const store = {
    getLatestSlx: async () => ({ ts: new Date(), tankF: 120, targetF: 128, outdoorF: 30 }),
    latestConfig: async () => ({ ...live }),
    baselineConfig: async () => ({ ...cfg }),
    insertHbxWrite: async (w: Audit) => { audits.push(w); },
    activeBoost: async () => null,
    insertConfigVersion: async () => {},
  } as any;
  const slx = { patchDevice: async (_b: string, _s: string, fields: Record<string, number>) => { patches.push(fields); live = { ...live, ...fields }; return { syncCode: "x", ...live, temps: { temp1: { actual: 120, target: 128 }, temp3: { actual: 30 } } }; } } as any;
  const hub = { getState: async () => state() } as any;
  const writer = new HbxWriter(slx, store, hub, "b", "s", async (t: string) => { notes.push(t); });
  return { writer, audits, patches, notes };
}
const pumps = (setpointC: number, online = true) => [
  { id: "pump1", name: "Pump 1", online, setpoint_c: setpointC },
  { id: "pump2", name: "Pump 2", online, setpoint_c: setpointC },
];
const CURVE = { dot: 10, wwsd: 65, dbt: 131, mbt: 126 }; // passes curveWriteGuard against the 130/126 baseline (dbt 131 ≤ 133 ceiling at 10 °F)

async function rejects(p: Promise<unknown>, status: number, re: RegExp): Promise<WriteError> {
  let err: unknown = null;
  try { await p; } catch (e) { err = e; }
  assert.ok(err instanceof WriteError, `expected a WriteError, got ${String(err)}`);
  assert.equal(err.status, status, `status ${err.status} ≠ ${status} (${err.message})`);
  assert.match(err.message, re);
  return err;
}

(async () => {
  // ── 2. connected + fresh: UNCHANGED — the write goes through (and an uncovered pump is still the 409) ─────────
  {
    const h = harness(() => ({ pi_connected: true, ts: nowS() - 15, pumps: pumps(60) }));
    const r = await h.writer.setTarget(128, "test");
    assert.equal(r.ok, true); assert.equal(h.patches.length, 1, "one PATCH");
    assert.equal(h.audits.at(-1)?.result, "accepted");
    const h2 = harness(() => ({ pi_connected: true, ts: nowS() - 15, pumps: pumps(52) })); // 125.6 °F < 128 + 5
    await rejects(h2.writer.setTarget(128, "test"), 409, /I1 conflict/);
    assert.equal(h2.patches.length, 0);
  }
  // ── 3. disconnected → 503, no PATCH, audited; the ledger key is the age-free `stable` form ─────────────────────
  {
    const h = harness(() => ({ pi_connected: false, ts: nowS() - 2 * 3600, pumps: pumps(60) })); // the Oct 17 shape: stale 140 °F setpoints that COVER the target
    const e = await rejects(h.writer.setTarget(128, "autopilot"), 503, /^Pi disconnected from the hub — cannot verify I1 \(last state 720[01] s ago\)$/);
    assert.equal(e.stable, "Pi disconnected from the hub — cannot verify I1", "stable form drops the moving age");
    assert.equal(h.patches.length, 0, "NO PATCH against a Pi that is not there");
    assert.deepEqual(h.audits.map((a) => [a.action, a.result]), [["set_target", "rejected"]], "the refusal is audited");
    assert.match(h.audits[0].detail ?? "", /Pi disconnected/);
    const c = harness(() => ({ pi_connected: false, ts: nowS() - 2 * 3600, pumps: pumps(60) }));
    await rejects(c.writer.setCurve(CURVE, "autopilot"), 503, /^Pi disconnected from the hub — cannot verify I1/);
    assert.equal(c.patches.length, 0); assert.equal(c.audits[0].action, "set_curve"); assert.equal(c.audits[0].result, "rejected");
  }
  // ── 4. connected but STALE (the hub's frame is older than PI_STATE_FRESH_MS) → 503 on both paths ──────────────
  {
    const h = harness(() => ({ pi_connected: true, ts: nowS() - 15 * 60, pumps: pumps(60) }));
    const e = await rejects(h.writer.setTarget(128, "autopilot"), 503, /^Pi state at the hub is stale — cannot verify I1 \(last state 90[01] s ago, limit 600 s\)$/);
    assert.equal(e.stable, "Pi state at the hub is stale — cannot verify I1");
    assert.equal(h.patches.length, 0);
    const c = harness(() => ({ pi_connected: true, ts: nowS() - 15 * 60, pumps: pumps(60) }));
    await rejects(c.writer.setCurve(CURVE, "autopilot"), 503, /stale/);
    assert.equal(c.patches.length, 0);
    // a hub that has had no frame since it started (pumps [] would pass the online filter vacuously) is refused too
    const n = harness(() => ({ pi_connected: true, ts: null, pumps: [] }));
    await rejects(n.writer.setTarget(128, "autopilot"), 503, /no Pi state at the hub/);
    assert.equal(n.patches.length, 0);
    // a frame stamped in the FUTURE (seconds and ms) is refused on BOTH paths with zero PATCHes (codex pass 1 on #179)
    for (const ts of [nowS() + 86_400, Date.now() + 86_400_000]) {
      const f = harness(() => ({ pi_connected: true, ts, pumps: pumps(60) }));
      await rejects(f.writer.setTarget(128, "autopilot"), 503, /in the future/);
      const e = await rejects(f.writer.setCurve(CURVE, "autopilot"), 503, /in the future/);
      assert.equal(e.stable, "Pi state is stamped in the future — cannot verify I1", "the ledger key carries no moving number (codex pass 2)");
      assert.equal(f.patches.length, 0, `no PATCH against a future-stamped frame (ts ${ts})`);
    }
    // dedup across advancing time: each frame's ts is FROZEN (the hub keeps serving it) while the planner's clock
    // advances through later polls — the age / ahead number changes, the stable key must not (codex pass 3 on #179)
    const t0 = nowS();
    const frames: Array<[string, { pi_connected: boolean; ts: number }, string]> = [
      ["disconnected", { pi_connected: false, ts: t0 - 100 }, "Pi disconnected from the hub — cannot verify I1"],
      ["stale", { pi_connected: true, ts: t0 - 900 }, "Pi state at the hub is stale — cannot verify I1"],
      ["future", { pi_connected: true, ts: t0 + 86_400 }, "Pi state is stamped in the future — cannot verify I1"],
    ];
    for (const [name, frame, expectKey] of frames) {
      const msgs = [0, 1, 60, 3600].map((dt) => piStateUnverifiable(frame, (t0 + dt) * 1000 + 999) ?? "");
      assert.equal(new Set(msgs).size, 4, `${name}: the diagnostic message moves with the clock (${JSON.stringify(msgs)})`);
      const keys = new Set(msgs.map((m) => m.replace(/ \(.*\)$/, "")));
      assert.deepEqual([...keys], [expectKey], `${name}: one ledger key across time`);
    }
  }
  // ── 5. restore() stays exempt: reverting to the as-found curve is never blocked by the Pi's absence ───────────
  {
    const h = harness(() => ({ pi_connected: false, ts: null, pumps: [] }));
    const r = await h.writer.restore("boost-expiry");
    assert.equal(r.ok, true); assert.equal(h.patches.length, 1); assert.deepEqual(h.patches[0], { dbt: 130, mbt: 126, dot: 10 });
  }
  // ── 6. an unreachable hub keeps today's shape (503, "hub unreachable") — the new refusal classifies beside it ──
  {
    const h = harness(() => { throw new Error("hub GET /api/state: HTTP 503"); });
    const e = await rejects(h.writer.setTarget(128, "autopilot"), 503, /^hub unreachable — cannot verify I1: hub GET \/api\/state: HTTP 503$/);
    assert.equal(e.stable, e.message, "no moving parts → stable is the message");
  }
  console.log("writes.test.ts (#167 I1 refusals): all assertions passed");

  // ── 7. #173: status().curve_in_force.shaped is the shared predicate, spread_f beside it ───────────────────────
  {
    // the live 2026-10-18 case: the floor-clamped plan curve 121/119 (spread 2) IS in force — /health said true,
    // the writer's old dbt−mbt>4 said false
    const h = harness(() => ({ pi_connected: true, ts: nowS(), pumps: pumps(60) }), { dot: 21, wwsd: 125, dbt: 121, mbt: 119 });
    let st = await h.writer.status();
    let cif = st.curve_in_force as { shaped: boolean; spread_f: number };
    assert.equal(cif.shaped, false, "no plan curve known yet → not 'the plan's curve in force' (as on /health)");
    assert.equal(cif.spread_f, 2, "spread_f stays visible beside it");
    h.writer.setPlanCurve({ dot: 21, wwsd: 125, dbt: 121, mbt: 119 });
    st = await h.writer.status(); cif = st.curve_in_force as { shaped: boolean; spread_f: number };
    assert.equal(cif.shaped, true, "the plan's 121/119 curve is the one in force — same answer as /health");
    h.writer.setPlanCurve({ dot: 21, wwsd: 110, dbt: 121, mbt: 119 });
    cif = (await h.writer.status()).curve_in_force as { shaped: boolean };
    assert.equal(cif.shaped, false, "wwsd drift is not 'in force' (the four-field predicate, #145)");
    h.writer.setPlanCurve(null);
    cif = (await h.writer.status()).curve_in_force as { shaped: boolean };
    assert.equal(cif.shaped, false, "a plan without a shaped curve → false");
    console.log("writes.test.ts (#173 shaped predicate): all assertions passed");
  }

  // ── 8. #177: the write stays COUNTED in flight through its self-recorded version + accepted audit row (shutdown
  // must not hand the lease over before they land — codex pass 2), is released before the notification, and the
  // PATCH → record runs under the device lock the drift detector shares ─────────────────────────────────────────
  {
    const seen: Array<[string, number]> = [];
    const old = { dot: 10, wwsd: 65, dbt: 130, mbt: 126 };
    let live = { ...old };
    const store = {
      getLatestSlx: async () => ({ ts: new Date(), tankF: 120, targetF: 128, outdoorF: 30 }),
      latestConfig: async () => ({ ...old }),            // the version before this write → a diff to self-record
      baselineConfig: async () => ({ ...old }),
      activeBoost: async () => null,
      insertHbxWrite: async (w: Audit) => { seen.push([`audit:${w.result}`, deviceWritesInFlight()]); },
      insertConfigVersion: async (_c: unknown, _ch: unknown, extra: { raw: unknown }) => {
        seen.push(["version", deviceWritesInFlight()]);
        assert.ok(extra?.raw && typeof extra.raw === "object", "the self-recorded row carries the raw PATCH response");
      },
    } as any;
    const slx = { patchDevice: async (_b: string, _s: string, f: Record<string, number>) => { seen.push(["patch", deviceWritesInFlight()]); live = { ...live, ...f }; return { ...live, changeSource: "server" }; } } as any;
    const hub = { getState: async () => ({ pi_connected: true, ts: nowS() - 15, pumps: pumps(60) }) } as any;
    const w = new HbxWriter(slx, store, hub, "b", "s", async () => { seen.push(["notify", deviceWritesInFlight()]); });
    // hold the device lock (as the detector does mid-confirmation): the write must wait for it
    let releaseLock!: () => void;
    const held = withDeviceLock(() => new Promise<void>((r) => { releaseLock = r; }));
    const p = w.setTarget(128, "test");
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(!seen.some(([k]) => k === "patch"), "no PATCH while another holder has the device lock");
    releaseLock(); await held;
    await p;
    assert.deepEqual(seen, [["patch", 1], ["version", 1], ["audit:accepted", 1], ["notify", 0]],
      "counted through the version + audit rows, released before the notification");
    assert.equal(deviceWritesInFlight(), 0);
    console.log("writes.test.ts (#177 device lock + in-flight accounting): all assertions passed");
  }

  // ── 9. LAG HOLD (laghold.ts, live): with a hold in force both I1 cross-checks ask that the LEAD pump covers; with
  // none — always, in shadow — every online pump must, exactly as before ─────────────────────────────────────────────
  {
    const mixed = (c1: number, c2: number, online2 = true) => [
      { id: "pump1", name: "Pump 1", online: true, setpoint_c: c1 },
      { id: "pump2", name: "Pump 2", online: online2, setpoint_c: c2 },
    ];
    const live = (ps: ReturnType<typeof mixed>, held?: () => ReadonlySet<string>) => {
      const h = harness(() => ({ pi_connected: true, ts: nowS() - 15, pumps: ps }));
      if (held) h.writer.setLagHolds(held);
      return h;
    };
    const HELD = () => new Set(["pump1"]);
    // setTarget(128) needs 133 °F: 57 °C (134.6 °F) covers; 56 °C (132.8 °F) and 55 °C (131 °F) do not
    const none = live(mixed(55, 57));
    await rejects(none.writer.setTarget(128, "autopilot"), 409, /^I1 conflict: pump1 at 131\.0°F < 133°F — raise pump setpoint\(s\) first/);
    assert.equal(none.patches.length, 0, "no hold: the low pump blocks the write, as before");
    await rejects(live(mixed(55, 57), () => new Set()).writer.setTarget(128, "autopilot"), 409, /^I1 conflict: pump1 /);
    // a hold on pump1 and the lead (pump2) covers: the held pump does not block the write
    const held = live(mixed(55, 57), HELD);
    const r = await held.writer.setTarget(128, "autopilot");
    assert.equal(r.ok, true); assert.equal(held.patches.length, 1); assert.equal(held.audits.at(-1)?.result, "accepted");
    // the lead does not cover: refused, and BOTH pumps are named — nobody is excused
    const low = live(mixed(55, 56), HELD);
    await rejects(low.writer.setTarget(128, "autopilot"), 409, /^I1 conflict: pump1 at 131\.0°F < 133°F; pump2 at 132\.8°F < 133°F — /);
    assert.equal(low.patches.length, 0);
    // the lead is offline: the held pump is the whole plant, and it does not cover
    await rejects(live(mixed(55, 57, false), HELD).writer.setTarget(128, "autopilot"), 409, /^I1 conflict: pump1 at 131\.0°F < 133°F — /);
    // the hold excuses the held pump only: the other pump low is still the 409
    await rejects(live(mixed(57, 55), HELD).writer.setTarget(128, "autopilot"), 409, /^I1 conflict: pump2 at 131\.0°F < 133°F — /);
    // the set is read at every write: once Phase B releases the hold, every pump must cover again
    let holds = new Set(["pump1"]);
    const rel = live(mixed(55, 57), () => holds);
    holds = new Set();
    await rejects(rel.writer.setTarget(128, "autopilot"), 409, /^I1 conflict: pump1 /);
    // a hold never stands in for a live Pi: the #167 refusal comes first
    const gone = harness(() => ({ pi_connected: false, ts: nowS() - 600, pumps: mixed(55, 57) }));
    gone.writer.setLagHolds(HELD);
    await rejects(gone.writer.setTarget(128, "autopilot"), 503, /^Pi disconnected from the hub — cannot verify I1/);

    // setCurve: the same rule against the curve's output at the live outdoor (129.2 °F at 30 °F → 134.2 °F needed)
    const cNone = live(mixed(55, 57));
    await rejects(cNone.writer.setCurve(CURVE, "autopilot"), 409, /^I1 conflict at the curve's output 129\.2°F \(30°F outdoor\): pump1 at 131\.0°F < 134\.2°F — raise pump setpoint\(s\) first$/);
    assert.equal(cNone.patches.length, 0);
    const cHeld = live(mixed(55, 57), HELD);
    const rc = await cHeld.writer.setCurve(CURVE, "autopilot");
    assert.equal(rc.ok, true); assert.equal(cHeld.patches.length, 1);
    await rejects(live(mixed(55, 56), HELD).writer.setCurve(CURVE, "autopilot"), 409, /: pump1 at 131\.0°F < 134\.2°F; pump2 at 132\.8°F < 134\.2°F — /);
    console.log("writes.test.ts (lag hold: the lead pump covers I1): all assertions passed");
  }
})().catch((e) => { console.error(e); process.exit(1); });
