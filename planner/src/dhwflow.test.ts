/**
 * @purpose Assertions for the hot-water flow poller (dhwflow.ts) — no Cognito, no network. Pure: dhwDrawActive over
 * states built by applySample (no sample; not flowing; the DHW_FLOW_MIN_MINUTES bar, measured to the newest sample and
 * never to "now"; fresh up to exactly 3 poll intervals and stale after; a disconnected or connection-unknown monitor;
 * a run that stops and restarts, or resumes after an unsampled gap, starts again from zero; on/off blips never count),
 * parseDevice (a response without a boolean `flowing` is an error, never a guess) and parseDhwFlowConfig (dormant
 * without the email or the password; ranges 15–300 s and 0–10 min). The DhwFlow class with its login, HTTP GET and
 * clock overridden: dormant makes no login and no request and says so once; every flow on/off is logged with both
 * timestamps; the id token is reused until 5 min before expiry; a 401 drops it and logs in again ONCE; a failed login
 * backs off 1 → 15 min and a good read resets that; a 500 or an unreadable body leaves the last sample to go stale.
 * Run with: npx tsx planner/src/dhwflow.test.ts
 */
import assert from "node:assert/strict";
import { DF, DhwFlow, NO_SAMPLE, applySample, dhwDrawActive, dhwRelease, parseDevice, parseDhwFlowConfig, type DhwFlowState } from "./dhwflow";

const T0 = Date.parse("2026-12-03T07:00:00-05:00"); // 12:00:00Z
const at = (sec: number) => T0 + sec * 1000;
const CFG = { pollSeconds: 30, minMinutes: 2 };
type S = [sec: number, flowing: boolean, connected?: boolean | null];
/** fold samples into a state at the 30-s poll; connected unless said otherwise */
function fold(samples: S[], from: DhwFlowState = NO_SAMPLE): DhwFlowState {
  let st = from;
  for (const [sec, flowing, connected = true] of samples) st = applySample(st, { flowing, connected }, at(sec), CFG.pollSeconds);
  return st;
}
/** not flowing at 0 s, then flowing on every 30-s sample from 30 s to `sec` */
function flowingTo(sec: number): DhwFlowState {
  const xs: S[] = [[0, false]];
  for (let s = 30; s <= sec; s += 30) xs.push([s, true]);
  return fold(xs);
}

// ── 1. no sample, not flowing ───────────────────────────────────────────────────────────────────────────────────────────
{
  assert.deepEqual(dhwDrawActive(NO_SAMPLE, T0, CFG), { active: false, reason: "no hot-water flow sample yet (unknown ⇒ not active)", flowing_min: null });
  const idle = fold([[0, false]]);
  assert.deepEqual(idle, { lastSampleMs: at(0), flowing: false, connected: true, flowSinceMs: null });
  assert.deepEqual(dhwDrawActive(idle, at(10), CFG), { active: false, reason: "no hot water is flowing", flowing_min: null });
}

// ── 2. the minimum: flowing for DHW_FLOW_MIN_MINUTES, seen sample to sample ─────────────────────────────────────────────
{
  const first = flowingTo(30);
  assert.equal(first.flowSinceMs, at(30), "a run starts on the first flowing sample after a non-flowing one");
  assert.deepEqual(dhwDrawActive(first, at(30), CFG), { active: false, reason: "hot water has been flowing for 0 min, under the 2 min that makes it a draw", flowing_min: 0 });
  assert.deepEqual(dhwDrawActive(flowingTo(120), at(120), CFG), { active: false, reason: "hot water has been flowing for 1.5 min, under the 2 min that makes it a draw", flowing_min: 1.5 });
  const two = flowingTo(150);
  assert.equal(two.flowSinceMs, at(30), "the run keeps its start");
  assert.deepEqual(dhwDrawActive(two, at(150), CFG), { active: true, reason: "hot water has been flowing for 2 min", flowing_min: 2 });
  assert.equal(dhwDrawActive(flowingTo(210), at(210), CFG).reason, "hot water has been flowing for 3 min");
  // measured to the newest SAMPLE, never to now: time nobody sampled is not flow
  assert.equal(dhwDrawActive(flowingTo(120), at(120 + 89), CFG).active, false, "1.5 min seen, 89 s ago: still 1.5 min");
  assert.equal(dhwDrawActive(two, at(150 + 20), CFG).flowing_min, 2);
  // the knob: 0 = the first flowing sample is a draw; 5 = five minutes of it
  assert.equal(dhwDrawActive(first, at(30), { pollSeconds: 30, minMinutes: 0 }).active, true);
  assert.equal(dhwDrawActive(two, at(150), { pollSeconds: 30, minMinutes: 5 }).active, false);
  assert.equal(dhwDrawActive(flowingTo(300), at(300), { pollSeconds: 30, minMinutes: 5 }).active, false);
  assert.equal(dhwDrawActive(flowingTo(330), at(330), { pollSeconds: 30, minMinutes: 5 }).active, true);
}

