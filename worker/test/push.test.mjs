// Push alerts for the phone app (src/push.js), run against the real Worker
// code with an in-memory SQLite standing in for D1, as field.test.mjs does.
// Expo's push service is replaced by a stub; nothing leaves this machine.
// Run from worker/:  node test/push.test.mjs
import { DatabaseSync } from "node:sqlite";
import { createHmac, createHash } from "node:crypto";
import worker from "../src/index.js";
import { conditions, alertsTick, ALERT } from "../src/push.js";

const sql = new DatabaseSync(":memory:");
sql.exec("CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
function stmt(q, args = []) {
  return {
    bind: (...a) => stmt(q, a),
    run: async () => { const r = sql.prepare(q).run(...args); return { success: true, meta: { changes: r.changes } }; },
    first: async () => sql.prepare(q).get(...args) || null,
    all: async () => ({ results: sql.prepare(q).all(...args) }),
    _exec: () => sql.prepare(q).run(...args)
  };
}
const DB = {
  prepare: q => stmt(q),
  batch: async list => { sql.exec("BEGIN"); try { list.forEach(s => s._exec()); sql.exec("COMMIT"); } catch (e) { sql.exec("ROLLBACK"); throw e; } return []; }
};
const env = { DB };
const BASE = "https://api.test";
const call = (path, { method = "GET", body, headers = {} } = {}) =>
  worker.fetch(new Request(BASE + path, { method, headers, body }), env).then(async r => ({ status: r.status, j: await r.json() }));
let fails = 0;
const check = (name, ok, extra) => { console.log((ok ? "PASS " : "FAIL ") + name + (ok ? "" : "  " + JSON.stringify(extra))); if (!ok) fails++; };

// Expo's push endpoint, stubbed: records what would be sent.
const sent = [];
let deadToken = null;
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (String(url).startsWith("https://exp.host/")) {
    const msgs = JSON.parse(init.body);
    sent.push(...msgs);
    return new Response(JSON.stringify({ data: msgs.map(m => m.to === deadToken
      ? { status: "error", message: "gone", details: { error: "DeviceNotRegistered" } } : { status: "ok", id: "x" }) }));
  }
  return realFetch(url, init);
};

sql.prepare("INSERT INTO kv (k, v) VALUES (?, ?)").run("sess:tok-a", JSON.stringify({ email: "owner@example.com", expires: Date.now() + 1e9 }));
sql.prepare("INSERT INTO kv (k, v) VALUES (?, ?)").run("sess:tok-b", JSON.stringify({ email: "other@example.com", expires: Date.now() + 1e9 }));
const auth = t => ({ "Content-Type": "application/json", Authorization: "Bearer " + t });
const TOK = "ExponentPushToken[abcdefghijklmnopqrstuv]";
const TOK2 = "ExponentPushToken[zzzzzzzzzzzzzzzzzzzzzz]";

// 0. Routes need a session, and (except remove) an activated kit.
let r = await call("/field/push", { method: "POST", body: JSON.stringify({ token: TOK }) });
check("registering a phone needs sign-in", r.status === 401, r);
r = await call("/field/push", { method: "POST", body: JSON.stringify({ token: TOK }), headers: auth("tok-a") });
check("registering before the kit is activated is refused", r.status === 403 && r.j.needs_activation, r);
await call("/field/status", { headers: auth("tok-a") });   // creates the field tables
sql.prepare("INSERT INTO field_codes (hash, kit, created) VALUES (?, ?, ?)").run(createHash("sha256").update("gvkit:ABCD2345EFGH6789").digest("hex"), "kit-001", Date.now());
r = await call("/field/activate", { method: "POST", body: JSON.stringify({ code: "ABCD2345EFGH6789" }), headers: auth("tok-a") });
check("kit activated", r.status === 200, r);

r = await call("/field/push", { method: "POST", body: JSON.stringify({ token: "not-a-token" }), headers: auth("tok-a") });
check("a token that is not Expo's is refused", r.status === 400, r);
r = await call("/field/push", { method: "POST", body: JSON.stringify({ token: TOK, platform: "android", tz: "Asia/Kolkata" }), headers: auth("tok-a") });
check("a phone registers for alerts", r.status === 200 && r.j.ok, r);
r = await call("/field/push", { method: "POST", body: JSON.stringify({ token: TOK, platform: "android", tz: "Not/AZone" }), headers: auth("tok-a") });
check("registering again is fine (one row, bad time zone replaced)", r.status === 200 &&
  sql.prepare("SELECT COUNT(*) n, MAX(tz) tz FROM field_push").get().n === 1 && sql.prepare("SELECT tz FROM field_push").get().tz === "Asia/Kolkata", sql.prepare("SELECT * FROM field_push").all());
