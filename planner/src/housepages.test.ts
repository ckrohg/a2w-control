/**
 * @purpose The four house pages survive a delivery failure (housepages.ts): a page nobody heard goes out again while the
 * condition holds, a condition that clears first owes no all-clear, and an all-clear nobody heard goes out again too.
 * Plus the R02 daily watch (owner 2026-11-04): 2 occurrences → nothing; 3 → one attention email; 5 → still one that day;
 * a code held across polls (or re-logged by a bridge restart) counts once; pump2 counts on its own; the next day resets
 * and emails again; an email nobody heard goes out again.
 */
import assert from "node:assert/strict";
import { HousePages, faultOccurrences, type FaultEdge } from "./housepages";
import { Latches, acknowledged, type LatchStore, type Tier } from "./alertpolicy";
import type { HubState } from "./hub";
import type { SlxReading } from "./store";

let now = Date.parse("2027-01-15T08:00:00Z");
Date.now = () => now;
const CYCLE = 5 * 60_000;

type Note = { title: string; body: string; tier: Tier; resolved: boolean; key?: string; facts?: [string, string][] };

function rig() {
  /** the 6bb push and the email; ntfy.sh always answers 200 here, as it does for a topic nobody subscribes to */
  const channels = { up: true, refuse: (_key?: string) => false, hung: null as Promise<void> | null, latchWriteFails: false, latchReadFails: false, throws: false };
  const rows = new Map<string, { tier: string; notifiedAt: Date }>();
  const latchStore: LatchStore = {
    getNotifyLatch: async (k) => rows.get(k) ?? null,
    upsertNotifyLatch: async (k, tier) => { if (channels.latchWriteFails) throw new Error("db blip"); rows.set(k, { tier, notifiedAt: new Date(now) }); },
    deleteNotifyLatch: async (k) => { const r = rows.get(k); rows.delete(k); return r ? { tier: r.tier } : null; },
  };
  const latches = new Latches(latchStore, () => {});
  const heard: Note[] = [];    // reached the owner
  const tried: Note[] = [];    // went to an owner channel, heard or not
  const logged: Note[] = [];   // record tier: nobody's phone
  // the order of index.ts ntfyDelivered: which tier applies, the channels, then the latch for a page someone heard
  const send = async (title: string, body: string, _p: string, o: any): Promise<boolean> => {
    let tier: Tier = o.tier;
    if (o.key && o.resolved) tier = (await latches.release(o.key, o.tier, o.heard)) ?? "record";
    else if (o.key && o.tier !== "record" && !(await latches.due(o.key))) tier = "record";
    const note: Note = { title, body, tier, resolved: !!o.resolved, key: o.key, facts: o.facts };
    if (tier === "record") { logged.push(note); return true; }
    tried.push(note);
    await channels.hung;
    if (channels.throws) throw new Error("send blew up");
    if (!acknowledged({ ownerConfigured: true, ownerAcked: channels.up && !channels.refuse(o.key), ntfyConfigured: true, ntfyAcked: true })) return false;
    heard.push(note);
    if (o.key && !o.resolved) await latches.record(o.key, tier);
    return true;
  };
  const episodes = { opened: 0, closed: 0 };
  const store = {
    openUnservedEpisode: async () => { episodes.opened++; },
    closeUnservedEpisode: async () => { episodes.closed++; },
    // HousePages' own adoption read; the send path's latch reads above are unaffected
    getNotifyLatch: async (k: string) => { if (channels.latchReadFails) throw new Error("db down"); return latchStore.getNotifyLatch(k); },
  } as any;
  const fresh = () => new HousePages({ send, store, stageMap: { 1: "pump1", 2: "pump2" }, dhwFloorF: 116 });
  let pages = fresh();
  const slx = (o: Partial<SlxReading> = {}) => ({ tankF: 118, tankTargetF: 125, outdoorF: 30, stagesCalled: [true, false], ...o }) as SlxReading;
  const hub = (state = "idle") => ({
    pi_connected: true, ts: now / 1000,
    pumps: [{ id: "pump1", name: "Heat Pump 1", online: true, state }, { id: "pump2", name: "Heat Pump 2", online: true, state: "idle" }],
  }) as unknown as HubState;
  // one poll, then everything it asked for has gone out; the "hung channel" block below is the case where it hasn't
  const cycles = async (n: number, f: () => Promise<void>) => { for (let i = 0; i < n; i++) { now += CYCLE; await f(); await pages.settled(); } };
  return {
    get pages() { return pages; }, redeploy: () => { pages = fresh(); }, heard, tried, logged, channels, rows, episodes, slx, hub, cycles,
    // one poll, in pollOnce's order (unserved before DHW)
    noPumpRunning: (n = 1, tankF = 118) => cycles(n, async () => { await pages.unservedCall(slx({ tankF }), hub(), true); await pages.dhwShortfall(slx({ tankF })); }),
    callEnded: (n = 1) => cycles(n, () => pages.unservedCall(slx({ stagesCalled: [false, false] }), null, false)),
    pumpRunning: (n = 1) => cycles(n, () => pages.unservedCall(slx(), hub("heating"), true)),
    tankCold: (n = 1) => cycles(n, () => pages.dhwShortfall(slx({ tankF: 108 }))),
    tankBack: (n = 1) => cycles(n, () => pages.dhwShortfall(slx({ tankF: 118 }))),
    freezing: (n = 1) => cycles(n, () => pages.freezeRisk(slx({ outdoorF: 2, tankF: 100 }))),
    backInRange: (n = 1) => cycles(n, () => pages.freezeRisk(slx({ outdoorF: 20, tankF: 118 }))),
    piDown: (n = 1, outdoorF = 20) => cycles(n, () => pages.piLink(false, outdoorF)),
    piBack: (n = 1) => cycles(n, () => pages.piLink(true, 20)),
  };
}
type Rig = ReturnType<typeof rig>;
const titled = (notes: Note[], re: RegExp) => notes.filter((n) => re.test(n.title));
const allClears = (r: Rig) => r.heard.filter((n) => n.resolved);
const NO_HEAT_POLLS = 9, DHW_POLLS = 12, PI_PAGE_CYCLES = 25; // 2 h below 32 °F: the first read only starts the clock