// ── 3. fresh up to 3 poll intervals, stale after ────────────────────────────────────────────────────────────────────────
{
  const st = flowingTo(150);
  assert.equal(dhwDrawActive(st, at(150 + 90), CFG).active, true, "exactly 3 poll intervals old is still fresh");
  assert.deepEqual(dhwDrawActive(st, at(150 + 91), CFG),
    { active: false, reason: "the newest hot-water flow sample is 91 s old, over 90 s: stale (unknown ⇒ not active)", flowing_min: null });
  // the bound follows the poll interval
  assert.equal(dhwDrawActive(st, at(150 + 180), { pollSeconds: 60, minMinutes: 2 }).active, true);
  assert.equal(dhwDrawActive(st, at(150 + 181), { pollSeconds: 60, minMinutes: 2 }).active, false);
  assert.equal(DF.STALE_POLLS, 3);
}

// ── 4. a monitor that is not connected reports nothing live ─────────────────────────────────────────────────────────────
{
  const off = fold([[180, true, false]], flowingTo(150));
  assert.equal(off.flowSinceMs, null, "its `flowing` flag is not a reading: the run ends");
  assert.deepEqual(dhwDrawActive(off, at(180), CFG), { active: false, reason: "the hot-water monitor is not connected (unknown ⇒ not active)", flowing_min: null });
  const unknown = fold([[180, true, null]], flowingTo(150));
  assert.deepEqual(dhwDrawActive(unknown, at(180), CFG),
    { active: false, reason: "the hot-water monitor's connection state is not known (unknown ⇒ not active)", flowing_min: null });
  // connected again and still flowing: a NEW run, two more minutes before it counts
  const back = fold([[210, true]], off);
  assert.equal(back.flowSinceMs, at(210));
  assert.equal(dhwDrawActive(back, at(210), CFG).active, false);
  assert.equal(dhwDrawActive(fold([[240, true], [270, true], [300, true]], back), at(300), CFG).active, false);
  assert.equal(dhwDrawActive(fold([[240, true], [270, true], [300, true], [330, true]], back), at(330), CFG).active, true);
}

