# A2W Control — API integration guide

For a machine consumer (e.g. **TempIQ**) that reads pump state and/or adjusts setpoints.
The bridge is a plain JSON REST API; this is everything needed to drive it remotely.

## 1. Reachability

The bridge runs on the Pi inside the house. A cloud caller (TempIQ on Railway) reaches it
one of three ways — pick per your tunnel (see `cloudflared-notes.md` / `tailscale-notes.md`):

- **Cloudflare Tunnel, public API path**: `https://heat.<domain>/api/...` (put Cloudflare
  Access in front of `/` for the human UI, leave `/api` public, gate it with the bridge
  token below).
- **Tailscale Funnel**: `https://heatpump-pi.<tailnet>.ts.net/api/...` (free public HTTPS,
  bridge token is the gate).
- **Tailscale private**: TempIQ's container joins the tailnet, calls the Pi's `100.x` address.

## 2. Authentication

Mint a token and add it to `~/bridge-data/config.yaml`:

```yaml
auth:
  protect: writes        # require a credential for control; reads stay open
  ui_password: "a-long-passphrase"   # YOUR browser login (once per device, 30-day session)
  tokens:
    - token: "<openssl rand -hex 24>"
      source: tempiq      # appears in the audit log for every write this token makes
      can_write: true     # false = read-only; true = guarded setpoint control by default
```

`ui_password` is for the human browser; `tokens` are for machines. Under `protect`, loading
the dashboard no longer grants control for free — you (browser) log in once with the
password, TempIQ (machine) presents its bearer token. Neither can act without its credential.

`sudo systemctl restart heatpump-bridge`. Send the token as a bearer header:

```
Authorization: Bearer <token>
```

Verify it: `GET /api/whoami` →
```json
{ "authenticated": true, "source": "tempiq", "can_write": true }
```

**The token's `source` is the audit identity** — it cannot be spoofed via the request body,
so every change TempIQ makes is attributable in the event log and history.

## 3. Endpoints

Reads (open unless `protect: all`; history windows cap at 2160h, events at 365 days):
```
GET  /api/pumps                         list + health of every pump
GET  /api/pumps/{id}/status             snapshot: temps, mode, bounds, power, faults
GET  /api/pumps/{id}/history?hours=24   time-series samples
GET  /api/pumps/{id}/events?days=7      faults, writes, runtime transitions, heat calls
GET  /api/pumps/{id}/schedules          daily timers (Pi-local time)
GET  /api/system                        latest Pi CPU/RAM/temp/disk sample, or null
GET  /api/system/history?hours=24      Pi health history
GET  /api/span/circuits                 allowlisted breakers: relay state, power, actions
GET  /api/health                        always open; auth_mode + bridge health (200/503)
GET  /api/whoami                        always open; credential identity/scope
```

Writes for a machine token are **setpoint-only** by default (cold-latch safety —
`guardrails.restrict_unattended_writes: true`). Express a "setback" as a lower setpoint,
never an off:
```
POST /api/pumps/{id}/setpoint  {"value": 45, "lease_minutes": 90}  whole °C, mode-aware
```

Control/setup routes are **human-only by default** (403 for machine tokens while that
restriction is enabled), including discovery and schedule changes:
```
POST   /api/pumps                              {"name": "Pump", "host": "...", "port": 8899}
DELETE /api/pumps/{id}                         remove a UI-added pump and its timers
POST   /api/pumps/{id}/mode                    {"value": "heating"} (or "cooling")
POST   /api/pumps/{id}/power                   {"value": true}
POST   /api/pumps/{id}/parameter               {"key": "...", "value": 55}
POST   /api/pumps/{id}/schedules               {"time": "06:00", "action": "on"} (or "off")
DELETE /api/pumps/{id}/schedules/{schedule_id}  remove a timer
GET    /api/discover?probe=true                find W610 gateways on the LAN
POST   /api/pumps/{id}/gateway                 {"host": "...", "port": 8899}
POST   /api/pumps/{id}/write-enable            {"enabled": true}
POST   /api/w610/configure                     {"host": "..."} experimental serial setup
```

`POST /api/span/breaker` takes `{"circuit": "...", "action": "power_cycle"}` (also `open`
or `close`, subject to circuit policy; optional `off_s`). It **always requires a human UI
session and never accepts a token**, even if unattended-write restrictions are disabled.

Browser session endpoints (open; machines use bearer tokens):
```
POST /api/session  {"password": "..."}  sets the 30-day UI cookie; 400 if no password configured
POST /api/logout                       clears the UI cookie
```

