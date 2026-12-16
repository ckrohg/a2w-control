// @purpose Exercise system-health schema recovery and the real ingest INSERT with an in-memory
// pg query stub: no network, schema setup shared once, and malformed Wi-Fi fields retain uptime.
// Run: npx tsx tests/system-ingest.test.ts
import assert from "node:assert/strict";
import { ensureSystemSchema, latestSystemStat, recentSystemStats } from "../lib/db";
import { POST } from "../app/api/ingest/route";

type Call = { text: string; params: unknown[] };
type Reply = { rows: Record<string, unknown>[]; rowCount: number };
type FakePool = { query: (text: string, params?: unknown[]) => Promise<Reply> };

const globals = globalThis as unknown as { _a2wPool?: FakePool };
const savedPool = globals._a2wPool;
const savedToken = process.env.INGEST_TOKEN;
const calls: Call[] = [];
const empty = (): Reply => ({ rows: [], rowCount: 0 });
let respond: (call: Call) => Promise<Reply> = async () => empty();
globals._a2wPool = {
  async query(text, params = []) {
    const call = { text, params };
    calls.push(call);
    return respond(call);
  },
};

const TS = 1_761_500_000;
const WIFI_COLUMNS = [
  "wifi_signal_dbm", "wifi_link_quality", "wifi_bssid", "wifi_freq_mhz", "wifi_bssid_changes",
];
const pgError = (code: string) => Object.assign(new Error(`test database error ${code}`), { code });
const systemRead = (call: Call) => /SELECT[\s\S]*FROM system_stats/.test(call.text);
const schemaCalls = () => calls.filter((c) => /^(CREATE|ALTER)/.test(c.text.trim()));
let n = 0;
const t = async (name: string, fn: () => Promise<void>) => {
  calls.length = 0;
  await fn();
  n++;
  console.log(`  ✓ ${name}`);
};

function insertedSystem(): Record<string, unknown> {
  const insert = calls.find((c) => /INSERT INTO system_stats/.test(c.text));
  assert.ok(insert, "the actual ingest route inserts a system row");
  const match = insert.text.match(/INSERT INTO system_stats\s*\(([^)]+)\)\s*VALUES\s*\(([^)]+)\)/);
  assert.ok(match, "system INSERT uses named columns and bound values");
  const columns = match[1].split(",").map((c) => c.trim());
  const placeholders = match[2].split(",").map((p) => p.trim());
  assert.equal(columns.length, 19);
  assert.equal(insert.params.length, columns.length);
  assert.deepEqual(placeholders, columns.map((_, i) => `$${i + 1}`));
  return Object.fromEntries(columns.map((column, i) => [column, insert.params[i]]));
}

async function ingest(system: Record<string, unknown>) {
  process.env.INGEST_TOKEN = "test-ingest-token";
  return POST(new Request("https://mirror.test/api/ingest", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer test-ingest-token" },
    body: JSON.stringify({ ts: TS + 30, pumps: [{ id: "pump1", online: true }], system }),
  }));
}