// ── 5. the run start resets: stop and restart, an unsampled gap, appliance blips ────────────────────────────────────────
{
  const shower = flowingTo(150);
  assert.equal(dhwDrawActive(shower, at(150), CFG).active, true);
  const stopped = fold([[180, false]], shower);
  assert.equal(stopped.flowSinceMs, null);
  assert.deepEqual(dhwDrawActive(stopped, at(180), CFG), { active: false, reason: "no hot water is flowing", flowing_min: null });
  const again = fold([[210, true]], stopped);
  assert.equal(again.flowSinceMs, at(210), "a new run: the earlier one is not credited");
  assert.deepEqual(dhwDrawActive(again, at(210), CFG), { active: false, reason: "hot water has been flowing for 0 min, under the 2 min that makes it a draw", flowing_min: 0 });
  assert.equal(dhwDrawActive(fold([[240, true], [270, true], [300, true]], again), at(300), CFG).active, false);
  assert.equal(dhwDrawActive(fold([[240, true], [270, true], [300, true], [330, true]], again), at(330), CFG).active, true);

  // a dishwasher filling 30 s on, 30 s off for ten minutes is never a draw
  let blips = NO_SAMPLE;
  for (let s = 0; s <= 600; s += 30) {
    blips = applySample(blips, { flowing: (s / 30) % 2 === 1, connected: true }, at(s), 30);
    assert.equal(dhwDrawActive(blips, at(s), CFG).active, false, `blip at ${s} s`);
  }
  // a minute of flow, then no sample for a while: a sample exactly 3 poll intervals later continues the run, a later one
  // starts a new run — the span nobody sampled is not counted as flow
  const early = fold([[0, false], [30, true], [60, true]]);
  assert.equal(fold([[150, true]], early).flowSinceMs, at(30));
  assert.equal(fold([[151, true]], early).flowSinceMs, at(151));
  assert.equal(dhwDrawActive(fold([[150, true]], early), at(150), CFG).active, true);
  assert.equal(dhwDrawActive(fold([[151, true]], early), at(151), CFG).active, false);
}

// ── 5b. after a draw ends, the lag hold's signal carries on for CARRY_MS so the tank keeps recovering ───────────────────
{
  const shower = flowingTo(150);                               // a 2-min draw, last seen flowing at 150 s
  const stopped = fold([[180, false]], shower);
  assert.equal(stopped.drawEndMs, at(150), "a qualifying run that ends is remembered");
  assert.equal(dhwDrawActive(stopped, at(180), CFG).active, false, "the live draw is over");
  const r = dhwRelease(stopped, at(180), CFG);
  assert.equal(r.active, true);
  assert.match(r.reason, /^a hot-water draw ended 0.5 min ago/);
  assert.equal(dhwRelease(stopped, at(150) + DF.CARRY_MS, CFG).active, true, "exactly CARRY_MS after: still carried");
  assert.equal(dhwRelease(stopped, at(150) + DF.CARRY_MS + 1000, CFG).active, false, "then it lapses");
  // carried even when the poller goes stale or the monitor drops off (release-only: leaning toward heat is safe)
  assert.equal(dhwRelease(stopped, at(180 + 600), CFG).active, true);
  assert.equal(dhwRelease(fold([[210, true, false]], stopped), at(210), CFG).active, true);
  // a short run (a sink) never sets it
  const sink = fold([[0, false], [30, true], [60, true], [90, false]]);
  assert.equal(sink.drawEndMs ?? null, null);
  assert.equal(dhwRelease(sink, at(90), CFG).active, false);
  // while flowing, the release IS the live draw
  assert.deepEqual(dhwRelease(shower, at(150), CFG), dhwDrawActive(shower, at(150), CFG));
  assert.equal(DF.CARRY_MS, 30 * 60_000);
}

// ── 6. parseDevice: `flowing` must be a boolean; `connected` is a boolean or unknown ─────────────────────────────────────
{
  assert.deepEqual(parseDevice({ deviceId: "19f7f676", type: "monitor", name: "6BB Hot Water", flowing: true, connected: true, minFlowThreshold: 0.5 }), { flowing: true, connected: true });
  assert.deepEqual(parseDevice({ flowing: false, connected: false }), { flowing: false, connected: false });
  assert.deepEqual(parseDevice({ flowing: false }), { flowing: false, connected: null });
  assert.deepEqual(parseDevice({ flowing: true, connected: "yes" }), { flowing: true, connected: null });
  for (const bad of [null, undefined, "flowing", 1, [], {}, { flowing: "true" }, { flowing: 1 }, { flowing: null }]) {
    assert.throws(() => parseDevice(bad), /no boolean `flowing`/, JSON.stringify(bad) ?? "undefined");
  }
}

