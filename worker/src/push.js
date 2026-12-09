/* ---------- field kit: push alerts to the phone app ----------

   The phone app (mobile/) gives the account an Expo push token. Every five
   minutes a cron trigger (wrangler.toml [triggers]) looks at each account
   that has one and sends a notification when, for a fresh reading:
     - dust (estimate)     > 60 µg/m³     (the Hub's PM2.5 alert line)
     - WBGT heat stress    > 31 °C
     - soil wetness        < 20 %        (Field Node, or any Sapling Tag probe)
     - module battery      < 3.4 V
   or when a Hub that was checking in has been silent for 12 minutes (it
   checks in at least every 5). These are the Hub's own red-light
   thresholds (field-kit/src/hub/main.cpp) and the desktop's GV.field ALERT.

   Each alert is sent ONCE, when it starts. It has to clear past a margin
   (hysteresis) before it can be sent again, so a soil probe hovering at
   19.9/20.1 % does not buzz the phone every five minutes; a Hub coming back
   gets one "back online" message.

   Lives in its own file so index.js only routes to it. DB is passed in,
   never global, so the test can drive it with an in-memory SQLite. */

export const ALERT = { pm: 60, wbgt: 31, soil: 20, vbat: 3400 };
// Clear levels: an active alert ends only past these.
const CLEAR = { pm: 50, wbgt: 30, soil: 23, vbat: 3500 };
export const HUB_OFFLINE_MS = 12 * 60_000;
export const FRESH_MS = 2 * 3600e3;
const EXPO_URL = "https://exp.host/--/api/v2/push/send";
const MAX_TOKENS = 10;

export async function pushEnsure(DB) {
  await DB.batch([
    DB.prepare("CREATE TABLE IF NOT EXISTS field_push (token TEXT PRIMARY KEY, owner TEXT NOT NULL, platform TEXT, tz TEXT, created INTEGER NOT NULL, last_ok INTEGER)"),
    DB.prepare("CREATE INDEX IF NOT EXISTS field_push_owner ON field_push (owner)"),
    DB.prepare("CREATE TABLE IF NOT EXISTS field_alert_state (owner TEXT NOT NULL, akey TEXT NOT NULL, active INTEGER NOT NULL, since INTEGER NOT NULL, sent_at INTEGER, PRIMARY KEY (owner, akey))")
  ]);
}

const isExpoToken = t => /^(ExponentPushToken|ExpoPushToken)\[[A-Za-z0-9_-]{10,100}\]$/.test(String(t || ""));
const short = dev => String(dev || "").slice(-4).toUpperCase();
const num = x => (x == null || x === "" || !isFinite(Number(x)) ? null : Number(x));

function fmtTime(ts, tz) {
  try {
    return new Date(ts).toLocaleString("en-IN", { timeZone: tz || "Asia/Kolkata", hour: "2-digit", minute: "2-digit", day: "numeric", month: "short", hour12: false });
  } catch { return new Date(ts).toISOString().slice(0, 16).replace("T", " ") + " UTC"; }
}

/** Every alert condition for one account, from its Hubs and each module's
    newest reading. `active` is the set of keys currently on: those are
    judged against the clear levels instead of the alert levels.
    Returns Map key -> { title, body, data }. Pure. */
