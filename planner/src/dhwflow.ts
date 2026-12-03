/**
 * @purpose HOT-WATER FLOW (owner, 2026-12-03): "is domestic hot water being drawn right now?" — the lag hold's one
 * release that does not wait for a trend (laghold.ts dhwDraw). A shower must never go cold, so while hot water is
 * flowing the lag pump is released as soon as the tank is under the curve in force; a zone call or a standby loss keeps
 * waiting for the existing rules. The source is the Streamlabs Monitor on the house hot-water line ("6BB Hot Water"; it
 * reports flow above 0.5 gpm), read from the Streamlabs cloud every DHW_FLOW_POLL_SECONDS: Cognito SRP login
 * (amazon-cognito-identity-js, the way spanwatch.ts logs in to SPAN), then GET /devices/{id} → boolean `flowing` and
 * `connected`. READ-ONLY: one GET per poll, no write to anything. The id token is cached until 5 min before it expires;
 * a 401 drops it and logs in again once; a login that fails backs off (1 → 15 min), so a wrong password cannot keep the
 * owner's own Streamlabs account locked out.
 *
 * In memory only: when the last sample was read, `flowing`, `connected`, and when the current run of flow started
 * (flowSinceMs). A run starts on the first connected, flowing sample after one that was not — or after none, or after a
 * gap longer than the freshness bound, because a span nobody sampled is not counted as flow. Every transition is logged
 * with its timestamp: how fast Streamlabs reports a draw is not yet measured.
 *
 * dhwDrawActive (pure) is the verdict: active only when the last sample is fresh (≤ 3 poll intervals old), the monitor
 * is connected, water is flowing, and it has flowed for DHW_FLOW_MIN_MINUTES (default 2) — a sink or a dishwasher fill
 * is shorter. Stale, disconnected, unknown, a failed login, a changed API ⇒ NOT active: this signal only ever ADDS a
 * release, so it is never the reason anything else is blocked. Dormant (one log line) unless STREAMLABS_EMAIL is set.
 */
import { sampleIntervalSeconds, type TempiqFlowReader } from "./dhwflow-tempiq";
import { AuthenticationDetails, CognitoUser, CognitoUserPool, type CognitoUserSession } from "amazon-cognito-identity-js";

// Public identifiers of the Streamlabs app's user pool (not secrets).
const COGNITO = { userPoolId: "us-east-1_AxkuzXSR6", clientId: "eac4smabibvivjfikmof6r5up" };
const API_BASE = "https://api.platform.streamlabs.io";
const ACCEPT = "application/vnd.streamlabswater.platform-v6.10.0+json";

export const DF = {
  /** STREAMLABS_DHW_DEVICE_ID default: the monitor "6BB Hot Water" */
  DEVICE_ID: "19f7f676-d96a-4a08-a8a0-6acabb2bd83c",
  /** DHW_FLOW_POLL_SECONDS default and range */
  POLL_S: 30, POLL_MIN_S: 15, POLL_MAX_S: 300,
  /** DHW_FLOW_MIN_MINUTES default and range: flow shorter than this is a sink or an appliance, not a draw */
  MIN_MINUTES: 2, MIN_MINUTES_LO: 0, MIN_MINUTES_HI: 10,
  /** a sample older than this many poll intervals is stale */
  STALE_POLLS: 3,
  /** after a draw (a run of at least the minimum) ends, it still counts as active this long, so the second pump keeps
   *  recovering the tank instead of dropping out the moment the shower stops; the lag hold still needs a deficit */
  CARRY_MS: 30 * 60_000,
  /** the id token is replaced this long before it expires */
  TOKEN_MARGIN_MS: 5 * 60_000,
  HTTP_TIMEOUT_MS: 15_000,
  LOGIN_TIMEOUT_MS: 30_000,
  /** after a failed login the next attempt waits this long, doubling to the max; a good read resets it */
  LOGIN_BACKOFF_MIN_MS: 60_000,
  LOGIN_BACKOFF_MAX_MS: 15 * 60_000,
} as const;

