/* The field kit, as the desktop studio's GV.field reads it (index.html).
   Pure functions only: no React, no network, so test/kit.test.ts can run
   them under plain Node.

   HONESTY RULES (the same as the desktop):
   - every number carries its sensor, its time and whether the sensor was
     calibrated;
   - demo readings are SIMULATED, say so everywhere, and are never sent
     anywhere or mixed with measurements;
   - an estimate is called an estimate (dust is all dust, not only PM2.5;
     WBGT is computed, not measured). */

export type Kind = "node" | "tag" | "pen";

export interface Reading {
  device: string;          // gvk-… (the registered Hub that uploaded it)
  dev: string;             // the module's 12-hex radio address
  kind: Kind;
  seq: number;
  ts: number;              // ms
  ts_src: "hub" | "server" | string;
  lat: number | null;
  lon: number | null;
  cal: boolean;
  vbat_mv: number;
  v: Record<string, any>;
  ai?: Record<string, any>;
  hub?: string;            // resolved hub name (hub-xxxxxx)
  sim?: boolean;           // demo data
  via?: RelayVia;          // relayed by an app that heard the Hub directly (not uploaded by the Hub itself)
}

/** How an app that talked to the Hub directly passed on what it heard
    (Worker POST /field/relay). */
export type RelayVia = "desktop-usb" | "desktop-wifi" | "phone-wifi";
export const VIA_WORD: Record<RelayVia, string> = {
  "desktop-usb": "the desktop app, by USB",
  "desktop-wifi": "the desktop app, on the Hub's Wi-Fi",
  "phone-wifi": "the phone app, on the Hub's Wi-Fi"
};

export interface Hub {
  id: string;              // gvk-…
  hub: string;             // hub-xxxxxx
  fw?: string | null;
  created?: number;
  last_seen?: number | null;
  lan_ip?: string | null;
  lan_token?: string | null;
  // Hub firmware that reports these through the account (Worker stores them
  // when present); older firmware only reports them on the local Wi-Fi.
  rssi?: number | null;
  queued?: number | null;
  // The Hub's status as the last app that talked to it directly saw it
  // (desktop over USB, or an app on the Hub's own Wi-Fi), through the account.
  heard?: { at: number; via: RelayVia; info: Partial<LanInfo> } | null;
}

/** Status another app relayed counts for 10 minutes. */
export const HEARD_MS = 10 * 60_000;
export const heardFresh = (h: Hub, now: number) =>
  h.heard && h.heard.at && h.heard.info && now - h.heard.at < HEARD_MS ? h.heard : null;

/** What a Hub says about itself on the local Wi-Fi (GET /api/devices). */
export interface LanInfo {
  hub: string; fw: string; ip: string; rssi: number; up_s: number; key: boolean;
  queued: number; time: boolean; max_dev: number; devices: number;
  list: { dev: string; kind: Kind; age_s: number; vbat_mv: number; pending: boolean }[];
}

// Same thresholds as the Hub's red light (field-kit/src/hub/main.cpp) and
// the desktop's ALERT. The Worker's push alerts use the same numbers.
export const ALERT = { pm: 60, wbgt: 31, soil: 20, vbat: 3400 } as const;

export const KIND_NAME: Record<Kind, string> = { node: "Field Node", tag: "Sapling Tag", pen: "Penetrometer" };

/** A module is connected if heard within twice its wake interval plus a
    minute (Field Node 5 min, Sapling Tag 15 min); the Penetrometer only
    talks when pushed, so 10 minutes after a push. Same rule as the Hub's
    amber light and the desktop's modOn. */
export const EXPECT_S: Partial<Record<Kind, number>> = { node: 300, tag: 900 };
export const moduleConnected = (kind: Kind, ageS: number | null | undefined) =>
  ageS != null && ageS <= (EXPECT_S[kind] ? EXPECT_S[kind]! * 2 + 60 : 600);

/** A Hub checks in with the account at least every 5 minutes (firmware
    1.2.3+), so it is online through the account for 7 minutes after. */
export const HUB_ONLINE_MS = 7 * 60_000;
export const hubSeenMs = (h: Hub) => {
  const s = Number(h.last_seen) || 0;
  return s && s < 1e12 ? s * 1000 : s;   // older rows were seconds
};
export const hubOnline = (h: Hub, now: number) => {
  const s = hubSeenMs(h);
  return !!s && now - s < HUB_ONLINE_MS;
};