export function conditions(hubs, latest, active, now, tz) {
  const on = new Map();
  for (const h of hubs) {
    let s = Number(h.last_seen) || 0;
    if (s && s < 1e12) s *= 1000;
    if (!s || !h.hub || h.hub === "hub-000000") continue;
    const key = "off:" + h.hub;
    if (now - s > HUB_OFFLINE_MS)
      on.set(key, { title: "Hub " + h.hub + " is offline",
        body: "No check-in with your account since " + fmtTime(s, tz) + ". Check its power and Wi-Fi.",
        data: { type: "hub_offline", hub: h.hub } });
  }
  for (const r of latest) {
    if (!r || now - r.ts > FRESH_MS) continue;
    const v = r.v || {};
    const kind = r.kind;
    const name = (kind === "node" ? "Field Node " : kind === "tag" ? "Sapling Tag " : "Penetrometer ") + short(r.dev);
    const trust = r.cal ? "calibrated" : "uncalibrated";
    const tail = " · " + name + (r.hub ? " (" + r.hub + ")" : "") + " · " + fmtTime(r.ts, tz) + " · " + trust;
    // Key prefix -> threshold name ("bat:" keys use the vbat levels).
    const test = (k, x, hi) => {
      if (x == null) return false;
      const n = { pm: "pm", wbgt: "wbgt", soil: "soil", bat: "vbat" }[k.split(":")[0]];
      const line = active.has(k) ? CLEAR[n] : ALERT[n];
      return hi ? x > line : x < line;
    };
    if (kind === "node") {
      const dust = num(v.dust_ugm3), wbgt = num(v.wbgt_c), soil = num(v.soil_pct);
      if (test("pm:" + r.dev, dust, true)) on.set("pm:" + r.dev, { title: "Dust high: " + Math.round(dust) + " µg/m³",
        body: "Dust (estimate, GP2Y1010 optical sensor, all dust not only PM2.5) is above " + ALERT.pm + tail, data: { type: "pm", dev: r.dev } });
      if (test("wbgt:" + r.dev, wbgt, true)) on.set("wbgt:" + r.dev, { title: "Heat stress: WBGT " + wbgt.toFixed(1) + " °C",
        body: "WBGT (estimate, AHT20 + black globe, ISO 7243) is above " + ALERT.wbgt + " °C" + tail, data: { type: "wbgt", dev: r.dev } });
      if (test("soil:" + r.dev, soil, false)) on.set("soil:" + r.dev, { title: "Dry soil: " + Math.round(soil) + " %",
        body: "Soil wetness (capacitive probe) is below " + ALERT.soil + " %" + tail, data: { type: "soil", dev: r.dev } });
    }
    if (kind === "tag") {
      const probes = (Array.isArray(v.soil_pct) ? v.soil_pct : []).map(num);
      const vals = probes.filter(x => x != null);
      const min = vals.length ? Math.min(...vals) : null;
      if (test("soil:" + r.dev, min, false)) {
        const i = probes.indexOf(min);
        on.set("soil:" + r.dev, { title: "Dry soil: " + Math.round(min) + " % (probe " + (i + 1) + ")",
          body: "Soil wetness (capacitive probe " + (i + 1) + ") is below " + ALERT.soil + " %" + tail, data: { type: "soil", dev: r.dev } });
      }
    }
    const vb = r.vbat_mv > 0 ? r.vbat_mv : null;
    if (test("bat:" + r.dev, vb, false)) on.set("bat:" + r.dev, { title: "Low battery: " + (vb / 1000).toFixed(2) + " V",
      body: "Module battery is below " + (ALERT.vbat / 1000).toFixed(1) + " V: charge or replace it" + tail, data: { type: "battery", dev: r.dev } });
  }
  return on;
}

/** Send Expo push messages; returns the tokens Expo says are gone. */
export async function expoSend(messages, { fetchFn = fetch, accessToken } = {}) {
  const dead = [];
  for (let i = 0; i < messages.length; i += 100) {
    const chunk = messages.slice(i, i + 100);
    const headers = { "Content-Type": "application/json", Accept: "application/json" };
    if (accessToken) headers.Authorization = "Bearer " + accessToken;
    let j = null;
    try {
      const r = await fetchFn(EXPO_URL, { method: "POST", headers, body: JSON.stringify(chunk) });
      j = await r.json();
    } catch { continue; }
    const data = (j && Array.isArray(j.data)) ? j.data : [];
    data.forEach((t, k) => {
      if (t && t.status === "error" && t.details && t.details.error === "DeviceNotRegistered") dead.push(chunk[k].to);
    });
  }
  return dead;
}

const message = (to, a) => ({ to, title: a.title, body: a.body, data: a.data || {}, sound: "default",
  channelId: "alerts", priority: "high" });

async function tokensOf(DB, owner) {
  return (await DB.prepare("SELECT token, tz FROM field_push WHERE owner = ?").bind(owner).all()).results || [];
}