let finished = false;
process.on("exit", () => { if (!finished) { console.error("housepages.test.ts: stopped early, a test awaited a send that never finished"); process.exitCode = 1; } });

(async () => {
  // ── "no heat" ────────────────────────────────────────────────────────────────────────────────────────────────
  {
    // fails on every channel: sent again each cycle with that cycle's numbers until someone hears it, then never again
    const r = rig();
    r.channels.up = false;
    await r.noPumpRunning(NO_HEAT_POLLS - 1);
    assert.equal(r.tried.length, 0, "not before 45 min");
    await r.noPumpRunning();
    assert.equal(r.tried.length, 1);
    await r.noPumpRunning(2);
    assert.equal(r.tried.length, 3, "sent again every cycle");
    assert.deepEqual(r.pages.allIdle(), { alerted: true, heard: false, streak: 11 }, "/health tells an open page from a heard one");
    assert.equal(r.heard.length, 0);
    assert.equal(r.rows.has("no-heat"), false, "unheard: no latch");
    r.channels.up = true;
    await r.noPumpRunning();
    assert.equal(titled(r.heard, /NO pump/).length, 1);
    assert.match(r.heard[0].body, /~60 min/, "this cycle's numbers, not the first attempt's");
    assert.ok(r.heard[0].facts?.some(([k, v]) => k === "No heat for" && v === "60 min"));
    assert.equal(r.rows.get("no-heat")?.tier, "page");
    await r.noPumpRunning(3);
    assert.equal(titled(r.tried, /NO pump/).length, 4, "heard: never sent again");
    assert.equal(r.episodes.opened, 1, "one incident, one episode row, however many sends it took");
    await r.callEnded();
    assert.equal(r.episodes.closed, 1);
    assert.equal(allClears(r).length, 1);
    assert.equal(allClears(r)[0].key, "no-heat");
    assert.equal(allClears(r)[0].tier, "page");
    await r.callEnded(2);
    assert.equal(allClears(r).length, 1, "once");
  }
  {
    // heat came back before anyone heard: no all-clear, but the episode still closes, on either clear path
    for (const clears of ["callEnded", "pumpRunning"] as const) {
      const r = rig();
      r.channels.up = false;
      await r.noPumpRunning(NO_HEAT_POLLS + 1);
      const attempts = r.tried.length;
      r.channels.up = true;
      await r[clears]();
      assert.equal(r.tried.length, attempts, `${clears}: no all-clear for a page never received`);
      assert.equal(r.episodes.closed, 1, `${clears}: the episode closes anyway`);
      assert.equal(r.logged.length, 0, `${clears}: not even a record line, nothing was sent`);
      assert.equal(r.pages.allIdle().alerted, false);
      // and a later incident starts over: its own 45 min, its own episode
      await r.noPumpRunning(NO_HEAT_POLLS - 1);
      assert.equal(r.heard.length, 0);
      await r.noPumpRunning();
      assert.equal(titled(r.heard, /NO pump/).length, 1);
      assert.equal(r.episodes.opened, 2);
    }
  }
  {
    // a person switched the pump off: the condition no longer holds, so the retries stop
    const r = rig();
    r.channels.up = false;
    await r.noPumpRunning(NO_HEAT_POLLS);
    const stopped = r.hub();
    Object.assign(stopped.pumps[0], { online: false, state: "offline", deliberate_stop: { circuit: "Air-Water 1", since: now / 1000 } });
    const attempts = r.tried.length;
    await r.cycles(2, () => r.pages.unservedCall(r.slx(), stopped, true));
    assert.equal(r.tried.length, attempts, "a pump a person switched off is not a page");
  }
  {
    // a hub read that failed can't judge: nothing sent, nothing cleared
    const r = rig();
    r.channels.up = false;
    await r.noPumpRunning(NO_HEAT_POLLS);
    const attempts = r.tried.length;
    await r.cycles(1, () => r.pages.unservedCall(r.slx(), null, true));
    assert.equal(r.tried.length, attempts);
    assert.equal(r.pages.allIdle().alerted, true);
  }
  {
    // the all-clear fails: sent again each cycle until heard, with the second clear path's words if that is what holds
    const r = rig();
    await r.noPumpRunning(NO_HEAT_POLLS);
    r.channels.up = false;
    await r.callEnded(2);
    assert.equal(titled(r.tried, /cleared/).length, 2, "sent again");
    assert.equal(r.episodes.closed, 1, "the episode closes once");
    r.channels.up = true;
    await r.pumpRunning();
    assert.equal(allClears(r).length, 1);
    assert.match(allClears(r)[0].body, /running against the call/);
    assert.equal(allClears(r)[0].tier, "page", "at the page's tier, with its latch long gone");
    await r.callEnded(2);
    assert.equal(titled(r.tried, /cleared/).length, 3, "heard: once");
  }

  // ── tank cold ────────────────────────────────────────────────────────────────────────────────────────────────
  {
    const r = rig();
    r.channels.up = false;
    await r.tankCold(DHW_POLLS - 1);
    assert.equal(r.tried.length, 0, "not before 60 min");
    await r.tankCold(3);
    assert.equal(r.tried.length, 3, "sent again every cycle");
    r.channels.up = true;
    await r.tankCold();
    assert.equal(r.heard.length, 1);
    assert.match(r.heard[0].body, /~75 min/, "this cycle's numbers");
    // the minutes count polls below 113 °F (housealarms.ts DHW_SHORTFALL_F), so the text names 113, not the DHW-ready floor
    assert.match(r.heard[0].body, /^Buffer 108°F, below 113°F for ~75 min \(the DHW-ready floor is 116°F\)/);
    assert.ok(r.heard[0].facts?.some(([k, v]) => k === "Below 113 °F for" && v === "75 min"));
    assert.ok(r.heard[0].facts?.some(([k, v]) => k === "Tank" && v === "108 °F"), "the tank reading alone: it was not 108 °F for 75 min");
    await r.tankCold(2);
    assert.equal(r.tried.length, 4, "heard: never sent again");
    await r.tankBack();
    assert.equal(allClears(r).length, 1);
    assert.equal(allClears(r)[0].key, "dhw-shortfall");
  }
  {
    const r = rig();
    r.channels.up = false;
    await r.tankCold(DHW_POLLS + 1);
    r.channels.up = true;
    await r.tankBack(2);
    assert.equal(r.heard.length, 0, "no all-clear for a page never received");
    assert.equal(r.logged.length, 0);
  }
  {
    const r = rig();
    await r.tankCold(DHW_POLLS);
    r.channels.up = false;
    await r.tankBack(2);
    r.channels.up = true;
    await r.tankBack(2);
    assert.equal(allClears(r).length, 1, "a failed all-clear goes out again, once heard never again");
    assert.equal(allClears(r)[0].tier, "page");
  }

  // ── tank cold while "no heat" is open: one incident, one page ──────────────────────────────────────────────────
  {
    // "no heat" heard: the cold tank is its symptom
    const r = rig();
    await r.noPumpRunning(DHW_POLLS, 108);
    assert.equal(titled(r.tried, /DHW/).length, 0, "no second page");
    assert.equal(titled(r.logged, /DHW/).length, 1, "the record line, once");
    await r.noPumpRunning(2, 108);
    assert.equal(titled(r.logged, /DHW/).length, 1);
    await r.tankBack();
    assert.equal(allClears(r).length, 0, "and no all-clear for a page that never went out");
  }
  {
    // "no heat" heard by nobody: it does NOT silence the cold tank. Before, the flag read "open" and neither was heard
    const r = rig();
    r.channels.up = false;
    await r.noPumpRunning(DHW_POLLS, 108);
    assert.equal(titled(r.tried, /DHW/).length, 1, "tried at page tier: nothing else has reached the owner");
    assert.equal(titled(r.logged, /DHW/).length, 0);
    // channels back: "no heat" goes first in the poll, so the owner gets the one page
    r.channels.up = true;
    await r.noPumpRunning(1, 108);
    assert.equal(titled(r.heard, /NO pump/).length, 1);
    assert.equal(titled(r.heard, /DHW/).length, 0, "one incident, one page");
    assert.equal(titled(r.logged, /DHW/).length, 1, "the unheard page became the record line");
  }
  {
    // "no heat" still can't get through but the cold-tank page can: hear it, then hear the incident
    const r = rig();
    r.channels.refuse = (key) => key === "no-heat";
    await r.noPumpRunning(DHW_POLLS, 108);
    assert.equal(titled(r.heard, /DHW/).length, 1);
    assert.equal(titled(r.heard, /DHW/)[0].tier, "page");
    r.channels.refuse = () => false;
    await r.noPumpRunning(1, 108);
    assert.equal(titled(r.heard, /NO pump/).length, 1);
  }
  {
    // the switch reads the page, not the leftover state: with "no heat" over and its all-clear still failing, a tank
    // that goes cold is its own incident
    const r = rig();
    await r.noPumpRunning(NO_HEAT_POLLS);
    r.channels.up = false;
    await r.callEnded();
    r.channels.up = true;
    r.channels.refuse = (key) => key === "no-heat";
    await r.tankCold(DHW_POLLS);
    assert.equal(titled(r.heard, /DHW/).length, 1);
  }

  // ── freeze risk ──────────────────────────────────────────────────────────────────────────────────────────────
  {
    const r = rig();
    r.channels.up = false;
    await r.freezing(3);
    assert.equal(r.tried.length, 3, "sent again every cycle");
    r.channels.up = true;
    await r.cycles(1, () => r.pages.freezeRisk(r.slx({ outdoorF: 1, tankF: 99 })));
    assert.equal(r.heard.length, 1);
    assert.match(r.heard[0].body, /Outdoor 1°F with the buffer only 99°F/, "this cycle's numbers");
    await r.freezing(2);
    assert.equal(r.tried.length, 4, "heard: never sent again");
    await r.backInRange();
    assert.equal(allClears(r).length, 1);
    assert.equal(allClears(r)[0].key, "freeze-risk");
  }
  {
    const r = rig();
    r.channels.up = false;
    await r.freezing(2);
    r.channels.up = true;
    await r.backInRange(2);
    assert.equal(r.heard.length, 0, "no all-clear for a page never received");
  }
  {
    const r = rig();
    await r.freezing();
    r.channels.up = false;
    await r.backInRange(2);
    assert.equal(r.heard.length, 1, "the phone still shows it");
    assert.equal(r.rows.has("freeze-risk"), false, "no latch left to swallow the next page");
    r.channels.up = true;
    await r.backInRange(2);
    assert.equal(allClears(r).length, 1, "a failed all-clear goes out again, once heard never again");
    assert.equal(allClears(r)[0].tier, "page");
  }
  {
    // it comes back while the all-clear is failing: that is a page again, which replaces the old alert
    const r = rig();
    await r.freezing();
    r.channels.up = false;
    await r.backInRange();
    r.channels.up = true;
    await r.freezing(2);
    assert.equal(titled(r.heard, /Freeze-risk advisory/).length, 2);
    await r.backInRange(2);
    assert.equal(allClears(r).length, 1);
  }
  {
    // ...and if that page fails too, the phone still shows the first one, so the all-clear stays owed
    const r = rig();
    await r.freezing();
    r.channels.up = false;
    await r.backInRange();
    await r.freezing();
    await r.backInRange();
    r.channels.up = true;
    await r.backInRange();
    assert.equal(allClears(r).length, 1);
    assert.equal(allClears(r)[0].tier, "page");
  }
  {
    // no outdoor or tank reading can't judge: neither side runs
    const r = rig();
    r.channels.up = false;
    await r.freezing();
    await r.cycles(1, () => r.pages.freezeRisk(r.slx({ outdoorF: null })));
    assert.equal(r.tried.length, 1);
  }
  {
    // outdoor hovering 5 ↔ 6 °F on a design-cold night: one page, no all-clear inside the hysteresis band
    const r = rig();
    for (const outdoorF of [5, 6, 5, 6, 5]) await r.cycles(1, () => r.pages.freezeRisk(r.slx({ outdoorF, tankF: 100 })));
    assert.equal(titled(r.heard, /Freeze-risk advisory/).length, 1, "paged once");
    assert.equal(allClears(r).length, 0, "no all-clear while it hovers");
    await r.cycles(1, () => r.pages.freezeRisk(r.slx({ outdoorF: 6, tankF: 108 })));
    assert.equal(allClears(r).length, 0, "a 108 °F tank is still inside the band");
    await r.cycles(1, () => r.pages.freezeRisk(r.slx({ outdoorF: 9, tankF: 100 })));
    assert.equal(allClears(r).length, 1, "past 8 °F out it clears");
  }

  // ── Pi unreachable ───────────────────────────────────────────────────────────────────────────────────────────
  {
    const r = rig();
    r.channels.up = false;
    await r.piDown(PI_PAGE_CYCLES - 1);
    assert.equal(r.tried.length, 0, "not before 2 h");
    assert.equal(titled(r.logged, /Pi disconnected/).length, 1, "the record line at 10 min, once");
    await r.piDown(3);
    assert.equal(r.tried.length, 3, "sent again every cycle");
    r.channels.up = true;
    await r.piDown();
    assert.equal(r.heard.length, 1);
    assert.match(r.heard[0].body, /~2\.3 h/, "this cycle's numbers");
    await r.piDown(2);
    assert.equal(r.tried.length, 4, "heard: never sent again");
    await r.piBack();
    assert.equal(allClears(r).length, 1);
    assert.equal(allClears(r)[0].key, "pi-unreachable");
    assert.equal(allClears(r)[0].tier, "page");
    await r.piBack(2);
    assert.equal(allClears(r).length, 1, "once");
  }
  {
    // back before anyone heard: the record line of the 10-min alert, no all-clear
    const r = rig();
    r.channels.up = false;
    await r.piDown(PI_PAGE_CYCLES + 1);
    const attempts = r.tried.length;
    r.channels.up = true;
    await r.piBack(2);
    assert.equal(r.tried.length, attempts, "no all-clear for a page never received");
    assert.equal(titled(r.logged, /Pi reconnected/).length, 1);
    assert.equal(titled(r.logged, /Pi reconnected/)[0].key, undefined, "not the page's all-clear");
  }
  {
    // a short dropout never pages and never leaves anything owed
    const r = rig();
    await r.piDown(4);
    await r.piBack(2);
    assert.equal(r.tried.length, 0);
    assert.equal(titled(r.logged, /Pi reconnected/).length, 1);
  }
  {
    // the all-clear fails: sent again though the 10-min edge has reset, and never doubled by the record line
    const r = rig();
    await r.piDown(PI_PAGE_CYCLES);
    r.channels.up = false;
    await r.piBack(2);
    assert.equal(titled(r.tried, /Pi reconnected/).length, 2, "sent again");
    assert.equal(titled(r.logged, /Pi reconnected/).length, 0);
    r.channels.up = true;
    await r.piBack(2);
    assert.equal(allClears(r).length, 1);
    assert.equal(allClears(r)[0].tier, "page");
  }

  // ── a heard page whose latch write failed: the owner still gets the all-clear ─────────────────────────────────────
  {
    const r = rig();
    r.channels.latchWriteFails = true;
    await r.freezing();
    assert.equal(r.heard.length, 1);
    assert.equal(r.rows.has("freeze-risk"), false, "the DB blip: no latch");
    r.channels.latchWriteFails = false;
    await r.backInRange();
    assert.equal(allClears(r).length, 1, "the page was heard, so the all-clear is due without a latch");
    assert.equal(allClears(r)[0].tier, "page");
  }

  // ── a thaw doesn't put a page nobody heard back to sleep ──────────────────────────────────────────────────────
  {
    const r = rig();
    r.channels.up = false;
    await r.piDown(PI_PAGE_CYCLES, 25);
    assert.equal(r.tried.length, 1, "due at 2 h, it is 25 °F");
    await r.piDown(2, 33);
    assert.equal(r.tried.length, 3, "still sent every cycle above 32 °F");
    r.channels.up = true;
    await r.piDown(1, 33);
    assert.equal(r.heard.length, 1);
    await r.piBack();
    // and the next outage starts over, at that outage's threshold
    await r.piDown(PI_PAGE_CYCLES, 33);
    assert.equal(titled(r.tried, /Pi unreachable/).length, 4, "above 32 °F a new outage waits for 12 h");
  }

  // ── a channel that hangs never holds the poll ─────────────────────────────────────────────────────────────────
  const prompt = async (what: string, p: Promise<unknown>) => {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} waited on a send`)), 500); });
    await Promise.race([p, late]).finally(() => clearTimeout(timer));
  };
  const hang = (r: Rig) => { let release = () => {}; r.channels.hung = new Promise<void>((res) => { release = res; }); return () => { r.channels.hung = null; release(); }; };
  {
    const r = rig();
    await r.noPumpRunning(NO_HEAT_POLLS - 1, 118);
    await r.piDown(PI_PAGE_CYCLES - 1, 2);                                    // the next read makes the Pi page due
    const free = hang(r);
    const s = r.slx({ tankF: 100, outdoorF: 2 });
    for (let i = 0; i < 16; i++) {
      now += CYCLE;
      await prompt("no heat", r.pages.unservedCall(s, r.hub(), true));
      await prompt("tank cold", r.pages.dhwShortfall(s));
      await prompt("freeze risk", r.pages.freezeRisk(s));
      await prompt("Pi unreachable", r.pages.piLink(false, 2));
    }
    assert.equal(r.tried.length, 1, "one send on the wire, the rest wait in line");
    free();
    await r.pages.settled();
    assert.equal(titled(r.heard, /NO pump/).length, 1, "one page, not one per cycle it waited");
    assert.match(titled(r.heard, /NO pump/)[0].body, /~45 min/, "the send on the wire keeps its numbers");
    assert.equal(titled(r.heard, /Freeze-risk/).length, 1);
    assert.equal(titled(r.heard, /Pi unreachable/).length, 1);
    assert.equal(titled(r.logged, /DHW/).length, 1, "behind \"no heat\" in line, so it saw that page heard: one incident, one page");
    assert.equal(titled(r.heard, /DHW/).length, 0);
    assert.equal(titled(r.logged, /NO pump|Freeze-risk/).length, 0, "nothing queued behind a heard page went out as a re-fire");
  }
  {
    // the page still in line takes the newest cycle's numbers
    const r = rig();
    await r.tankCold(DHW_POLLS - 1);
    const free = hang(r);
    await prompt("tank cold", r.pages.dhwShortfall(r.slx({ tankF: 108 })));   // on the wire
    for (const [outdoorF, tankF] of [[2, 100], [4, 101], [1, 99]]) await prompt("freeze risk", r.pages.freezeRisk(r.slx({ outdoorF, tankF })));
    free();
    await r.pages.settled();
    assert.equal(titled(r.tried, /advisory/).length, 1, "three cycles in line, one send");
    assert.match(titled(r.heard, /advisory/)[0].body, /Outdoor 1°F with the buffer only 99°F/);
  }
  {
    // it clears while its page is on the wire: nothing else goes out until the next cycle, which owes the all-clear
    const r = rig();
    const free = hang(r);
    await prompt("freeze risk", r.pages.freezeRisk(r.slx({ outdoorF: 2, tankF: 100 })));
    await prompt("freeze risk", r.pages.freezeRisk(r.slx({ outdoorF: 20, tankF: 118 })));
    free();
    await r.pages.settled();
    assert.equal(r.heard.length, 1);
    assert.equal(allClears(r).length, 0);
    await r.backInRange();
    assert.equal(allClears(r).length, 1);
  }
  {
    // it comes back while the all-clear is on the wire: the next cycle pages again
    const r = rig();
    await r.freezing();
    const free = hang(r);
    await prompt("freeze risk", r.pages.freezeRisk(r.slx({ outdoorF: 20, tankF: 118 })));
    await prompt("freeze risk", r.pages.freezeRisk(r.slx({ outdoorF: 2, tankF: 100 })));
    free();
    await r.pages.settled();
    assert.equal(allClears(r).length, 1);
    await r.freezing();
    assert.equal(titled(r.heard, /advisory/).length, 2);
  }

  {
    // a send that throws costs that attempt, not the queue, and never reaches the poll
    const r = rig();
    r.channels.throws = true;
    await r.freezing();
    await r.piDown();
    r.channels.throws = false;
    await r.freezing();
    assert.equal(titled(r.heard, /advisory/).length, 1, "the next cycle's send still runs");
  }

  // ── what #251 and the latch already gave: unchanged ───────────────────────────────────────────────────────────
  {
    // a redeploy adopts a heard page from its latch: no re-page, reads as heard, and its all-clear still goes
    const r = rig();
    await r.freezing();
    r.redeploy();
    await r.freezing(2);
    assert.equal(r.tried.length, 1, "no re-page");
    assert.equal(r.heard.length, 1);
    assert.equal(titled(r.logged, /Freeze-risk advisory/).length, 0, "adopted as heard: not even a suppressed re-fire");
    await r.backInRange();
    assert.equal(allClears(r).length, 1);
    assert.equal(allClears(r)[0].tier, "page");
  }
  {
    // a redeploy while a page is unheard loses nothing: no latch, so it fires again when the condition has held again
    const r = rig();
    r.channels.up = false;
    await r.freezing();
    r.redeploy();
    r.channels.up = true;
    await r.freezing();
    assert.equal(r.heard.length, 1);
  }
  {
    // a redeploy INSIDE the hysteresis band (6 °F / 100 °F): the new process adopts the heard page from its latch, so the
    // clear still sends the all-clear and releases the latch, and a real freeze ~17 h later pages again
    const r = rig();
    await r.freezing();
    assert.equal(r.rows.get("freeze-risk")?.tier, "page");
    r.redeploy();
    const inBand = () => r.pages.freezeRisk(r.slx({ outdoorF: 6, tankF: 100 }));
    await r.cycles(3, inBand);
    assert.equal(r.tried.length, 1, "inside the band after a restart: no re-page");
    assert.equal(allClears(r).length, 0, "inside the band: no all-clear");
    await r.backInRange();
    assert.equal(allClears(r).length, 1, "the clear after a restart still sends the all-clear");
    assert.equal(allClears(r)[0].tier, "page");
    assert.equal(r.rows.has("freeze-risk"), false, "and releases the latch");
    await r.backInRange(2);
    assert.equal(allClears(r).length, 1, "once");
    now += 17 * 3_600_000;
    await r.freezing();
    assert.equal(titled(r.heard, /Freeze-risk advisory/).length, 2, "a real freeze 17 h later pages again");
    assert.equal(titled(r.logged, /Freeze-risk advisory/).length, 0, "not swallowed as a duplicate");
  }
  {
    // an incident older than the 24 h latch window, then a redeploy inside the band: the old latch is adopted as OWED
    // but unheard, so the freeze that still holds pages once more and the clear still sends the all-clear
    const r = rig();
    await r.freezing();
    now += 30 * 3_600_000;
    r.redeploy();
    // the first poll after the restart has no reading: adoption happens, nothing is sent (#324 review)
    await r.pages.freezeRisk(r.slx({ outdoorF: null as unknown as number }));
    assert.equal(titled(r.heard, /Freeze-risk advisory/).length, 1, "a null first reading sends nothing");
    const inBand = () => r.pages.freezeRisk(r.slx({ outdoorF: 6, tankF: 100 }));
    await r.cycles(3, inBand);
    assert.equal(allClears(r).length, 0, "inside the band: no all-clear");
    assert.equal(titled(r.heard, /Freeze-risk advisory/).length, 2, "past the 24 h window a freeze that still holds pages once more");
    await r.backInRange();
    assert.equal(allClears(r).length, 1, "a 30 h incident's clear after a restart still sends the all-clear");
    assert.equal(allClears(r)[0].tier, "page");
    assert.equal(r.rows.has("freeze-risk"), false, "and releases the latch");
  }
  {
    // the adoption read fails on the first poll after a redeploy: the next poll reads it again and adopts the heard
    // page, so the clear still sends the all-clear
    const r = rig();
    await r.freezing();
    r.redeploy();
    r.channels.latchReadFails = true;
    const inBand = () => r.pages.freezeRisk(r.slx({ outdoorF: 6, tankF: 100 }));
    await r.cycles(1, inBand);
    r.channels.latchReadFails = false;
    await r.cycles(2, inBand);
    assert.equal(r.tried.length, 1, "no re-page");
    await r.backInRange();
    assert.equal(allClears(r).length, 1, "the latch read retried after the DB recovered: the all-clear still goes");
    assert.equal(allClears(r)[0].tier, "page");
    assert.equal(r.rows.has("freeze-risk"), false, "and releases the latch");
  }

  {
    // a stale latch: an old page whose release failed (row left behind), then a restart during a NEW freeze. It is
    // adopted as owed, not heard, so the new freeze still pages (owner, 2026-11-23: never lose the page)
    const r = rig();
    r.rows.set("freeze-risk", { tier: "page", notifiedAt: new Date(now - 3 * 86_400_000) });
    r.redeploy();
    await r.freezing();
    assert.equal(titled(r.heard, /Freeze-risk advisory/).length, 1, "the new freeze pages despite the stale latch");
    await r.backInRange();
    assert.equal(allClears(r).length, 1, "and its clear sends the all-clear");
    assert.equal(r.rows.has("freeze-risk"), false, "and releases the latch");
  }
  {
    // the same stale latch, restart in normal weather: one all-clear, then the row is gone (harmless, and it stops a
    // later freeze being swallowed)
    const r = rig();
    r.rows.set("freeze-risk", { tier: "page", notifiedAt: new Date(now - 3 * 86_400_000) });
    r.redeploy();
    await r.backInRange();
    assert.equal(titled(r.heard, /Freeze-risk advisory/).length, 0, "no page in normal weather");
    assert.equal(allClears(r).length, 1, "one all-clear for the stale latch");
    assert.equal(r.rows.has("freeze-risk"), false, "and the latch is released");
  }

  // ── the outage feed's silence: one email, not a page; an email nobody got goes again ──────────
  {
    const r = rig();
    const silent = { hours: 2.1, why: "the outage feed has not answered for 126 min; assuming the grid", failure: "it refused the planner's key (HTTP 401)" };
    r.channels.up = false;
    await r.cycles(2, async () => r.pages.outageFeed(silent));
    assert.equal(r.heard.length, 0);
    assert.equal(r.tried.length, 2, "nobody got it: it goes out again");
    r.channels.up = true;
    await r.cycles(3, async () => r.pages.outageFeed({ ...silent, hours: 2.6 }));
    assert.equal(r.heard.length, 1, "once per silence");
    const n = r.heard[0];
    assert.equal(n.tier, "attention", "an email: nothing is wrong with the house");
    assert.equal(n.key, "outage-feed-silent");
    assert.match(n.body, /refused the planner's key/);
    assert.match(n.body, /~2\.6 h/, "the newest numbers");
    await r.cycles(2, async () => r.pages.outageFeed(null));
    const clears = () => [...r.heard, ...r.logged].filter((l) => l.resolved && l.key === "outage-feed-silent");
    assert.equal(clears().length, 1, "one all-clear");
    assert.equal(clears()[0].tier, "attention", "route() keeps an attention all-clear off every channel");
    assert.equal(r.rows.has("outage-feed-silent"), false, "the latch is released, so the next silence emails again");
    await r.cycles(2, async () => r.pages.outageFeed(null));
    assert.equal(clears().length, 1, "a quiet feed sends nothing");
  }

  // ── the element alarm can't read: one email, not a page; an email nobody got goes again ──────────
  {
    const r = rig();
    const blind = { minutes: 61, error: 'backup-element alarm blind: energy unit "PARSECS" is not Wh or kWh' };
    r.channels.up = false;
    await r.cycles(2, async () => r.pages.elementAlarm(blind));
    assert.equal(r.heard.length, 0);
    assert.equal(r.tried.length, 2, "nobody got it: it goes out again");
    r.channels.up = true;
    await r.cycles(3, async () => r.pages.elementAlarm({ ...blind, minutes: 76 }));
    assert.equal(r.heard.length, 1, "once per blind spell");
    const n = r.heard[0];
    assert.equal(n.tier, "attention", "an email: the breaker is OPEN, nothing is drawing");
    assert.equal(n.key, "element-alarm-blind");
    assert.match(n.body, /PARSECS/);
    assert.match(n.body, /~76 min/, "the newest numbers");
    await r.cycles(2, async () => r.pages.elementAlarm(null));
    const clears = () => [...r.heard, ...r.logged].filter((l) => l.resolved && l.key === "element-alarm-blind");
    assert.equal(clears().length, 1, "one all-clear");
    assert.equal(r.rows.has("element-alarm-blind"), false, "the latch is released, so the next blind spell emails again");
    await r.cycles(2, async () => r.pages.elementAlarm(null));
    assert.equal(clears().length, 1, "a reading alarm sends nothing");
    await r.cycles(1, async () => r.pages.elementAlarm({ minutes: 60, error: "x".repeat(500) }));
    assert.ok(!r.heard.at(-1)!.body.includes("x".repeat(201)), "an error can't fill the email");
  }

  // ── R02 three or more times in one local day: one attention email per pump per day, re-sent until heard ──────────
  // January: EST, so the America/New_York day starts at 05:00Z. The rig's clock starts 2027-01-15T08:00Z = 3:00 AM ET.
  const T = (iso: string) => Date.parse(iso) / 1000;
  /** one occurrence: fault_on, then fault_off `clearMin` later (null = still set) */
  const on = (pumpId: string, iso: string, clearMin: number | null = 2): FaultEdge[] =>
    clearMin == null ? [{ pumpId, ts: T(iso), on: true }] : [{ pumpId, ts: T(iso), on: true }, { pumpId, ts: T(iso) + clearMin * 60, on: false }];
  const names = (id: string) => (id === "pump1" ? "Heat Pump 1" : id === "pump2" ? "Heat Pump 2" : id);
  const r02 = (r: Rig, edges: FaultEdge[] | null, n = 1) => r.cycles(n, async () => r.pages.r02Recurring(edges, now / 1000, names));
  const emails = (r: Rig) => r.heard.filter((l) => !l.resolved && /R02 \d+ times today/.test(l.title));
  const three = [...on("pump1", "2027-01-15T05:10:00Z"), ...on("pump1", "2027-01-15T06:20:00Z", 3), ...on("pump1", "2027-01-15T07:30:00Z", 1)];
  {
    now = Date.parse("2027-01-15T08:00:00Z");
    const r = rig();
    // two: nothing, however many polls see them
    let edges = three.slice(0, 4);
    await r02(r, edges, 3);
    assert.equal(r.tried.length, 0, "two R02 are not a pattern");
    assert.deepEqual(r.pages.r02Status().pump1,
      { today: 2, times_et: ["12:10 AM cleared itself after 2 min", "1:20 AM cleared itself after 3 min"], emailed: false, days_30: 2 });
    // the third: one email, and the same three rows seen on three more polls stay one email
    await r02(r, three, 3);
    assert.equal(emails(r).length, 1, "the third makes one email; held across polls it is still one");
    const n = emails(r)[0];
    assert.equal(n.tier, "attention", "an email: nothing is wrong with the house right now");
    assert.equal(n.key, "r02-recurring:pump1");
    assert.equal(n.title, "Heat Pump 1: R02 3 times today");
    assert.match(n.body, /12:10 AM \(cleared itself after 2 min\), 1:20 AM \(cleared itself after 3 min\), 2:30 AM \(cleared itself after 1 min\)/);
    assert.match(n.body, /Each one cleared itself/);
    assert.match(n.body, /3 in the last 30 days/);
    assert.ok(n.facts?.some(([k, v]) => k === "R02 today" && v === "3"));
    assert.ok(n.facts?.some(([k, v]) => k === "Self-cleared" && v === "yes, every one"));
    assert.equal(r.rows.get("r02-recurring:pump1")?.tier, "attention", "latched once heard");
    // the fourth and fifth, the fifth still set: the count climbs on /health, the email does not repeat
    edges = [...three, ...on("pump1", "2027-01-15T07:45:00Z"), ...on("pump1", "2027-01-15T07:55:00Z", null)];
    await r02(r, edges, 2);
    assert.equal(emails(r).length, 1, "five: still the one email that day");
    assert.equal(r.logged.filter((l) => /R02/.test(l.title)).length, 0, "not even a record line: the edge is heard");
    assert.equal(r.pages.r02Status().pump1.today, 5);
    assert.equal(r.pages.r02Status().pump1.emailed, true);
    assert.match(r.pages.r02Status().pump1.times_et.at(-1)!, /2:55 AM still set/);
    // the bridge restarted while that fifth was still set and logged its onset again: the same occurrence
    edges = [...edges, { pumpId: "pump1", ts: T("2027-01-15T07:56:00Z"), on: true }];
    await r02(r, edges);
    assert.equal(r.pages.r02Status().pump1.today, 5, "a held code counts once, whatever the log says");
    // pump2 counts on its own
    edges = [...edges, ...on("pump2", "2027-01-15T06:00:00Z"), ...on("pump2", "2027-01-15T07:00:00Z")];
    await r02(r, edges);
    assert.equal(r.pages.r02Status().pump2.today, 2);
    assert.equal(emails(r).length, 1, "pump2 at two: no email for it");
    edges = [...edges, ...on("pump2", "2027-01-15T07:50:00Z")];
    await r02(r, edges);
    assert.equal(emails(r).length, 2);
    assert.equal(emails(r)[1].title, "Heat Pump 2: R02 3 times today");
    assert.equal(emails(r)[1].key, "r02-recurring:pump2");
    assert.ok(emails(r)[1].facts?.some(([k, v]) => k === "Pump" && v === "Heat Pump 2"));
    // the next local day: the counts reset, the latch is released record-only (no all-clear email), and 3 more email again
    now = Date.parse("2027-01-16T05:30:00Z"); // 12:30 AM ET, Jan 16
    await r02(r, edges, 2);
    assert.equal(r.pages.r02Status().pump1.today, 0);
    assert.equal(r.pages.r02Status().pump1.days_30, 5, "the 30-day count keeps yesterday's");
    const resets = [...r.heard, ...r.logged].filter((l) => l.resolved && l.key === "r02-recurring:pump1");
    assert.equal(resets.length, 1, "one reset per day roll");
    assert.equal(resets[0].tier, "attention", "route() keeps an attention all-clear off every channel");
    assert.equal(r.rows.has("r02-recurring:pump1"), false, "the latch is released, so today can email again");
    assert.equal(r.rows.has("r02-recurring:pump2"), false);
    assert.equal(emails(r).length, 2, "a reset is not an email");
    edges = [...edges, ...on("pump1", "2027-01-16T05:05:00Z"), ...on("pump1", "2027-01-16T05:12:00Z"), ...on("pump1", "2027-01-16T05:20:00Z")];
    await r02(r, edges, 2);
    assert.equal(emails(r).length, 3, "the new day's third: one email");
    assert.equal(emails(r)[2].title, "Heat Pump 1: R02 3 times today");
    assert.match(emails(r)[2].body, /8 in the last 30 days/);
    assert.equal(r.pages.r02Status().pump1.today, 3);
  }
  {
    // nobody heard it: sent again every cycle with that cycle's numbers until a channel acknowledges it, then never again
    now = Date.parse("2027-01-15T08:00:00Z");
    const r = rig();
    r.channels.up = false;
    await r02(r, three, 3);
    assert.equal(r.heard.length, 0);
    assert.equal(r.tried.length, 3, "nobody got it: it goes out again");
    assert.equal(r.pages.r02Status().pump1.emailed, false, "/health tells an unheard email from a heard one");
    r.channels.up = true;
    const four = [...three, ...on("pump1", "2027-01-15T07:50:00Z")];
    await r02(r, four);
    assert.equal(emails(r).length, 1);
    assert.equal(emails(r)[0].title, "Heat Pump 1: R02 4 times today", "the newest numbers");
    assert.equal(r.pages.r02Status().pump1.emailed, true);
    await r02(r, four, 2);
    assert.equal(r.tried.length, 4, "heard: never sent again");
  }
  {
    // a failed read judges nothing; a redeploy's re-fire is the latch's record line; the day roll still releases the latch
    now = Date.parse("2027-01-15T08:00:00Z");
    const r = rig();
    await r02(r, three);
    assert.equal(emails(r).length, 1);
    await r02(r, null, 2);
    assert.equal(r.tried.length, 1, "a failed read sends nothing");
    assert.equal(r.pages.r02Status().pump1.today, 3, "and keeps the last count");
    r.redeploy();
    await r02(r, three, 2);
    assert.equal(r.tried.length, 1, "no re-email after a redeploy");
    assert.equal(titled(r.logged, /R02 3 times today/).length, 1, "the suppressed re-fire, once");
    now = Date.parse("2027-01-16T05:30:00Z");
    await r02(r, three);
    assert.equal(r.rows.has("r02-recurring:pump1"), false, "the day rolled over: the latch goes even across the redeploy");
    assert.equal(r.pages.r02Status().pump1.today, 0);
  }
  {
    // the pairing: order on the wire doesn't matter, an off with no on (its onset before the window) is ignored
    assert.deepEqual(faultOccurrences([{ pumpId: "pump1", ts: 100, on: false }, { pumpId: "pump1", ts: 300, on: false }, { pumpId: "pump1", ts: 200, on: true }]),
      { pump1: [{ ts: 200, clearedAfterS: 100 }] });
    assert.deepEqual(faultOccurrences([]), {});
    // a clear the bridge never logged (it was down while the code cleared): the next onset, 10+ min on, is a new occurrence,
    // not swallowed by the open one for the rest of the window; one within 10 min is the restart's re-log of the same one
    assert.deepEqual(faultOccurrences([{ pumpId: "pump1", ts: 0, on: true }, { pumpId: "pump1", ts: 60, on: true }, { pumpId: "pump1", ts: 601, on: true }, { pumpId: "pump1", ts: 700, on: false }]),
      { pump1: [{ ts: 0, clearedAfterS: null }, { ts: 601, clearedAfterS: 99 }] });
  }

  finished = true;
  console.log("housepages.test.ts: all assertions passed");
})().catch((e) => { console.error(e); process.exit(1); });