export interface DhwFlowConfig {
  /** false = dormant: STREAMLABS_EMAIL (or its password) is not set */
  enabled: boolean;
  email: string;
  password: string;
  deviceId: string;
  pollSeconds: number;
  minMinutes: number;
  errors: string[];
}

/**
 * STREAMLABS_EMAIL / STREAMLABS_PASSWORD (both needed, else dormant), STREAMLABS_DHW_DEVICE_ID (default the 6BB Hot
 * Water monitor), DHW_FLOW_POLL_SECONDS (15–300, default 30) and DHW_FLOW_MIN_MINUTES (0–10, default 2). An invalid
 * number falls back to its default, with the reason. No error text carries the password.
 */
export function parseDhwFlowConfig(env: Record<string, string | undefined>): DhwFlowConfig {
  const errors: string[] = [];
  const num = (name: string, def: number, lo: number, hi: number): number => {
    const raw = env[name];
    if (raw == null || raw.trim() === "") return def;
    const n = Number(raw);
    if (Number.isFinite(n) && n >= lo && n <= hi) return n;
    errors.push(`${name}=${JSON.stringify(raw)} ignored (must be ${lo}–${hi}) — ${def}`);
    return def;
  };
  const email = (env.STREAMLABS_EMAIL ?? "").trim();
  const password = env.STREAMLABS_PASSWORD ?? "";
  if (email !== "" && password === "") errors.push("STREAMLABS_EMAIL is set but STREAMLABS_PASSWORD is not — the hot-water flow watch stays dormant");
  return {
    enabled: email !== "" && password !== "",
    email, password,
    deviceId: (env.STREAMLABS_DHW_DEVICE_ID ?? "").trim() || DF.DEVICE_ID,
    pollSeconds: num("DHW_FLOW_POLL_SECONDS", DF.POLL_S, DF.POLL_MIN_S, DF.POLL_MAX_S),
    minMinutes: num("DHW_FLOW_MIN_MINUTES", DF.MIN_MINUTES, DF.MIN_MINUTES_LO, DF.MIN_MINUTES_HI),
    errors,
  };
}

/** One read of the monitor. `connected` null = the response did not say. */
export interface DhwFlowSample { flowing: boolean; connected: boolean | null }
/** What the poller remembers. Milliseconds, the planner's clock. */
export interface DhwFlowState {
  /** when the newest sample was read; null = none yet */
  lastSampleMs: number | null;
  flowing: boolean | null;
  connected: boolean | null;
  /** when the current run of flow started; null while not flowing (or not connected: that flag is not a live reading) */
  flowSinceMs: number | null;
  /** when the last run that was long enough to be a draw was last seen flowing; null = none yet */
  drawEndMs?: number | null;
}
export const NO_SAMPLE: DhwFlowState = { lastSampleMs: null, flowing: null, connected: null, flowSinceMs: null };
/** The verdict the lag hold reads. flowing_min = how long the current run has been SEEN flowing (to the newest sample). */
export interface DhwDraw { active: boolean; reason: string; flowing_min: number | null }

/** down to 0.1, so a duration is never shown as having reached a threshold it has not */
const floor1 = (v: number) => Math.floor(v * 10 + 1e-9) / 10;
const iso = (ms: number) => new Date(ms).toISOString();
const conn = (c: boolean | null) => (c === true ? "connected" : c === false ? "NOT connected" : "connection not reported");

/** The two fields read from GET /devices/{id}. A response without a boolean `flowing` is an error: nothing is guessed. */
export function parseDevice(body: unknown): DhwFlowSample {
  const b = body as { flowing?: unknown; connected?: unknown } | null | undefined;
  const flowing = b?.flowing, connected = b?.connected;
  if (typeof flowing !== "boolean") throw new Error("the Streamlabs device response has no boolean `flowing` (nothing is guessed)");
  return { flowing, connected: typeof connected === "boolean" ? connected : null };
}

/**
 * Fold one sample into the state (pure). The run of flow continues only from a sample that was itself connected,
 * flowing and no older than the freshness bound; otherwise a flowing sample starts a new run at `nowMs`.
 */