// ── 7. config: dormant without the login, defaults and ranges ───────────────────────────────────────────────────────────
{
  assert.deepEqual(parseDhwFlowConfig({}),
    { enabled: false, email: "", password: "", deviceId: "19f7f676-d96a-4a08-a8a0-6acabb2bd83c", pollSeconds: 30, minMinutes: 2, errors: [] });
  assert.deepEqual(
    parseDhwFlowConfig({ STREAMLABS_EMAIL: " owner@example.com ", STREAMLABS_PASSWORD: "pw", STREAMLABS_DHW_DEVICE_ID: " dev-2 ", DHW_FLOW_POLL_SECONDS: "15", DHW_FLOW_MIN_MINUTES: "0" }),
    { enabled: true, email: "owner@example.com", password: "pw", deviceId: "dev-2", pollSeconds: 15, minMinutes: 0, errors: [] });
  const top = parseDhwFlowConfig({ DHW_FLOW_POLL_SECONDS: "300", DHW_FLOW_MIN_MINUTES: "10" });
  assert.deepEqual([top.pollSeconds, top.minMinutes, top.errors.length], [300, 10, 0]);
  const blank = parseDhwFlowConfig({ DHW_FLOW_POLL_SECONDS: "", DHW_FLOW_MIN_MINUTES: " ", STREAMLABS_DHW_DEVICE_ID: "" });
  assert.deepEqual([blank.pollSeconds, blank.minMinutes, blank.deviceId, blank.errors.length], [30, 2, DF.DEVICE_ID, 0]);
  const bad = parseDhwFlowConfig({ STREAMLABS_EMAIL: "owner@example.com", STREAMLABS_PASSWORD: "pw", DHW_FLOW_POLL_SECONDS: "14", DHW_FLOW_MIN_MINUTES: "11" });
  assert.deepEqual([bad.enabled, bad.pollSeconds, bad.minMinutes], [true, 30, 2], "a bad number falls back to its default; the watch still runs");
  assert.deepEqual(bad.errors, ['DHW_FLOW_POLL_SECONDS="14" ignored (must be 15–300) — 30', 'DHW_FLOW_MIN_MINUTES="11" ignored (must be 0–10) — 2']);
  assert.equal(parseDhwFlowConfig({ DHW_FLOW_POLL_SECONDS: "301" }).errors.length, 1);
  assert.equal(parseDhwFlowConfig({ DHW_FLOW_POLL_SECONDS: "abc", DHW_FLOW_MIN_MINUTES: "-1" }).errors.length, 2);
  // the email alone is not a login: dormant, and it says why without the password in it
  const half = parseDhwFlowConfig({ STREAMLABS_EMAIL: "owner@example.com" });
  assert.equal(half.enabled, false);
  assert.deepEqual(half.errors, ["STREAMLABS_EMAIL is set but STREAMLABS_PASSWORD is not — the hot-water flow watch stays dormant"]);
  assert.equal(parseDhwFlowConfig({ STREAMLABS_PASSWORD: "pw" }).enabled, false);
  assert.equal(parseDhwFlowConfig({ STREAMLABS_EMAIL: "  ", STREAMLABS_PASSWORD: "pw" }).enabled, false);
}

