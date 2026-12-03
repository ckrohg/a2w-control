/**
 * @purpose The TempIQ source for the hot-water flow watch (dhwflow.ts): the main water meter's flowing / not-flowing
 * state, read from TempIQ (GET {TEMPIQ_BASE_URL}/api/insights/water-flow, Bearer TEMPIQ_SURFACE_TOKEN) instead of a
 * Streamlabs login of the planner's own. Owner: no second service polls Streamlabs; TempIQ already does.
 *
 * TempIQ refreshes its reading about once a minute, so most polls repeat the reading before. A response is a SAMPLE
 * only when `sampledAt` is set, `flowing` is a boolean, and `sampledAt` is newer than the last sample handed out. The
 * sample carries its own time (`atMs` = sampledAt, when the meter reported) and the caller applies it at that time, so
 * draw durations and staleness follow the meter, not the planner's poll clock. For the same reason the caller's sample
 * interval for this source is sampleIntervalSeconds() = max(poll, 60 s): with the watch's three-interval rule a reading
 * is stale after 180 s, and a gap of more than 180 s between flowing samples starts a new run.
 *
 * Nothing throws out of poll(). HTTP 401 / 403 (the token) and 404 (the endpoint is not deployed, or no meter is
 * linked) are logged once per streak and retried on a 1 → 15 min doubling backoff. Anything else (5xx, a timeout, a
 * network error) is retried on the next poll, and the last sample ages out.
 *
 * Pure: parseDhwFlowSource (DHW_FLOW_SOURCE), parseWaterFlow, freshSample, sampleIntervalSeconds, failureKind,
 * nextBackoffMs. HTTP: fetchWaterFlow. State (last sample time, backoff, device name): TempiqFlowReader, whose HTTP
 * call dhwflow-tempiq.test.ts overrides.
 */

export const TF = {
  /** TempIQ refreshes its Streamlabs reading about once a minute: the natural spacing of this source's samples */
  REFRESH_SECONDS: 60,
  TIMEOUT_MS: 15_000,
  /** the backoff after a 401 / 403 / 404: this first, doubling … */
  BACKOFF_FIRST_MS: 60_000,
  /** … up to this */
  BACKOFF_MAX_MS: 15 * 60_000,
} as const;

export type DhwFlowSource = "tempiq" | "streamlabs" | "off";

/**
 * DHW_FLOW_SOURCE (tempiq | streamlabs | off). Default: tempiq when TEMPIQ_SURFACE_TOKEN is set, else off (dormant).
 * An unknown value is the default, with the reason. `tempiq` without the token cannot read anything: off, with the
 * reason. `streamlabs` is returned as asked; that path's own credentials (STREAMLABS_EMAIL / PASSWORD) are its to check.
 */
export function parseDhwFlowSource(env: Record<string, string | undefined>): { source: DhwFlowSource; errors: string[] } {
  const errors: string[] = [];
  const dflt: DhwFlowSource = env.TEMPIQ_SURFACE_TOKEN ? "tempiq" : "off";
  const raw = (env.DHW_FLOW_SOURCE ?? "").trim().toLowerCase();
  if (raw === "") return { source: dflt, errors };
  if (raw === "off") return { source: "off", errors };
  if (raw === "streamlabs") return { source: "streamlabs", errors };
  if (raw === "tempiq") {
    if (dflt === "off") errors.push("DHW_FLOW_SOURCE=tempiq needs TEMPIQ_SURFACE_TOKEN — off");
    return { source: dflt, errors };
  }
  errors.push(`DHW_FLOW_SOURCE=${JSON.stringify(env.DHW_FLOW_SOURCE)} ignored (tempiq | streamlabs | off) — ${dflt}`);
  return { source: dflt, errors };
}

/** The sample interval the watch judges freshness and run continuation by: the source's cadence, never less than the poll. */
export function sampleIntervalSeconds(source: DhwFlowSource, pollSeconds: number): number {
  return source === "tempiq" ? Math.max(pollSeconds, TF.REFRESH_SECONDS) : pollSeconds;
}

/** One answer from /api/insights/water-flow, reduced to what the watch reads. Anything absent or mistyped is null. */
export interface WaterFlowReading {
  flowing: boolean | null;
  /** when Streamlabs reported this reading, ms; null = TempIQ has no reading */
  sampledAtMs: number | null;
  connected: boolean | null;
  deviceName: string | null;
}