export const signalWord = (rssi: number) =>
  rssi > -60 ? "strong" : rssi > -72 ? "good" : rssi > -82 ? "weak" : "very weak";

/** A kit code as the server wants it: the 16 characters after "GV-", or null. */
export function normKitCode(code: string): string | null {
  const c = String(code || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const n = c.length === 18 && c.startsWith("GV") ? c.slice(2) : c;
  return n.length === 16 ? n : null;
}
export const shortId = (dev: string) => String(dev || "").slice(-4).toUpperCase();
export function moduleName(dev: string, kind: Kind, last?: Reading | null, names?: Record<string, string> | null) {
  const own = names && typeof names[dev] === "string" && names[dev].trim();
  if (own) return own;
  const k = kind === "tag" ? (last && last.v && last.v.has_t ? "Sapling Tag A" : "Sapling Tag") : KIND_NAME[kind] || "Module";
  return k + " " + shortId(dev);
}

/* ---------- the sensors, as people should read them ---------- */
export interface Metric {
  key: string;
  label: string;
  unit: string;
  digits: number;
  source: string;                       // which sensor, in words
  get: (r: Reading) => number | null;   // from one reading
  alert?: (x: number) => boolean;       // same line as the Hub's red light
  alertText?: string;
}

const num = (x: any): number | null => (x == null || x === "" || !isFinite(Number(x)) ? null : Number(x));

export function metricsFor(kind: Kind, last?: Reading | null): Metric[] {
  const cal = !!(last && last.cal);
  const unc = cal ? "" : ", uncalibrated";
  const bat: Metric = {
    key: "vbat", label: "Battery", unit: "V", digits: 2, source: "module battery voltage, measured on board",
    get: r => (r.vbat_mv ? r.vbat_mv / 1000 : null), alert: x => x > 0 && x * 1000 < ALERT.vbat,
    alertText: "below " + (ALERT.vbat / 1000).toFixed(1) + " V: charge or replace"
  };
  if (kind === "node") return [
    { key: "dust", label: "Dust (estimate)", unit: "µg/m³", digits: 0,
      source: "GP2Y1010 optical dust sensor" + (cal ? "" : ", factory zero") + "; all dust, not only PM2.5",
      get: r => num(r.v.dust_ugm3), alert: x => x > ALERT.pm, alertText: "above " + ALERT.pm + " µg/m³ (the PM2.5 alert line)" },
    { key: "t_air", label: "Air temperature", unit: "°C", digits: 1, source: "AHT20", get: r => num(r.v.t_air_c) },
    { key: "rh", label: "Humidity", unit: "%", digits: 0, source: "AHT20", get: r => num(r.v.rh_pct) },
    { key: "wbgt", label: "WBGT heat stress (estimate)", unit: "°C", digits: 1,
      source: "AHT20 + 40 mm black globe (DS18B20), ISO 7243 outdoor formula",
      get: r => num(r.v.wbgt_c), alert: x => x > ALERT.wbgt, alertText: "above " + ALERT.wbgt + " °C" },
    { key: "soil", label: "Soil wetness", unit: "%", digits: 0, source: "capacitive probe, 0 = dry air, 100 = water" + unc,
      get: r => num(r.v.soil_pct), alert: x => x < ALERT.soil, alertText: "below " + ALERT.soil + " %" },
    { key: "lux", label: "Light", unit: "lux", digits: 0, source: "BH1750", get: r => num(r.v.lux) },
    { key: "p", label: "Air pressure", unit: "hPa", digits: 0, source: "BMP280", get: r => num(r.v.p_hpa) },
    bat
  ];
  if (kind === "tag") {
    const out: Metric[] = [0, 1, 2].map(i => ({
      key: "soil" + (i + 1), label: "Soil wetness, probe " + (i + 1), unit: "%", digits: 0,
      source: "capacitive probe" + unc,
      get: (r: Reading) => num((r.v.soil_pct || [])[i]), alert: (x: number) => x < ALERT.soil, alertText: "below " + ALERT.soil + " %"
    }));
    if (!last || last.v.has_t) out.push({ key: "t_soil", label: "Soil temperature", unit: "°C", digits: 1, source: "DS18B20", get: r => num(r.v.t_soil_c) });
    out.push(bat);
    return out;
  }
  if (kind === "pen") return [
    { key: "ci", label: "Peak cone index (soil compaction)", unit: "kPa", digits: 0,
      source: "HX711 load cell, 12.83 mm cone (ASAE S313)" + (cal ? "" : ", uncalibrated scale"), get: r => num(r.v.peak_ci_kpa) },
    { key: "push", label: "Push length", unit: "s", digits: 1, source: "no depth sensor: read the 5 cm rod marks",
      get: r => (r.v.n && r.v.dt_ms ? (r.v.n * r.v.dt_ms) / 1000 : null) },
    bat
  ];
  return [bat];
}

export const fmt = (x: number | null | undefined, d = 0) => (x == null || !isFinite(x) ? "—" : Number(x).toFixed(d));

/** "Calibrated", "Not calibrated" or "SIMULATED", for a reading. */
export function trustOf(r: Reading): { text: string; tone: "ok" | "warn" | "sim" } {
  if (r.sim) return { text: "SIMULATED", tone: "sim" };
  return r.cal ? { text: "Calibrated", tone: "ok" } : { text: "Not calibrated", tone: "warn" };
}

/** Where the time came from: the Hub's clock, or stamped when it arrived. */
export const timeSource = (r: Reading) =>
  r.ts_src === "server" ? "time of arrival (the Hub had no clock yet)" : r.sim ? "demo time" : "Hub clock";

export function when(ts: number, now = Date.now()) {
  const d = new Date(ts), n = new Date(now);
  const hm = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return d.toDateString() === n.toDateString() ? hm : d.toLocaleDateString([], { day: "numeric", month: "short" }) + " " + hm;
}
export function ago(ts: number, now = Date.now()) {
  const s = Math.max(0, (now - ts) / 1000);
  return s < 90 ? "just now" : s < 5400 ? Math.round(s / 60) + " min ago" : s < 172800 ? Math.round(s / 3600) + " h ago" : Math.round(s / 86400) + " days ago";
}

/* ---------- putting readings together ---------- */
export interface ModuleState {
  dev: string;
  kind: Kind;
  hub: string | null;         // which Hub it reports to, when known
  rows: Reading[];            // oldest first
  last: Reading;
  sim: boolean;
}

/** Merge new readings into a list (by device, module, sequence and time),
    oldest first, trimmed to `keepMs`. */
export function mergeReadings(old: Reading[], add: Reading[], now: number, keepMs = 8 * 864e5): Reading[] {
  const k = (r: Reading) => r.device + "|" + r.dev + "|" + r.seq + "|" + r.ts;
  const m = new Map<string, Reading>();
  for (const r of old) m.set(k(r), r);
  for (const r of add) m.set(k(r), r);
  return [...m.values()].filter(r => now - r.ts < keepMs).sort((a, b) => a.ts - b.ts);
}

export function modulesOf(readings: Reading[], hubs: Hub[]): ModuleState[] {
  const byId: Record<string, string> = {};
  for (const h of hubs) if (h.id && h.hub) byId[h.id] = h.hub;
  const map = new Map<string, ModuleState>();
  for (const r0 of readings) {
    const r = r0.hub || !byId[r0.device] ? r0 : { ...r0, hub: byId[r0.device] };
    let m = map.get(r.dev);
    if (!m) { m = { dev: r.dev, kind: r.kind, hub: r.hub || null, rows: [], last: r, sim: !!r.sim }; map.set(r.dev, m); }
    m.rows.push(r);
    if (r.ts >= m.last.ts) { m.last = r; m.kind = r.kind; if (r.hub) m.hub = r.hub; }
  }
  for (const m of map.values()) m.rows.sort((a, b) => a.ts - b.ts);
  return [...map.values()].sort((a, b) => a.kind.localeCompare(b.kind) || a.dev.localeCompare(b.dev));
}

/** A series for one metric of one module, within the last `spanMs`. */
export function seriesOf(m: ModuleState, metric: Metric, spanMs: number, now: number) {
  const out: { t: number; y: number }[] = [];
  for (const r of m.rows) {
    if (now - r.ts > spanMs) continue;
    const y = metric.get(r);
    if (y != null) out.push({ t: r.ts, y });
  }
  return out;
}

/* ---------- alerts, as the Hub and the Worker raise them ---------- */
export interface Alert {
  key: string;               // stable: kind:dev or off:hub
  title: string;
  body: string;
  ts: number;
  sim: boolean;
  cal: boolean;
}

/** Readings older than this no longer raise an alert: they describe the past. */
export const ALERT_FRESH_MS = 2 * 3600e3;
export const HUB_OFFLINE_MS = 12 * 60_000;

export function alertsOf(mods: ModuleState[], hubs: Hub[], now: number): Alert[] {
  const out: Alert[] = [];
  for (const h of hubs) {
    const s = hubSeenMs(h);
    if (s && now - s > HUB_OFFLINE_MS)
      out.push({ key: "off:" + h.hub, title: "Hub " + h.hub + " is offline",
        body: "No check-in with your account since " + when(s, now) + " (" + ago(s, now) + "). Check its power and Wi-Fi.",
        ts: s, sim: false, cal: true });
  }
  for (const m of mods) {
    const r = m.last;
    if (now - r.ts > ALERT_FRESH_MS) continue;
    const name = moduleName(m.dev, m.kind, r);
    for (const met of metricsFor(m.kind, r)) {
      if (!met.alert) continue;
      const x = met.get(r);
      if (x == null || !met.alert(x)) continue;
      const trust = r.sim ? "SIMULATED" : r.cal ? "calibrated" : "uncalibrated";
      out.push({
        key: met.key + ":" + m.dev,
        title: met.label + " " + fmt(x, met.digits) + " " + met.unit + " · " + name,
        body: met.alertText + ". " + met.source + "; " + when(r.ts, now) + "; " + trust + (m.hub ? "; via " + m.hub : "") + ".",
        ts: r.ts, sim: !!r.sim, cal: r.cal
      });
    }
  }
  return out.sort((a, b) => b.ts - a.ts);
}

/* ---------- the map ---------- */
/** Readings carry the KIT's location (set on the Hub), not each module's,
    so the kit gets one true marker; a Sapling Tag's own spot is whatever
    the owner placed on this phone, and until then it is drawn around the
    kit and labelled as such. */
export function kitLocation(readings: Reading[]): { lat: number; lon: number; ts: number; sim: boolean } | null {
  for (let i = readings.length - 1; i >= 0; i--) {
    const r = readings[i];
    if (r.lat != null && r.lon != null && isFinite(r.lat) && isFinite(r.lon)) return { lat: r.lat, lon: r.lon, ts: r.ts, sim: !!r.sim };
  }
  return null;
}


/* ---------- kit settings shared through the account ----------
   Worker GET/PUT /field/state. The phone shares the names people give
   modules and where each Sapling Tag is on the map, with the desktop and
   any other phone on the account; newest change wins, per setting. It also
   honours modules and Hubs removed in another app ("cut"). */
export const SHARED_KEYS = ["names", "pos", "cut"] as const;
export type SharedKey = typeof SHARED_KEYS[number];
export interface SharedEntry { v: any; at: number; synced: number; by?: string }
export type Shared = Partial<Record<SharedKey, SharedEntry>>;
export type RemoteState = Record<string, { v: any; at: number; by?: string | null }>;

/** Apply what the account holds: a remote setting replaces the local one
    only when it was changed later. Returns the new local state, whether
    anything changed, and the local changes the account has not got yet. */
export function mergeShared(local: Shared, remote: RemoteState | null | undefined) {
  const next: Shared = { ...local };
  let changed = false;
  for (const k of SHARED_KEYS) {
    const r = remote && remote[k], l = local[k];
    if (r && typeof r.at === "number" && (!l || r.at > l.at)) {
      next[k] = { v: r.v, at: r.at, synced: r.at, by: r.by || undefined };
      changed = true;
    } else if (r && l && r.at === l.at && l.synced !== l.at) {
      next[k] = { ...l, synced: l.at };
    }
  }
  return { next, changed, pending: pendingShared(next) };
}
export function pendingShared(st: Shared) {
  const out: Record<string, { v: any; at: number }> = {};
  for (const k of SHARED_KEYS) { const e = st[k]; if (e && e.at > (e.synced || 0)) out[k] = { v: e.v, at: e.at }; }
  return out;
}
/** Readings of modules removed in another app, from before the removal, are left out. */
export function applyCut(readings: Reading[], cut: Record<string, number> | null | undefined): Reading[] {
  if (!cut || !Object.keys(cut).length) return readings;
  const all = Number(cut["*"]) || 0;
  return readings.filter(r => r.sim || r.ts >= Math.max(Number(cut[r.dev]) || 0, all));
}
export function hubCut(h: Hub, cut: Record<string, number> | null | undefined) {
  if (!cut) return false;
  const t = Math.max(Number(cut["hub:" + h.hub]) || 0, Number(cut["*"]) || 0);
  if (!t) return false;
  const back = Math.max(hubSeenMs(h), (h.heard && h.heard.at) || 0);
  return back <= t;
}
