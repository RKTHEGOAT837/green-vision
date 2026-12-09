/* Demo data, so the app can be looked at without a kit (and by store
   reviewers). Every reading is sim: true, which every screen draws as
   SIMULATED; nothing here is ever uploaded or mixed with an account. */
import type { Hub, Reading } from "./kit.ts";

export function demoKit(now = Date.now()): { hubs: Hub[]; readings: Reading[] } {
  const hub: Hub = { id: "gvk-demo00000000", hub: "hub-demo01", fw: "1.2.4", last_seen: now - 40_000, rssi: -64, queued: 0 };
  const lat = 23.0225, lon = 72.5714;  // Ahmedabad
  const out: Reading[] = [];
  const wave = (t: number, base: number, amp: number, phase = 0) =>
    base + amp * Math.sin(((t / 3600e3) * 2 * Math.PI) / 24 + phase);
  let seq = 1;
  // A Field Node every 5 minutes for 7 days, two Sapling Tags every 15.
  for (let t = now - 7 * 864e5; t <= now; t += 5 * 60e3) {
    const day = (t - (now - 7 * 864e5)) / 864e5;
    out.push({
      device: hub.id, dev: "d0e1f2a3b4c5", kind: "node", seq: seq++, ts: t, ts_src: "hub", lat, lon, cal: true,
      vbat_mv: Math.round(4100 - day * 60), hub: hub.hub, sim: true,
      v: {
        dust_ugm3: Math.max(5, wave(t, 45, 25, 1) + (day > 6.6 ? 30 : 0)),
        t_air_c: wave(t, 31, 6, -1.6), rh_pct: wave(t, 45, 15, 1.4), wbgt_c: wave(t, 27, 4, -1.6),
        soil_pct: Math.max(0, 40 - day * 3), lux: Math.max(0, wave(t, 20000, 40000, -1.6)), p_hpa: wave(t, 1006, 2)
      }
    });
    if ((t / 60e3) % 15 < 5) {
      for (const [dev, base, hasT] of [["a1b2c3d4e5f6", 34, true], ["a1b2c3d4e5f7", 26, false]] as const) {
        const dry = Math.max(0, base - day * 2.2);
        out.push({
          device: hub.id, dev, kind: "tag", seq: seq++, ts: t, ts_src: "hub", lat, lon, cal: dev.endsWith("6"),
          vbat_mv: Math.round(3950 - day * (hasT ? 40 : 90)), hub: hub.hub, sim: true,
          v: { soil_pct: [dry + 6, dry, dry - 4], has_t: hasT, t_soil_c: hasT ? wave(t, 28, 2, -2) : undefined }
        });
      }
    }
  }
  out.push({ device: hub.id, dev: "c0ffee000001", kind: "pen", seq: seq++, ts: now - 3 * 3600e3, ts_src: "hub", lat, lon, cal: false,
    vbat_mv: 3820, hub: hub.hub, sim: true, v: { peak_ci_kpa: 1850, n: 120, dt_ms: 50 } });
  return { hubs: [hub], readings: out };
}