export function applySample(prev: DhwFlowState, s: DhwFlowSample, nowMs: number, pollSeconds: number,
  minMinutes: number = DF.MIN_MINUTES): DhwFlowState {
  const live = s.flowing && s.connected === true;
  const continues = prev.flowing === true && prev.connected === true && prev.flowSinceMs != null && prev.lastSampleMs != null
    && nowMs - prev.lastSampleMs <= DF.STALE_POLLS * pollSeconds * 1000;
  const flowSinceMs = live ? (continues ? prev.flowSinceMs : nowMs) : null;
  // a run that qualified as a draw and is no longer the current run: remember when it was last seen flowing
  let drawEndMs = prev.drawEndMs ?? null;
  if (prev.flowSinceMs != null && prev.lastSampleMs != null && flowSinceMs !== prev.flowSinceMs
    && (prev.lastSampleMs - prev.flowSinceMs) >= minMinutes * 60_000) drawEndMs = prev.lastSampleMs;
  const next: DhwFlowState = { lastSampleMs: nowMs, flowing: s.flowing, connected: s.connected, flowSinceMs };
  if (drawEndMs != null) next.drawEndMs = drawEndMs;
  return next;
}

/**
 * Is hot water being drawn (pure)? Active only when the newest sample is at most STALE_POLLS poll intervals old, the
 * monitor is connected, water is flowing, and the run has been seen flowing for cfg.minMinutes — measured from the
 * run's first sample to its newest one, never to `nowMs`: time nobody sampled is not counted. Everything else is not
 * active, with the reason.
 */
export function dhwDrawActive(s: DhwFlowState, nowMs: number, cfg: { pollSeconds: number; minMinutes: number }): DhwDraw {
  const no = (reason: string, flowing_min: number | null = null): DhwDraw => ({ active: false, reason, flowing_min });
  if (s.lastSampleMs == null || s.flowing == null) return no("no hot-water flow sample yet (unknown ⇒ not active)");
  const ageS = (nowMs - s.lastSampleMs) / 1000;
  const maxAgeS = DF.STALE_POLLS * cfg.pollSeconds;
  if (!(ageS <= maxAgeS)) return no(`the newest hot-water flow sample is ${Math.round(ageS)} s old, over ${maxAgeS} s: stale (unknown ⇒ not active)`);
  if (s.connected !== true) {
    return no(s.connected === false ? "the hot-water monitor is not connected (unknown ⇒ not active)"
      : "the hot-water monitor's connection state is not known (unknown ⇒ not active)");
  }
  if (!s.flowing) return no("no hot water is flowing");
  if (s.flowSinceMs == null) return no("hot water is flowing and when it started is not known (unknown ⇒ not active)");
  const minutes = Math.max(0, (s.lastSampleMs - s.flowSinceMs) / 60_000);
  const shown = floor1(minutes);
  if (minutes < cfg.minMinutes) return no(`hot water has been flowing for ${shown} min, under the ${cfg.minMinutes} min that makes it a draw`, shown);
  return { active: true, reason: `hot water has been flowing for ${shown} min`, flowing_min: shown };
}

/**
 * What the lag hold reads (pure): the live draw from dhwDrawActive, or else a draw that ended within DF.CARRY_MS — so
 * after a shower the second pump keeps recovering the tank instead of dropping out the moment the water stops. The lag
 * hold still needs the tank under the curve, so the hold returns once the tank is back. Release-only: leaning toward
 * heat on an old sample is safe here.
 */
