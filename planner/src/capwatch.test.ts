/** @purpose Tests for capwatch.ts: the Dec 8 false alarm must not page; a real stuck zone at the cap must. */
import assert from "node:assert/strict";
import { capWatchStep, newCapWatchState, type CapWatchZone } from "./capwatch";

const lr = (roomF: number, over: Partial<CapWatchZone> = {}): CapWatchZone => ({ id: "lr", name: "Living Room Baseboard", calling: true, roomF, setpointF: 66.8, requiredSupplyF: 141.8, ...over });
const mb = (roomF: number): CapWatchZone => ({ id: "mb", name: "Master Bathroom", calling: true, roomF, setpointF: 68, requiredSupplyF: 94 });
const base = { outdoorF: 32, capF: 135, planTargetF: 135, deviceOutputF: 134.6 };

// Dec 8 replay: Living Room recovering 58.9 → 60.6 → 61.6 → 63.5, Master Bath flat 66.5 (radiant, needs ~94 °F).
{
  const s = newCapWatchState();
  for (const room of [58.9, 60.6, 61.6, 63.5]) assert.deepEqual(capWatchStep(s, { ...base, zones: [lr(room), mb(66.5)] }).fire, [], `no page at ${room}`);
}
// Overnight: plan pinned at 135 but the device curve outputs 121 ⇒ not pinned, nothing counts.
{
  const s = newCapWatchState();
  for (let i = 0; i < 4; i++) assert.deepEqual(capWatchStep(s, { ...base, deviceOutputF: 121, zones: [lr(60)] }).fire, []);
  assert.equal(s.streaks.size, 0);
}
// A real stuck zone: Living Room calling at the cap, flat at 61 °F against 66.8 ⇒ pages once (latched).
{
  const s = newCapWatchState();
  const fires = [61, 61.2, 61.3, 61.4, 61.4].map((r) => capWatchStep(s, { ...base, zones: [lr(r)] }).fire);
  assert.deepEqual(fires, [[], [], ["Living Room Baseboard"], [], []]);
}
// No room data ⇒ judged on calling alone (the old behaviour).
{
  const s = newCapWatchState();
  const fires = [0, 1, 2].map(() => capWatchStep(s, { ...base, zones: [lr(0, { roomF: null, setpointF: null })] }).fire);
  assert.deepEqual(fires[2], ["Living Room Baseboard"]);
}
// Warm outdoor clears the episode.
{
  const s = newCapWatchState();
  for (let i = 0; i < 3; i++) capWatchStep(s, { ...base, zones: [lr(61)] });
  capWatchStep(s, { ...base, outdoorF: 40, zones: [lr(61)] });
  assert.equal(s.latched, false); assert.equal(s.streaks.size, 0);
}
console.log("capwatch.test.ts: all assertions passed");