/** One pass of the cron: every account with a push token. */
export async function alertsTick(DB, { now = Date.now(), fetchFn = fetch, accessToken } = {}) {
  await pushEnsure(DB);
  let owners;
  try {
    owners = ((await DB.prepare("SELECT DISTINCT owner FROM field_push").all()).results || []).map(r => r.owner);
  } catch { return { owners: 0, sent: 0 }; }
  let sent = 0;
  for (const owner of owners) {
    try {
      // Only accounts with a kit activated (the same control as /field/latest).
      const kit = await DB.prepare("SELECT kit FROM field_codes WHERE redeemed_by = ? LIMIT 1").bind(owner).first();
      if (!kit) continue;
      const hubs = (await DB.prepare("SELECT id, hub, last_seen FROM field_devices WHERE owner = ?").bind(owner).all()).results || [];
      if (!hubs.length) continue;
      const byId = Object.fromEntries(hubs.map(h => [h.id, h.hub]));
      const rows = (await DB.prepare(
        "SELECT r.device, r.dev, r.kind, r.measured_at, r.cal, r.vbat_mv, r.raw_json FROM field_readings r JOIN field_devices d ON r.device = d.id " +
        "WHERE d.owner = ? AND r.measured_at > ? ORDER BY r.measured_at DESC LIMIT 600").bind(owner, now - FRESH_MS).all()).results || [];
      const latest = new Map();
      for (const r of rows) if (!latest.has(r.dev)) {
        let v = {}; try { v = JSON.parse(r.raw_json) || {}; } catch {}
        latest.set(r.dev, { dev: r.dev, kind: r.kind, ts: r.measured_at, cal: !!r.cal, vbat_mv: r.vbat_mv || 0, v, hub: byId[r.device] || null });
      }
      const states = (await DB.prepare("SELECT akey, active FROM field_alert_state WHERE owner = ?").bind(owner).all()).results || [];
      const active = new Set(states.filter(s => s.active).map(s => s.akey));
      const toks = await tokensOf(DB, owner);
      if (!toks.length) continue;
      const tz = toks[0].tz || "Asia/Kolkata";
      const now_on = conditions(hubs, [...latest.values()], active, now, tz);

      const msgs = [], stmts = [];
      for (const [k, a] of now_on) {
        if (active.has(k)) continue;                           // already told
        for (const t of toks) msgs.push(message(t.token, a));
        stmts.push(DB.prepare("INSERT INTO field_alert_state (owner, akey, active, since, sent_at) VALUES (?, ?, 1, ?, ?) " +
          "ON CONFLICT(owner, akey) DO UPDATE SET active = 1, since = excluded.since, sent_at = excluded.sent_at").bind(owner, k, now, now));
      }
      for (const k of active) {
        if (now_on.has(k)) continue;
        // Cleared. A Hub back online is worth one message; the rest end quietly.
        if (k.startsWith("off:")) {
          const hub = k.slice(4);
          if (hubs.some(h => h.hub === hub))
            for (const t of toks) msgs.push(message(t.token, { title: "Hub " + hub + " is back online", body: "It is checking in with your account again.", data: { type: "hub_online", hub } }));
        }
        stmts.push(DB.prepare("UPDATE field_alert_state SET active = 0 WHERE owner = ? AND akey = ?").bind(owner, k));
      }
      if (stmts.length) await DB.batch(stmts);
      if (msgs.length) {
        const dead = await expoSend(msgs, { fetchFn, accessToken });
        sent += msgs.length - dead.length;
        for (const t of dead) await DB.prepare("DELETE FROM field_push WHERE token = ?").bind(t).run();
      }
    } catch { /* one account's fault must not stop the others */ }
  }
  return { owners: owners.length, sent };
}

/** The app's routes. `email` is the signed-in account; `kitOk` says whether
    it has a kit activated. Returns a Response, or null if not ours. */
export async function pushRoute({ DB, method, path, body, email, kitOk, json, hitLimit, fetchFn = fetch, accessToken, now = Date.now() }) {
  if (method !== "POST" && !(method === "GET" && path === "/field/alerts")) return json(405, { error: "POST" });
  await pushEnsure(DB);
  if (path === "/field/push/remove") {
    const token = String(body.token || "");
    await DB.prepare("DELETE FROM field_push WHERE token = ? AND owner = ?").bind(token, email).run();
    return json(200, { ok: true });
  }
  if (!kitOk) return json(403, { error: "activate the field kit on this account first", needs_activation: true });
  if (path === "/field/push") {
    const token = String(body.token || "");
    if (!isExpoToken(token)) return json(400, { error: "not an Expo push token" });
    const platform = ["ios", "android"].includes(body.platform) ? body.platform : null;
    let tz = String(body.tz || "").slice(0, 64);
    try { new Intl.DateTimeFormat("en", { timeZone: tz }); } catch { tz = "Asia/Kolkata"; }
    if (!tz) tz = "Asia/Kolkata";
    const mine = (await DB.prepare("SELECT token FROM field_push WHERE owner = ? ORDER BY created").bind(email).all()).results || [];
    // A token belongs to one phone; if that phone signs in to another
    // account, the token moves with it (INSERT OR REPLACE).
    if (!mine.some(m => m.token === token) && mine.length >= MAX_TOKENS)
      await DB.prepare("DELETE FROM field_push WHERE token = ?").bind(mine[0].token).run();
    await DB.prepare("INSERT OR REPLACE INTO field_push (token, owner, platform, tz, created, last_ok) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(token, email, platform, tz, now, now).run();
    return json(200, { ok: true });
  }
  if (path === "/field/push/test") {
    if (await hitLimit("rlpush:" + email, 600000, 3)) return json(429, { error: "wait a few minutes" });
    const toks = await tokensOf(DB, email);
    const msgs = toks.map(t => message(t.token, { title: "Green Vision test alert", body: "Kit alerts reach this phone.", data: { type: "test" } }));
    const dead = msgs.length ? await expoSend(msgs, { fetchFn, accessToken }) : [];
    for (const t of dead) await DB.prepare("DELETE FROM field_push WHERE token = ?").bind(t).run();
    return json(200, { ok: true, sent: msgs.length - dead.length });
  }
  if (path === "/field/alerts") {
    const rows = (await DB.prepare("SELECT akey, since, sent_at FROM field_alert_state WHERE owner = ? AND active = 1 ORDER BY since DESC").bind(email).all()).results || [];
    return json(200, { ok: true, active: rows });
  }
  return json(404, { error: "not found", path });
}