// ── the poller, with its login, HTTP GET and clock scripted ─────────────────────────────────────────────────────────────
type Answer = { status: number; body: unknown };
class FakeFlow extends DhwFlow {
  nowMs = T0;
  logins = 0;
  /** the token each GET carried */
  readonly gets: string[] = [];
  /** when set, every login fails with it */
  loginFail: string | null = null;
  /** one answer per GET; the last one repeats */
  answers: Answer[] = [{ status: 200, body: { flowing: false, connected: true } }];
  protected override now(): number { return this.nowMs; }
  protected override async login(): Promise<{ token: string; expMs: number }> {
    this.logins++;
    if (this.loginFail) throw new Error(this.loginFail);
    return { token: `tok${this.logins}`, expMs: this.nowMs + 60 * 60_000 };
  }
  protected override async httpGet(token: string): Promise<Answer> {
    this.gets.push(token);
    return this.answers.length > 1 ? this.answers.shift()! : this.answers[0];
  }
  /** advance the clock `seconds`, script the coming answers if given, poll once */
  async poll(seconds: number, ...answers: Answer[]): Promise<void> {
    this.nowMs += seconds * 1000;
    if (answers.length) this.answers = answers;
    await this.tick();
  }
  /** move the clock to `sec` seconds after T0 and poll once */
  async pollAt(sec: number): Promise<void> {
    this.nowMs = at(sec);
    await this.tick();
  }
}
const ok = (flowing: boolean, connected: boolean | null = true): Answer => ({ status: 200, body: { flowing, connected } });
const ON = parseDhwFlowConfig({ STREAMLABS_EMAIL: "owner@example.com", STREAMLABS_PASSWORD: "pw" });
/** run `fn` with console.log / console.warn captured */
async function captured(fn: () => Promise<void>): Promise<{ logs: string[]; warns: string[] }> {
  const logs: string[] = [], warns: string[] = [];
  const L = console.log, W = console.warn;
  console.log = (...a: unknown[]) => { logs.push(a.join(" ")); };
  console.warn = (...a: unknown[]) => { warns.push(a.join(" ")); };
  try { await fn(); } finally { console.log = L; console.warn = W; }
  return { logs, warns };
}