r = await call("/field/push", { method: "GET", headers: auth("tok-a") });
check("GET on /field/push is 405", r.status === 405, r);

// 1. The test notification.
r = await call("/field/push/test", { method: "POST", headers: auth("tok-a") });
check("test alert sends to the registered phone", r.status === 200 && r.j.sent === 1 && sent.length === 1 && sent[0].to === TOK, { r, sent });
await call("/field/push/test", { method: "POST", headers: auth("tok-a") });
await call("/field/push/test", { method: "POST", headers: auth("tok-a") });
r = await call("/field/push/test", { method: "POST", headers: auth("tok-a") });
check("test alerts are rate limited", r.status === 429, r);
sent.length = 0;

// 2. A Hub uploads readings that cross the thresholds.
r = await call("/field/devices", { method: "POST", body: JSON.stringify({ hub: "hub-4f92a0", fw: "1.2.4" }), headers: auth("tok-a") });
const device = r.j.device, key = r.j.key;
const upload = async (readings) => {
  const raw = JSON.stringify({ device, fw: "1.2.4", readings });
  return call("/field/readings", { method: "POST", body: raw,
    headers: { "Content-Type": "application/json", "X-Device": device, "X-Signature": createHmac("sha256", key).update(raw).digest("hex") } });
};
const now = Date.now();
let seq = 1;
r = await upload([
  { dev: "d0e1f2a3b4c5", kind: "node", seq: seq++, ts: now - 60000, vbat_mv: 4000, cal: false,
    v: { dust_ugm3: 75, t_air_c: 38, rh_pct: 30, wbgt_c: 32.5, soil_pct: 25, lux: 50000, p_hpa: 1004 } },
  { dev: "a1b2c3d4e5f6", kind: "tag", seq: seq++, ts: now - 60000, vbat_mv: 3300, cal: true, v: { soil_pct: [30, 15.2, 40], has_t: true, t_soil_c: 29 } },
  { dev: "c0ffee000001", kind: "tag", seq: seq++, ts: now - 5 * 3600e3, vbat_mv: 3000, cal: true, v: { soil_pct: [5, 5, 5] } }   // stale
]);
check("Hub upload stored", r.status === 201, r);

let t = await alertsTick(DB, { now });
const titles = sent.map(m => m.title);
check("dust above 60 is sent", titles.some(x => /^Dust high: 75/.test(x)), titles);
check("WBGT above 31 is sent", titles.some(x => /^Heat stress: WBGT 32\.5/.test(x)), titles);
check("soil below 20 on a Sapling Tag probe is sent, naming the probe", titles.some(x => /^Dry soil: 15 % \(probe 2\)/.test(x)), titles);
check("battery below 3.4 V is sent", titles.some(x => /^Low battery: 3\.30 V/.test(x)), titles);
check("a soil of 25 % raises nothing", !titles.some(x => /Dry soil: 25/.test(x)), titles);
check("a reading 5 hours old raises nothing", !sent.some(m => m.data && m.data.dev === "c0ffee000001"), sent);
check("four alerts in all, on the alerts channel", sent.length === 4 && sent.every(m => m.channelId === "alerts" && m.to === TOK), sent);
check("each alert says sensor, time and calibration", sent.every(m => /calibrated|uncalibrated/.test(m.body) && /hub-4f92a0/.test(m.body)), sent.map(m => m.body));
check("dust says it is an estimate, not only PM2.5", sent.find(m => /Dust/.test(m.title)).body.includes("not only PM2.5"), sent);
check("the Hub is online: no offline alert", !titles.some(x => /offline/.test(x)), titles);

// 3. Sent once: the next tick with the same readings sends nothing.
sent.length = 0;
await alertsTick(DB, { now: now + 5 * 60000 });
check("an alert is not repeated while it lasts", sent.length === 0, sent);
r = await call("/field/alerts", { headers: auth("tok-a") });
check("GET /field/alerts lists the four active alerts", r.status === 200 && r.j.active.length === 4, r);

// 4. Hysteresis: dust falls to 55 (below 60, not below the clear level 50): still on, nothing sent.
await upload([{ dev: "d0e1f2a3b4c5", kind: "node", seq: seq++, ts: now + 6 * 60000, vbat_mv: 4000, cal: false,
  v: { dust_ugm3: 55, wbgt_c: 28, soil_pct: 25 } }]);