export function dhwRelease(s: DhwFlowState, nowMs: number, cfg: { pollSeconds: number; minMinutes: number }): DhwDraw {
  const live = dhwDrawActive(s, nowMs, cfg);
  if (live.active) return live;
  const end = s.drawEndMs ?? null;
  if (end != null && nowMs - end >= 0 && nowMs - end <= DF.CARRY_MS) {
    return { active: true, reason: `a hot-water draw ended ${floor1((nowMs - end) / 60_000)} min ago (${live.reason})`, flowing_min: live.flowing_min };
  }
  return live;
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${what} timed out after ${ms / 1000} s`)), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

export class DhwFlow {
  /** the newest sample and the run it belongs to; replaced, never mutated */
  public state: DhwFlowState = { ...NO_SAMPLE };
  /** why the newest poll failed; null after a good one (/health.dhw_flow.last_error — never carries the token or a body) */
  public lastError: string | null = null;
  public failStreak = 0;
  private token: string | null = null;
  private tokenExpMs = 0;
  private loginBackoffMs = 0;
  private loginNotBeforeMs = 0;
  private loginError: string | null = null;
  /** the start of a non-200 answer's body, for this poll's log line */
  private failBody: string | null = null;
  private busy = false;
  private started = false;

  /**
   * `tempiq` given = the TempIQ source (dhwflow-tempiq.ts, the default in production): samples come from TempIQ's
   * /api/insights/water-flow at the meter's own time, and freshness / run continuation use its ~60 s cadence. Absent =
   * the direct Streamlabs path below.
   */
  constructor(private readonly cfg: DhwFlowConfig, private readonly tempiq: TempiqFlowReader | null = null) {}

  get enabled(): boolean { return this.tempiq != null || this.cfg.enabled; }

  /** the cadence freshness and run continuation are judged by: max(poll, 60 s) for TempIQ, the poll for Streamlabs */
  private get judge(): { pollSeconds: number; minMinutes: number } {
    return { pollSeconds: this.tempiq ? sampleIntervalSeconds("tempiq", this.cfg.pollSeconds) : this.cfg.pollSeconds, minMinutes: this.cfg.minMinutes };
  }

  /** The clock — overridable so dhwflow.test.ts can walk a scripted sequence. */
  protected now(): number { return Date.now(); }

  /** SRP login (amazon-cognito-identity-js, as spanwatch.ts does it): the ID token and its expiry. Overridable in tests. */
  protected login(): Promise<{ token: string; expMs: number }> {
    return new Promise((resolve, reject) => {
      const pool = new CognitoUserPool({ UserPoolId: COGNITO.userPoolId, ClientId: COGNITO.clientId });
      const user = new CognitoUser({ Username: this.cfg.email, Pool: pool });
      user.authenticateUser(new AuthenticationDetails({ Username: this.cfg.email, Password: this.cfg.password }), {
        onSuccess: (s: CognitoUserSession) => resolve({ token: s.getIdToken().getJwtToken(), expMs: s.getIdToken().getExpiration() * 1000 }),
        onFailure: (e) => reject(new Error(`Streamlabs Cognito login failed: ${e.message}`)),
        // not answered by a poller: said plainly instead of left hanging
        newPasswordRequired: () => reject(new Error("Streamlabs Cognito login failed: the account wants a new password set (sign in to the Streamlabs app once)")),
        mfaRequired: () => reject(new Error("Streamlabs Cognito login failed: the account asks for an MFA code, which this poller cannot give")),
        totpRequired: () => reject(new Error("Streamlabs Cognito login failed: the account asks for a TOTP code, which this poller cannot give")),
      });
    });
  }

  /** One GET of the device, no retry. Overridable so a test can script the answers without the network. */
  protected async httpGet(token: string): Promise<{ status: number; body: unknown }> {
    const res = await fetch(`${API_BASE}/devices/${encodeURIComponent(this.cfg.deviceId)}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: ACCEPT },
      signal: AbortSignal.timeout(DF.HTTP_TIMEOUT_MS),
    });
    if (res.status !== 200) return { status: res.status, body: (await res.text().catch(() => "")).slice(0, 160) };
    return { status: 200, body: await res.json() };
  }

  private loginFailed(nowMs: number, why: string): void {
    this.token = null;
    this.loginBackoffMs = Math.min(Math.max(this.loginBackoffMs * 2, DF.LOGIN_BACKOFF_MIN_MS), DF.LOGIN_BACKOFF_MAX_MS);
    this.loginNotBeforeMs = nowMs + this.loginBackoffMs;
    this.loginError = why;
  }

  /** The cached ID token while it has more than TOKEN_MARGIN_MS left, else a new login — unless one just failed. */
  private async idToken(nowMs: number): Promise<string> {
    if (this.token && nowMs < this.tokenExpMs - DF.TOKEN_MARGIN_MS) return this.token;
    this.token = null;
    if (nowMs < this.loginNotBeforeMs) {
      throw new Error(`${this.loginError ?? "the last Streamlabs login failed"} — no new login before ${iso(this.loginNotBeforeMs)}`);
    }
    try {
      const s = await withTimeout(this.login(), DF.LOGIN_TIMEOUT_MS, "the Streamlabs Cognito login");
      this.token = s.token;
      this.tokenExpMs = s.expMs;
      return s.token;
    } catch (e) {
      this.loginFailed(nowMs, (e as Error).message);
      throw e;
    }
  }

  /** One sample. A 401 drops the token and logs in again ONCE; a second 401 counts as a failed login (backed off). */
  private async read(nowMs: number): Promise<DhwFlowSample> {
    let res = await this.httpGet(await this.idToken(nowMs));
    if (res.status === 401) {
      this.token = null;
      res = await this.httpGet(await this.idToken(nowMs));
      if (res.status === 401) this.loginFailed(nowMs, "Streamlabs answered 401 to a token from a fresh login");
    }
    if (res.status !== 200) {
      this.failBody = typeof res.body === "string" && res.body ? res.body : null; // for the log line only, never /health
      throw new Error(`Streamlabs GET device answered HTTP ${res.status}`);
    }
    this.loginBackoffMs = 0;
    this.loginError = null;
    return parseDevice(res.body);
  }

  /** One info line per transition, with both samples' timestamps: the point is to measure Streamlabs's reporting delay. */
  private note(prev: DhwFlowState, next: DhwFlowState): void {
    if (next.lastSampleMs == null) return;
    const at = iso(next.lastSampleMs);
    if (prev.lastSampleMs == null) {
      console.log(`[dhw-flow] OK — first sample at ${at}: flowing ${next.flowing ? "ON" : "off"}, monitor ${conn(next.connected)}`);
      return;
    }
    const before = iso(prev.lastSampleMs);
    if (prev.connected !== next.connected) console.log(`[dhw-flow] monitor ${conn(next.connected)} at ${at} (the sample before it, ${before}: ${conn(prev.connected)})`);
    if (next.flowing && !prev.flowing) {
      console.log(`[dhw-flow] flowing ON at ${at} (the sample before it, ${before}, was not flowing)`);
    } else if (!next.flowing && prev.flowing) {
      const run = prev.flowSinceMs != null ? ` — the run was seen from ${iso(prev.flowSinceMs)}, ${floor1((prev.lastSampleMs - prev.flowSinceMs) / 60_000)} min` : "";
      console.log(`[dhw-flow] flowing OFF at ${at} (last seen flowing at ${before})${run}`);
    } else if (next.flowing && next.flowSinceMs != null && next.flowSinceMs !== prev.flowSinceMs) {
      console.log(`[dhw-flow] flowing at ${at}: the run is counted from this sample (the one before it, ${before}, was ${prev.connected === true ? "too old to continue it" : "not a connected reading"})`);
    }
  }

  /** Poll once. Never throws: a failed read leaves the last sample to go stale, and stale is "not active". */
  async tick(): Promise<void> {
    if (!this.enabled || this.busy) return;
    if (this.tempiq) return this.tickTempiq();
    this.busy = true;
    this.failBody = null;
    try {
      const sample = await this.read(this.now());
      const prev = this.state;
      this.state = applySample(prev, sample, this.now(), this.cfg.pollSeconds, this.cfg.minMinutes);
      this.note(prev, this.state);
      if (this.failStreak > 0) console.log(`[dhw-flow] reading again after ${this.failStreak} failed poll(s)`);
      this.lastError = null;
      this.failStreak = 0;
    } catch (e) {
      const msg = (e as Error).message;
      // once per reason, not every 30 s
      if (msg !== this.lastError) console.warn(`[dhw-flow] poll failed: ${msg}${this.failBody ? ` — body: ${this.failBody}` : ""}`);
      this.lastError = msg;
      this.failStreak++;
    } finally {
      this.busy = false;
    }
  }

  /** One TempIQ poll: applies a NEW reading at its own time (sampledAt); a repeat or a failure changes nothing. */
  private async tickTempiq(): Promise<void> {
    this.busy = true;
    try {
      const pollMs = this.now();
      const sample = await this.tempiq!.poll(pollMs);
      if (!sample) return;
      const prev = this.state;
      // TempIQ does not store Streamlabs' `connected` flag (always null), so a fresh TempIQ reading counts as connected:
      // the freshness bound (3 × 60 s from sampledAt) is the check here. An explicit false is still honoured.
      const connected = sample.connected === false ? false : true;
      this.state = applySample(prev, { flowing: sample.flowing, connected }, sample.atMs, this.judge.pollSeconds, this.cfg.minMinutes);
      if (this.state.flowing !== prev.flowing || prev.lastSampleMs == null) console.log(`[dhw-flow] (polled at ${iso(pollMs)}, sample ${Math.round((pollMs - sample.atMs) / 1000)} s old)`);
      this.note(prev, this.state);
    } catch (e) {
      console.warn(`[dhw-flow] TempIQ poll failed: ${(e as Error).message}`); // poll() never throws; belt and braces
    } finally {
      this.busy = false;
    }
  }

  /** The lag hold's signal right now (laghold.ts dhwDraw). */
  draw(nowMs: number = this.now()): DhwDraw {
    return dhwDrawActive(this.state, nowMs, this.judge);
  }

  /** the lag hold's signal: a live draw, or one that ended within DF.CARRY_MS (dhwRelease) */
  release(nowMs: number = this.now()): DhwDraw {
    return dhwRelease(this.state, nowMs, this.judge);
  }

  /** /health.dhw_flow */
  status(nowMs: number = this.now()): Record<string, unknown> {
    const s = this.state;
    const d: DhwDraw = this.enabled ? this.draw(nowMs) : { active: false, reason: "dormant: STREAMLABS_EMAIL / STREAMLABS_PASSWORD not set", flowing_min: null };
    return {
      enabled: this.enabled,
      flowing: s.flowing, connected: s.connected,
      flowing_since: s.flowSinceMs == null ? null : iso(s.flowSinceMs),
      last_sample_at: s.lastSampleMs == null ? null : iso(s.lastSampleMs),
      // what the lag hold is told: active only when fresh, connected and flowing for min_minutes (seen: flowing_min)
      active: d.active, reason: d.reason, flowing_min: d.flowing_min,
      poll_seconds: this.cfg.pollSeconds, min_minutes: this.cfg.minMinutes,
      fail_streak: this.failStreak, last_error: this.lastError,
      config_errors: this.cfg.errors,
      // what the lag hold actually reads: the live draw, or one that ended within carry_min (dhwRelease)
      last_draw_ended_at: s.drawEndMs == null ? null : iso(s.drawEndMs),
      carry_min: DF.CARRY_MS / 60_000,
      release_active: this.enabled ? this.release(nowMs).active : false,
      ...(this.tempiq ? { source: "tempiq", ...this.tempiq.status(nowMs) } : {}),
    };
  }

  /** Start polling on its own cadence; dormant (one log line) when not configured. Called once by index.ts. */
  start(): void {
    if (this.started) return;
    this.started = true;
    if (this.tempiq) {
      console.log(`[dhw-flow] ON — TempIQ /api/insights/water-flow every ${this.cfg.pollSeconds} s (judged at ${this.judge.pollSeconds} s); a draw is flow seen for ${this.cfg.minMinutes} min or more`);
      void this.tick();
      setInterval(() => void this.tick(), this.cfg.pollSeconds * 1000);
      return;
    }
    if (!this.cfg.enabled) {
      console.log("[dhw-flow] dormant — set STREAMLABS_EMAIL and STREAMLABS_PASSWORD to release the lag hold on hot-water flow");
      return;
    }
    console.log(`[dhw-flow] ON — Streamlabs device ${this.cfg.deviceId} every ${this.cfg.pollSeconds} s; a draw is flow seen for ${this.cfg.minMinutes} min or more`);
    void this.tick();
    setInterval(() => void this.tick(), this.cfg.pollSeconds * 1000);
  }
}