async function main() {
  await t("unrelated database errors propagate from either read without schema writes or retries", async () => {
    const failure = pgError("08006");
    respond = async () => { throw failure; };
    await assert.rejects(latestSystemStat(), (err) => err === failure);
    await assert.rejects(recentSystemStats(24), (err) => err === failure);
    assert.equal(calls.length, 2);
    assert.ok(calls.every(systemRead));
  });

  await t("failed schema setup propagates and leaves the next attempt retryable", async () => {
    const failure = pgError("55P03");
    respond = async () => { throw failure; };
    await assert.rejects(ensureSystemSchema(), (err) => err === failure);
    assert.equal(calls.length, 1);
    assert.match(calls[0].text, /CREATE TABLE IF NOT EXISTS system_stats/);
  });

  await t("both reads recover missing Wi-Fi columns before ingest, sharing one schema setup", async () => {
    let ready = false;
    const row = { ts: TS, uptime_s: 86400, wifi_signal_dbm: -79, wifi_link_quality: 43,
      wifi_bssid: "aa:bb:cc:dd:ee:ff", wifi_freq_mhz: 2437, wifi_bssid_changes: 2 };
    respond = async (call) => {
      if (systemRead(call)) {
        if (!ready) throw pgError("42703");
        return { rows: [row], rowCount: 1 };
      }
      if (/CREATE INDEX IF NOT EXISTS idx_system_stats_ts/.test(call.text)) ready = true;
      return empty();
    };
    const [latest, recent] = await Promise.all([latestSystemStat(), recentSystemStats(24)]);
    assert.deepEqual(latest, row);
    assert.deepEqual(recent, [row]);
    const reads = calls.filter(systemRead);
    assert.equal(reads.length, 4, "each read tries once and retries after schema setup");
    for (const read of reads) {
      for (const column of WIFI_COLUMNS) assert.ok(read.text.includes(column));
    }
    assert.equal(schemaCalls().length, 7, "one CREATE, five additive ALTERs, one index");
    assert.equal(calls.filter((c) => /ALTER TABLE system_stats/.test(c.text)).length, 5);
  });

  await t("concurrent and subsequent schema ensures reuse the completed setup", async () => {
    respond = async () => empty();
    await Promise.all([ensureSystemSchema(), ensureSystemSchema(), ensureSystemSchema()]);
    await ensureSystemSchema();
    assert.equal(calls.length, 0, "warm ingests make no recurring schema round-trips");
  });

  await t("missing-table errors also retry once, and empty results keep their public shape", async () => {
    let attempts = 0;
    respond = async () => {
      if (++attempts % 2 === 1) throw pgError("42P01");
      return empty();
    };
    assert.equal(await latestSystemStat(), null);
    assert.deepEqual(await recentSystemStats(1), []);
    assert.equal(calls.length, 4);
    assert.ok(calls.every(systemRead));
  });

  await t("a failed retry propagates instead of looping on a missing column", async () => {
    const failure = pgError("42703");
    respond = async () => { throw failure; };
    await assert.rejects(latestSystemStat(), (err) => err === failure);
    assert.equal(calls.length, 2);
  });

  await t("the real ingest route binds all 19 system fields to the matching named columns", async () => {
    respond = async () => empty();
    const res = await ingest({
      ts: TS, cpu_pct: 12.5, load1: 0.4, load5: 0.3, load15: 0.2, ncpu: 4,
      mem_used_pct: 55, mem_total_mb: 3794, mem_avail_mb: 1700, disk_used_pct: 31,
      disk_free_gb: 20.1, disk_total_gb: "29.5", cpu_temp_c: 43.2, uptime_s: 86400,
      wifi_signal_dbm: -79, wifi_link_quality: "43", wifi_bssid: "  aa:bb:cc:dd:ee:ff  ",
      wifi_freq_mhz: "2437", wifi_bssid_changes: 2,
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).system, true);
    assert.deepEqual(insertedSystem(), {
      ts: TS, cpu_pct: 12.5, load1: 0.4, load5: 0.3, load15: 0.2, ncpu: 4,
      mem_used_pct: 55, mem_total_mb: 3794, mem_avail_mb: 1700, disk_used_pct: 31,
      disk_free_gb: 20.1, disk_total_gb: 29.5, cpu_temp_c: 43.2, uptime_s: 86400,
      wifi_signal_dbm: -79, wifi_link_quality: 43, wifi_bssid: "aa:bb:cc:dd:ee:ff",
      wifi_freq_mhz: 2437, wifi_bssid_changes: 2,
    });
    assert.ok(!schemaCalls().some((c) => /system_stats/.test(c.text)), "ingest reuses schema setup");
  });

  await t("fractional and overflowing Wi-Fi values insert as NULL while preserving the uptime row", async () => {
    for (const invalid of [-79.5, "43.5", 2_147_483_648, "-2147483649"]) {
      calls.length = 0;
      respond = async (call) => {
        if (/INSERT INTO system_stats/.test(call.text)) {
          const row = insertedSystem();
          for (const column of WIFI_COLUMNS.filter((c) => c !== "wifi_bssid")) {
            const value = row[column];
            if (value !== null && (typeof value !== "number" || !Number.isInteger(value)
              || value < -2_147_483_648 || value > 2_147_483_647)) throw pgError("22P02");
          }
        }
        return empty();
      };
      const res = await ingest({ ts: TS, uptime_s: 86400, wifi_signal_dbm: invalid,
        wifi_link_quality: invalid, wifi_freq_mhz: invalid, wifi_bssid_changes: invalid });
      assert.equal(res.status, 200);
      assert.equal((await res.json()).system, true);
      const row = insertedSystem();
      assert.equal(row.uptime_s, 86400);
      for (const column of WIFI_COLUMNS) assert.equal(row[column], null);
    }
  });

  console.log(`system-ingest: ${n} passed`);
}

main().catch((err) => { console.error(err); process.exitCode = 1; }).finally(() => {
  if (savedPool === undefined) delete globals._a2wPool;
  else globals._a2wPool = savedPool;
  if (savedToken === undefined) delete process.env.INGEST_TOKEN;
  else process.env.INGEST_TOKEN = savedToken;
});