await alertsTick(DB, { now: now + 7 * 60000 });
let act = sql.prepare("SELECT akey FROM field_alert_state WHERE active = 1 ORDER BY akey").all().map(x => x.akey);
check("dust at 55 stays on (clears below 50); WBGT at 28 clears", act.includes("pm:d0e1f2a3b4c5") && !act.includes("wbgt:d0e1f2a3b4c5") && sent.length === 0, { act, sent });
// Dust down to 40 clears; up to 70 again is a new alert.
await upload([{ dev: "d0e1f2a3b4c5", kind: "node", seq: seq++, ts: now + 8 * 60000, vbat_mv: 4000, cal: false, v: { dust_ugm3: 40 } }]);
await alertsTick(DB, { now: now + 9 * 60000 });
await upload([{ dev: "d0e1f2a3b4c5", kind: "node", seq: seq++, ts: now + 10 * 60000, vbat_mv: 4000, cal: false, v: { dust_ugm3: 70 } }]);
await alertsTick(DB, { now: now + 11 * 60000 });
check("after clearing, dust over 60 again is sent again", sent.filter(m => /^Dust high: 70/.test(m.title)).length === 1, sent.map(m => m.title));

// 5. The Hub goes silent: offline after 12 minutes, once; back online, once.
sent.length = 0;
const lastSeen = sql.prepare("SELECT last_seen FROM field_devices WHERE id = ?").get(device).last_seen;
await alertsTick(DB, { now: lastSeen + 11 * 60000 });
check("11 minutes of silence is not yet offline", !sent.some(m => /offline/.test(m.title)), sent.map(m => m.title));
await alertsTick(DB, { now: lastSeen + 13 * 60000 });
check("13 minutes of silence: Hub offline is sent", sent.filter(m => m.title === "Hub hub-4f92a0 is offline").length === 1, sent.map(m => m.title));
await alertsTick(DB, { now: lastSeen + 18 * 60000 });
check("offline is not repeated", sent.filter(m => /offline/.test(m.title)).length === 1, sent.map(m => m.title));
sql.prepare("UPDATE field_devices SET last_seen = ? WHERE id = ?").run(lastSeen + 19 * 60000, device);
await alertsTick(DB, { now: lastSeen + 20 * 60000 });
check("back online is sent once", sent.filter(m => m.title === "Hub hub-4f92a0 is back online").length === 1, sent.map(m => m.title));

// 6. A token Expo says is gone is removed.
await call("/field/push", { method: "POST", body: JSON.stringify({ token: TOK2, platform: "ios" }), headers: auth("tok-a") });
deadToken = TOK2;
sql.prepare("UPDATE field_devices SET last_seen = ? WHERE id = ?").run(lastSeen, device);
await alertsTick(DB, { now: lastSeen + 40 * 60000 });
check("a DeviceNotRegistered token is deleted", !sql.prepare("SELECT 1 FROM field_push WHERE token = ?").get(TOK2) && !!sql.prepare("SELECT 1 FROM field_push WHERE token = ?").get(TOK), sql.prepare("SELECT token FROM field_push").all());

// 7. Another account sees none of it; removing a token works only for its owner.
r = await call("/field/alerts", { headers: auth("tok-b") });
check("an account without a kit cannot read alerts", r.status === 403, r);
r = await call("/field/push/remove", { method: "POST", body: JSON.stringify({ token: TOK }), headers: auth("tok-b") });
check("another account cannot remove this phone", r.status === 200 && !!sql.prepare("SELECT 1 FROM field_push WHERE token = ?").get(TOK), r);
r = await call("/field/push/remove", { method: "POST", body: JSON.stringify({ token: TOK }), headers: auth("tok-a") });
check("signing out removes the phone", r.status === 200 && !sql.prepare("SELECT 1 FROM field_push WHERE token = ?").get(TOK), r);
sent.length = 0;
await alertsTick(DB, { now: lastSeen + 60 * 60000 });
check("no phone, no pushes", sent.length === 0, sent);

// 8. conditions() on its own: thresholds exactly at the line do not fire.
const at = conditions([], [{ dev: "x", kind: "node", ts: 1000, cal: true, vbat_mv: ALERT.vbat, v: { dust_ugm3: ALERT.pm, wbgt_c: ALERT.wbgt, soil_pct: ALERT.soil } }], new Set(), 2000, "UTC");
check("values exactly at the thresholds raise nothing (strict > and <)", at.size === 0, [...at.keys()]);

// 9. The cron entry point exists and runs.
let waited = null;
await worker.scheduled({}, env, { waitUntil: p => { waited = p; } });
check("scheduled() hands alertsTick to waitUntil", waited && typeof waited.then === "function");
await waited;

// 10. Unknown paths stay 404, the other routes unchanged.
r = await call("/field/pushx", { headers: auth("tok-a") });
check("an unknown path is still 404", r.status === 404 && r.j.path === "/field/pushx", r);

console.log(fails ? fails + " FAILED" : "all passed");
process.exit(fails ? 1 : 0);