/** Defensive mapping of the response body: a shape change degrades to nulls (no sample), never throws. */
export function parseWaterFlow(body: unknown): WaterFlowReading {
  const o = (body !== null && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const at = typeof o.sampledAt === "string" ? Date.parse(o.sampledAt) : NaN;
  return {
    flowing: typeof o.flowing === "boolean" ? o.flowing : null,
    sampledAtMs: Number.isFinite(at) ? at : null,
    connected: typeof o.connected === "boolean" ? o.connected : null,
    deviceName: typeof o.deviceName === "string" && o.deviceName.trim() !== "" ? o.deviceName : null,
  };
}

/** A new meter reading, at the meter's own time. */
export interface FlowSample { flowing: boolean; atMs: number; connected: boolean | null }

/**
 * The reading as a sample, or null when it is not a new one: no `sampledAt`, `flowing` unknown, or a `sampledAt` not
 * newer than the last sample's (TempIQ repeats a reading until its next refresh, and a repeat is not a second sample).
 */
export function freshSample(r: WaterFlowReading, lastSampleAtMs: number | null): FlowSample | null {
  if (r.sampledAtMs == null || r.flowing == null) return null;
  if (lastSampleAtMs != null && r.sampledAtMs <= lastSampleAtMs) return null;
  return { flowing: r.flowing, atMs: r.sampledAtMs, connected: r.connected };
}

/** A non-200 answer, with its status so the caller can tell a refused token or a missing endpoint from an outage. */
export class WaterFlowHttpError extends Error {
  constructor(public readonly status: number) {
    super(`tempiq water-flow: HTTP ${status}`);
    this.name = "WaterFlowHttpError";
  }
}

/** GET {baseUrl}/api/insights/water-flow with the insights bearer (the same seam as demand.ts's /zones and /calls). */
export async function fetchWaterFlow(baseUrl: string, token: string, deviceId: string | null = null): Promise<WaterFlowReading> {
  // TempIQ names the meter by its serial ("6 BB - 194605097MX02"), so the default /hot water/ pick finds nothing: name the device
  const q = deviceId ? `?device=${encodeURIComponent(deviceId)}` : "";
  const res = await fetch(`${baseUrl}/api/insights/water-flow${q}`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(TF.TIMEOUT_MS),
  });
  if (res.status !== 200) throw new WaterFlowHttpError(res.status);
  return parseWaterFlow((await res.json()) as unknown);
}

/** The failures that will not fix themselves by the next poll, and so back off. */
export type FlowFailure = "auth" | "missing";

/** 401 / 403 → auth, 404 → missing; null for everything else (5xx, a timeout, a network error): retried every poll. */
export function failureKind(err: unknown): FlowFailure | null {
  if (!(err instanceof WaterFlowHttpError)) return null;
  if (err.status === 401 || err.status === 403) return "auth";
  return err.status === 404 ? "missing" : null;
}

/** 1 min, then doubling, capped at 15 min. `prevMs` 0 = no backoff in force. */
export function nextBackoffMs(prevMs: number): number {
  return prevMs <= 0 ? TF.BACKOFF_FIRST_MS : Math.min(prevMs * 2, TF.BACKOFF_MAX_MS);
}

export class TempiqFlowReader {
  /** the time of the last sample handed out, which the caller applied */
  private lastSampleAtMs: number | null = null;
  private backoffMs = 0;
  private retryAtMs = 0;
  /** what this failure streak has already logged; null while the endpoint answers */
  private logged: FlowFailure | "other" | null = null;
  /** the meter's name as TempIQ reports it (/health.dhw_flow.device_name) */
  public deviceName: string | null = null;
  public lastError: string | null = null;

  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    /** the Streamlabs device id TempIQ is asked for (STREAMLABS_DHW_DEVICE_ID); null = TempIQ's default pick */
    private readonly deviceId: string | null = null,
  ) {}

  /** The HTTP call — protected so a test can script the answers without the network. */
  protected fetchReading(): Promise<WaterFlowReading> {
    return fetchWaterFlow(this.baseUrl, this.token, this.deviceId);
  }

  /** One poll at `nowMs`: a NEW sample, stamped with its own time, or null. Never throws. */
  async poll(nowMs: number): Promise<FlowSample | null> {
    if (nowMs < this.retryAtMs) return null;
    let reading: WaterFlowReading;
    try {
      reading = await this.fetchReading();
    } catch (err) {
      this.failed(err, nowMs);
      return null;
    }
    if (this.logged) console.log("[dhw-flow] TempIQ water-flow answers again.");
    this.logged = null;
    this.backoffMs = 0;
    this.retryAtMs = 0;
    this.lastError = null;
    if (reading.deviceName) this.deviceName = reading.deviceName;
    const sample = freshSample(reading, this.lastSampleAtMs);
    if (sample) this.lastSampleAtMs = sample.atMs;
    return sample;
  }

  private failed(err: unknown, nowMs: number): void {
    const msg = err instanceof Error ? err.message : String(err);
    this.lastError = msg;
    const kind = failureKind(err);
    if (kind) {
      this.backoffMs = nextBackoffMs(this.backoffMs);
      this.retryAtMs = nowMs + this.backoffMs;
    }
    const label = kind ?? "other";
    if (this.logged === label) return;
    this.logged = label;
    const backoff = `Retrying in ${TF.BACKOFF_FIRST_MS / 60_000} min, backing off to ${TF.BACKOFF_MAX_MS / 60_000} min.`;
    if (kind === "auth") console.warn(`[dhw-flow] TempIQ refused the water-flow read (${msg}): check TEMPIQ_SURFACE_TOKEN. ${backoff}`);
    else if (kind === "missing") console.warn(`[dhw-flow] TempIQ has no water-flow reading (${msg}): the endpoint is not deployed, or no meter is linked. ${backoff}`);
    else console.warn(`[dhw-flow] TempIQ water-flow read failed (${msg}). Retrying every poll; the last sample ages out.`);
  }

  /** For /health.dhw_flow. `sample_age_s` is measured here, from the sample's own time to `nowMs`. */
  status(nowMs: number): { device_name: string | null; last_sample_at: string | null; sample_age_s: number | null; error: string | null; retry_at: string | null } {
    const at = this.lastSampleAtMs;
    return {
      device_name: this.deviceName,
      last_sample_at: at == null ? null : new Date(at).toISOString(),
      sample_age_s: at == null ? null : Math.max(0, Math.round((nowMs - at) / 1000)),
      error: this.lastError,
      retry_at: nowMs < this.retryAtMs ? new Date(this.retryAtMs).toISOString() : null,
    };
  }
}