Interactive schema: `GET /docs` (OpenAPI).

## 4. What TempIQ MUST handle (the guardrails are non-negotiable)

Pump register writes pass through the same guardrails as a human tap. A `can_write` token
is necessary but never sufficient — expect and handle these responses:

| Status | Meaning | TempIQ should |
|---|---|---|
| 200 | setpoint accepted + read-back verified (or already matched: `unchanged: true`) | trust the returned value |
| 422 | invalid request: non-whole °C, mode-aware clamp / unit reg 2027, machine heating floor, or non-finite/non-positive `lease_minutes` | correct the request; don't retry unchanged |
| 429 | rate limited by `guardrails.min_write_interval_s` (default **60.0 s**, per pump for setpoints) | back off for the reported wait; protects EEPROM |
| 409 | setpoint unsupported in the current mode (neither heating nor cooling), or W610 MAC identity mismatch | re-read `/api/pumps/{id}/status`; reconcile mode or gateway identity |
| 502 | mode could not be confirmed before writing, write failed, or read-back mismatched | treat the outcome as unconfirmed; re-read state before deciding to retry |
| 503 | pump offline, or reconnect quarantine: "writes held for N s more" | do not queue for replay; wait out any hold, then re-read and recompute |
| 403 | read-only token, pump `write_enabled: false`, or machine token on a human-only route | respect the scope / commissioning gate; don't retry unchanged |
| 401 | missing required credential or invalid bearer token | fix credentials |
| 404 | unknown pump (or installer parameter key) | fix the identifier |

Read `setpoint_bounds_c` from `/api/pumps/{id}/status` before writing. Machine heating
writes also enforce `guardrails.unattended_min_setpoint_c` (falls back to
`guardrails.setback_setpoint_c`, default 40 °C), rounded **up** to a whole degree. The
snapshot bounds exclude that floor; the write path re-reads mode and limits before acting.
`/api/health` also returns 503 when a write-enabled pump exists but no pump has polled
fresh in 90 s; SPAN routes return 503 if local breaker control is unconfigured.

## 5. Example (Node / TypeScript — TempIQ's stack)

```ts
const BASE = "https://heat.example.com/api";
const H = { "Authorization": `Bearer ${process.env.A2W_TOKEN}`,
            "Content-Type": "application/json" };

const status = await (await fetch(`${BASE}/pumps/pump1/status`, { headers: H })).json();
const [lo, hi] = status.setpoint_bounds_c;                 // respect the live clamp
const target = Math.min(Math.max(desiredC, lo), hi);

const res = await fetch(`${BASE}/pumps/pump1/setpoint`, {
  method: "POST", headers: H, body: JSON.stringify({ value: Math.round(target) }),
});
if (res.status === 429) { /* back off for the configured interval / reported wait */ }
else if (!res.ok) { /* log res.status + (await res.json()).detail */ }
```

## 5b. Setpoint LEASES (required for a continuous optimizer)

A remote optimizer must send each setpoint as a **renewable lease**, not a permanent value:

```
POST /api/pumps/pump1/setpoint  {"value": 45, "lease_minutes": 90}
```

Then **re-assert every ~15–20 min even when your math says "hold"** (same value, fresh
lease). If the bridge stops hearing from you (Railway redeploy, tunnel blip, optimizer
crash), the lease lapses and the Pi reverts to its warm `guardrails.baseline_setpoint_c`
on its own **if that baseline is configured** (otherwise leases are inactive). Each
successful request starts a lease on the Pi's clock, capped by `guardrails.lease_max_minutes`
(default 180); a delayed/retried request starts a fresh lease, so never replay stale commands.
`/status` reports `remote_lease_until` / `remote_lease_source` so
you can confirm your writes are actually holding authority.

Design your optimizer around this: it's a *stateless caller holding a lease*, and the Pi
owns "what's still valid" — which is why no cloud command-queue is needed.

**Renewals are free.** If the value you send already matches the pump's current setpoint, the
bridge refreshes the lease **without** touching the register (no Modbus write, no EEPROM wear,
no rate-limit slot consumed, no audit-log entry) — the response includes `"unchanged": true`.
So re-asserting every ~15 min to hold your lease costs nothing; only a real change writes.

## 6. Integration posture

Recommended first step: a **read-only token** (`can_write: false`). Let TempIQ *observe*
and log what it *would* set, verify the logic against real data for a few weeks, then flip
to `can_write: true`. This matches the roadmap's "TempIQ feeds signals / A2W decides" →
"TempIQ sets targets" progression, and the token scope encodes exactly which stage you're in.