(async () => {
  // ── 8. dormant without STREAMLABS_EMAIL: no login, no request, one log line ────────────────────────────────────────────
  {
    const f = new FakeFlow(parseDhwFlowConfig({}));
    const out = await captured(async () => { f.start(); f.start(); await f.tick(); await f.tick(); });
    assert.equal(f.enabled, false);
    assert.deepEqual([f.logins, f.gets.length], [0, 0]);
    assert.equal(out.logs.length, 1, "says so once");
    assert.match(out.logs[0], /^\[dhw-flow\] dormant — set STREAMLABS_EMAIL and STREAMLABS_PASSWORD/);
    const s = f.status();
    assert.deepEqual([s.enabled, s.active, s.flowing, s.connected, s.flowing_since, s.last_sample_at], [false, false, null, null, null, null]);
    assert.match(String(s.reason), /^dormant: /);
  }

  // ── 9. samples, the verdict, /health.dhw_flow, and a log line for every transition ─────────────────────────────────────
  {
    const f = new FakeFlow(ON);
    const out = await captured(async () => {
      await f.poll(0);                                         // 12:00:00Z not flowing
      await f.poll(30, ok(true));                              // 12:00:30Z flow starts
      await f.poll(30); await f.poll(30); await f.poll(30);    // … 12:02:00Z: 1.5 min seen
      assert.equal(f.draw().active, false);
      assert.equal(f.status().flowing_min, 1.5);
      await f.poll(30);                                        // 12:02:30Z: 2 min seen
      assert.deepEqual(f.draw(), { active: true, reason: "hot water has been flowing for 2 min", flowing_min: 2 });
      assert.deepEqual(f.status(), {
        enabled: true, flowing: true, connected: true,
        flowing_since: "2026-12-03T12:00:30.000Z", last_sample_at: "2026-12-03T12:02:30.000Z",
        active: true, reason: "hot water has been flowing for 2 min", flowing_min: 2,
        poll_seconds: 30, min_minutes: 2, fail_streak: 0, last_error: null, config_errors: [],
        last_draw_ended_at: null, carry_min: 30, release_active: true,
      });
      await f.poll(30, ok(false));                             // 12:03:00Z the shower ends
      assert.equal(f.draw().active, false);
      assert.equal(f.status().flowing_since, null);
      await f.poll(30, ok(false, false));                      // 12:03:30Z the monitor drops off the cloud
      assert.equal(f.status().connected, false);
      assert.match(f.draw().reason, /^the hot-water monitor is not connected/);
    });
    assert.deepEqual(out.logs, [
      "[dhw-flow] OK — first sample at 2026-12-03T12:00:00.000Z: flowing off, monitor connected",
      "[dhw-flow] flowing ON at 2026-12-03T12:00:30.000Z (the sample before it, 2026-12-03T12:00:00.000Z, was not flowing)",
      "[dhw-flow] flowing OFF at 2026-12-03T12:03:00.000Z (last seen flowing at 2026-12-03T12:02:30.000Z) — the run was seen from 2026-12-03T12:00:30.000Z, 2 min",
      "[dhw-flow] monitor NOT connected at 2026-12-03T12:03:30.000Z (the sample before it, 2026-12-03T12:03:00.000Z: connected)",
    ]);
    assert.deepEqual(out.warns, []);
    assert.equal(f.logins, 1);
    assert.equal(f.gets.length, 8);
  }

  // ── 10. the id token is reused until 5 min before it expires ──────────────────────────────────────────────────────────
  {
    const f = new FakeFlow(ON);
    await captured(async () => {
      await f.poll(0);
      for (let k = 0; k < 10; k++) await f.poll(30);
      assert.equal(f.logins, 1, "one login serves every poll while the token is good");
      assert.ok(f.gets.every((t) => t === "tok1"));
      await f.pollAt(54.5 * 60);
      assert.equal(f.logins, 1, "5.5 min before expiry: still the cached token");
      await f.pollAt(55 * 60);
      assert.equal(f.logins, 2, "5 min before expiry: a new login");
      assert.equal(f.gets.at(-1), "tok2");
      assert.equal(DF.TOKEN_MARGIN_MS, 5 * 60_000);
    });
  }

  // ── 11. a 401 drops the token and logs in again ONCE ──────────────────────────────────────────────────────────────────
  {
    const f = new FakeFlow(ON);
    await captured(async () => {
      await f.poll(0);                                          // T0: tok1
      await f.poll(30, { status: 401, body: "" }, ok(true));    // T0+30: the cached token is refused, the new one works
      assert.equal(f.logins, 2);
      assert.deepEqual(f.gets, ["tok1", "tok1", "tok2"]);
      assert.deepEqual([f.state.flowing, f.lastError, f.failStreak], [true, null, 0]);
      await f.poll(30);                                         // T0+60: tok2 is the cached one now
      assert.equal(f.logins, 2);
      assert.equal(f.gets.at(-1), "tok2");

      // refused even with a token from a fresh login: one re-login, not a loop — and the next login waits
      await f.poll(30, { status: 401, body: "" });              // T0+90
      assert.equal(f.logins, 3);
      assert.deepEqual(f.gets.slice(-2), ["tok2", "tok3"]);
      assert.deepEqual([f.lastError, f.failStreak], ["Streamlabs GET device answered HTTP 401", 1]);
      const [l, g] = [f.logins, f.gets.length];
      await f.poll(30);                                         // T0+120: inside the 60-s wait
      assert.deepEqual([f.logins, f.gets.length], [l, g], "no login and no request");
      assert.equal(f.lastError, "Streamlabs answered 401 to a token from a fresh login — no new login before 2026-12-03T12:02:30.000Z");
      await f.poll(30);                                         // T0+150: the wait is over; refused again → 2 min
      assert.equal(f.logins, l + 2, "a login, a 401, one re-login");
      await f.poll(30, ok(false)); await f.poll(30); await f.poll(30);   // T0+180, 210, 240: waiting
      assert.equal(f.logins, l + 2);
      await f.poll(30);                                         // T0+270: logs in and reads
      assert.equal(f.logins, l + 3);
      assert.deepEqual([f.state.flowing, f.lastError, f.failStreak], [false, null, 0]);
    });
  }

  // ── 12. a login that fails backs off 1 → 15 min, so a wrong password is not retried every 30 s ────────────────────────
  {
    const f = new FakeFlow(ON);
    f.loginFail = "Streamlabs Cognito login failed: Incorrect username or password.";
    await captured(async () => {
      await f.poll(0);
      assert.deepEqual([f.logins, f.gets.length, f.failStreak], [1, 0, 1]);
      assert.equal(f.lastError, "Streamlabs Cognito login failed: Incorrect username or password.");
      assert.deepEqual(f.draw(), { active: false, reason: "no hot-water flow sample yet (unknown ⇒ not active)", flowing_min: null });
      await f.poll(30);                                         // T0+30
      assert.equal(f.logins, 1);
      assert.equal(f.lastError, "Streamlabs Cognito login failed: Incorrect username or password. — no new login before 2026-12-03T12:01:00.000Z");
      // attempts at +60 s, +180 s, +420 s, +900 s, then every 900 s
      const attempts: [sec: number, logins: number][] = [[59, 1], [60, 2], [179, 2], [180, 3], [419, 3], [420, 4], [899, 4], [900, 5], [1799, 5], [1800, 6], [2699, 6]];
      for (const [sec, logins] of attempts) { await f.pollAt(sec); assert.equal(f.logins, logins, `logins at T0+${sec} s`); }
      assert.equal(DF.LOGIN_BACKOFF_MAX_MS, 15 * 60_000);
      // the password is fixed: the next allowed attempt reads, and the wait starts from 1 min again after that
      f.loginFail = null;
      await f.pollAt(2700);
      assert.equal(f.logins, 7);
      assert.deepEqual([f.state.flowing, f.lastError, f.failStreak], [false, null, 0]);
      f.loginFail = "Streamlabs Cognito login failed: Network error";
      await f.pollAt(2700 + 56 * 60);                           // the token is inside its last 5 min: a login, which fails
      assert.equal(f.logins, 8);
      await f.pollAt(2700 + 56 * 60 + 59);
      assert.equal(f.logins, 8);
      await f.pollAt(2700 + 56 * 60 + 60);
      assert.equal(f.logins, 9, "one minute, not fifteen");
    });
  }

  // ── 13. a 500 or an unreadable body: the last sample stands until it is stale; nothing is guessed ─────────────────────
  {
    const f = new FakeFlow(ON);
    const out = await captured(async () => {
      await f.poll(0, ok(true));                                // T0: already flowing — the run starts at the first sample
      for (let k = 0; k < 4; k++) await f.poll(30);             // … T0+120: 2 min seen
      assert.equal(f.draw().active, true);
      await f.poll(30, { status: 500, body: "upstream sad" });  // T0+150
      assert.equal(f.lastError, "Streamlabs GET device answered HTTP 500");
      assert.equal(f.logins, 1, "a 500 is not a login problem");
      assert.equal(f.draw().active, true, "the last good sample is 30 s old");
      await f.poll(30); await f.poll(30);                       // T0+180, T0+210: 90 s old
      assert.equal(f.draw().active, true);
      await f.poll(30);                                         // T0+240: 120 s old
      assert.equal(f.draw().active, false);
      assert.match(f.draw().reason, /120 s old, over 90 s: stale/);
      assert.equal(f.failStreak, 4);
      assert.equal(f.gets.length, 9, "it keeps asking at the normal cadence");
      await f.poll(30, { status: 200, body: { connected: true } });   // T0+270: no `flowing` in the answer
      assert.match(f.lastError ?? "", /no boolean `flowing`/);
      assert.equal(f.state.lastSampleMs, at(120), "an answer that cannot be read is not a sample");
      await f.poll(30, ok(true));                               // T0+300: reading again, still flowing
      assert.equal(f.state.flowSinceMs, at(300), "3 min with no sample: the run is counted from now");
      assert.equal(f.draw().active, false);
      assert.deepEqual([f.lastError, f.failStreak], [null, 0]);
    });
    assert.equal(out.warns.filter((w) => /HTTP 500/.test(w)).length, 1, "a repeating failure is logged once");
    assert.equal(out.warns[0], "[dhw-flow] poll failed: Streamlabs GET device answered HTTP 500 — body: upstream sad");
    assert.ok(out.logs.some((l) => /^\[dhw-flow\] flowing at 2026-12-03T12:05:00\.000Z: the run is counted from this sample/.test(l)));
    assert.ok(out.logs.some((l) => l === "[dhw-flow] reading again after 5 failed poll(s)"));
  }

  console.log("dhwflow.test.ts: all assertions passed");
})().catch((e) => { console.error(e); process.exit(1); });
