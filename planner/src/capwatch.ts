/**
 * @purpose #59 winter cap watch, judged on what the zones can actually use (owner review 2026-12-08).
 *
 * The first version paged when the PLAN was pinned at the 135 °F cap and any hydronic zone kept calling for three
 * hourly cycles. On Dec 8 it paged for two zones the cap could not have helped: the Living Room baseboard was
 * recovering from a 50 °F Nest setback at ~1.5 °F/h (gaining every hour), and the Master Bathroom is a radiant floor
 * whose required supply is ~94 °F. Overnight the device curve was 121 °F while the plan said 135 (the logged target
 * froze). So a zone now counts only when ALL hold:
 *   - the curve IN FORCE on the device (not just the plan) outputs within 1 °F of the cap at the live outdoor;
 *   - the zone could use more than the cap: its required supply is unknown or at/above cap − 1;
 *   - it keeps calling, and over the streak its room has NOT gained ≥ 1 °F and is still ≥ 1 °F under setpoint
 *     (room data missing ⇒ judged on calling alone, as before).
 * Pure: index.ts feeds it once per shadow cycle and pages on `fire`.
 */

export const CAP_WATCH = { OUTDOOR_F: 35, STREAK: 3, MIN_GAIN_F: 1, MIN_SHORT_F: 1 } as const;

export interface CapWatchZone { id: string; name: string; calling: boolean; roomF: number | null; setpointF: number | null; requiredSupplyF: number | null }
export interface CapWatchState { streaks: Map<string, { n: number; roomStartF: number | null }>; latched: boolean }
export function newCapWatchState(): CapWatchState { return { streaks: new Map(), latched: false }; }

export function capWatchStep(
  s: CapWatchState,
  inp: { outdoorF: number; capF: number; planTargetF: number; deviceOutputF: number | null; zones: CapWatchZone[] },
): { fire: string[]; persistent: string[] } {
  const pinned = inp.planTargetF >= inp.capF - 1 && (inp.deviceOutputF == null || inp.deviceOutputF >= inp.capF - 1);
  if (!(inp.outdoorF < CAP_WATCH.OUTDOOR_F && pinned)) { s.streaks.clear(); s.latched = false; return { fire: [], persistent: [] }; }
  const eligible = inp.zones.filter((z) => z.calling && (z.requiredSupplyF == null || z.requiredSupplyF >= inp.capF - 1));
  const ids = new Set(eligible.map((z) => z.id));
  for (const id of [...s.streaks.keys()]) if (!ids.has(id)) s.streaks.delete(id);
  const persistent: string[] = [];
  for (const z of eligible) {
    const st = s.streaks.get(z.id) ?? { n: 0, roomStartF: z.roomF };
    st.n += 1; if (st.roomStartF == null) st.roomStartF = z.roomF;
    s.streaks.set(z.id, st);
    if (st.n < CAP_WATCH.STREAK) continue;
    const haveRoom = z.roomF != null && st.roomStartF != null;
    const gaining = haveRoom && (z.roomF as number) - (st.roomStartF as number) >= CAP_WATCH.MIN_GAIN_F;
    const short = z.roomF == null || z.setpointF == null || z.setpointF - z.roomF >= CAP_WATCH.MIN_SHORT_F;
    if (!gaining && short) persistent.push(z.name);
  }
  if (!persistent.length) { s.latched = false; return { fire: [], persistent }; }
  if (s.latched) return { fire: [], persistent };
  s.latched = true;
  return { fire: persistent, persistent };
}
