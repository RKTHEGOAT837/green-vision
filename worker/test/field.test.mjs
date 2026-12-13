// Field-kit routes, run against the real Worker code with an in-memory
// SQLite standing in for D1 (Node 22+ has node:sqlite built in), so no
// wrangler, no network and no account. Run from worker/:
//   node test/field.test.mjs
// It signs uploads exactly as the Hub firmware does (HMAC-SHA256 of the
// raw body, key used as its ASCII text; field-kit/src/hub/main.cpp).
import { DatabaseSync } from "node:sqlite";
import { createHmac, createHash } from "node:crypto";
import worker from "../src/index.js";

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

// A signed-in user, as the sign-in flow would have stored it.
sql.prepare("INSERT INTO kv (k, v) VALUES (?, ?)").run("sess:tok-a", JSON.stringify({ email: "owner@example.com", expires: Date.now() + 1e9 }));
sql.prepare("INSERT INTO kv (k, v) VALUES (?, ?)").run("sess:tok-b", JSON.stringify({ email: "other@example.com", expires: Date.now() + 1e9 }));
const auth = t => ({ "Content-Type": "application/json", Authorization: "Bearer " + t });

// 0. Activation. Codes are stored as SHA-256 of "gvkit:" + the 16 characters.
const codeRow = c => createHash("sha256").update("gvkit:" + c).digest("hex");
await worker.fetch(new Request(BASE + "/health"), env);       // nothing created yet
await call("/field/status", { headers: auth("tok-a") });      // creates the tables
sql.prepare("INSERT INTO field_codes (hash, kit, created) VALUES (?, ?, ?)").run(codeRow("ABCD2345EFGH6789"), "kit-001", Date.now());
sql.prepare("INSERT INTO field_codes (hash, kit, created) VALUES (?, ?, ?)").run(codeRow("ZZZZ2345EFGH6789"), "kit-002", Date.now());
let r = await call("/field/status");
check("status needs sign-in", r.status === 401, r);
r = await call("/field/devices", { method: "POST", body: JSON.stringify({ hub: "hub-a1b2c3" }), headers: auth("tok-a") });
check("registering a Hub before activation is refused", r.status === 403 && r.j.needs_activation, r);
r = await call("/field/latest", { headers: auth("tok-a") });
check("reading before activation is refused", r.status === 403 && r.j.needs_activation, r);
r = await call("/field/activate", { method: "POST", body: JSON.stringify({ code: "ABCD-2345-EFGH-0000" }), headers: auth("tok-a") });
check("a wrong code is refused", r.status === 404, r);
r = await call("/field/activate", { method: "POST", body: JSON.stringify({ code: "gv-abcd-2345-efgh-6789" }), headers: auth("tok-a") });
check("the kit's code activates the account (any case, dashes, GV prefix)", r.status === 200 && r.j.activated && r.j.kit === "kit-001", r);
r = await call("/field/activate", { method: "POST", body: JSON.stringify({ code: "ABCD2345EFGH6789" }), headers: auth("tok-a") });
check("entering it again on the same account is fine", r.status === 200, r);
r = await call("/field/activate", { method: "POST", body: JSON.stringify({ code: "ABCD2345EFGH6789" }), headers: auth("tok-b") });
check("the same code on another account is refused", r.status === 409, r);
r = await call("/field/status", { headers: auth("tok-a") });
check("status says activated, with the kit", r.status === 200 && r.j.activated && r.j.kit === "kit-001", r);
check("the code itself is not stored", !JSON.stringify(sql.prepare("SELECT * FROM field_codes").all()).includes("ABCD2345"));

// 1. Registering needs a session.
r = await call("/field/devices", { method: "POST", body: JSON.stringify({ hub: "hub-a1b2c3" }), headers: { "Content-Type": "application/json" } });
check("register without sign-in is 401", r.status === 401, r);

r = await call("/field/devices", { method: "POST", body: JSON.stringify({ hub: "hub-a1b2c3", fw: "1.0.0" }), headers: auth("tok-a") });
check("register returns 201 with a device id and a 64-hex key", r.status === 201 && /^gvk-[0-9a-f]{12}$/.test(r.j.device) && /^[0-9a-f]{64}$/.test(r.j.key), r);
const device = r.j.device, key1 = r.j.key;

// 2. A correctly signed upload is stored; the same batch again adds nothing.
const now = Date.now();
const batch = {
  device, fw: "1.1.0", lan_ip: "192.168.1.42", lan_token: "00112233445566778899aabbccddeeff", readings: [
    { t: "reading", hub: "hub-a1b2c3", dev: "a0b1c2d3e4f5", kind: "tag", seq: 7, ts: now - 60000, vbat_mv: 3900, cal: true, lat: 23.02, lon: 72.57,
      v: { soil_pct: [12.5, 30, null], soil_raw: [2600, 2350, 0], t_soil_c: 29.1, has_t: true },
      ai: { need: "soon", water_in_h: 9.5, driest: 0, faults: 0 } },
    { t: "reading", hub: "hub-a1b2c3", dev: "a0b1c2d3e4f6", kind: "node", seq: 3, ts: null, vbat_mv: 0, cal: false,
      v: { dust_ugm3: 48, t_air_c: 33.2, rh_pct: 41, wbgt_c: 28.4, soil_pct: 22 } },
    { t: "reading", dev: "zz", kind: "tag", seq: 1, v: {} },                       // malformed: skipped
    { t: "reading", dev: "a0b1c2d3e4f5", kind: "tag", seq: 8, ts: now + 864e5, v: { soil_pct: [1, 2, 3] } }  // future clock: server time
  ]
};
const raw = JSON.stringify(batch);
const sign = (k, b) => createHmac("sha256", k).update(b).digest("hex");
const up = (b, k, dev = device) => call("/field/readings", { method: "POST", body: b, headers: { "Content-Type": "application/json", "X-Device": dev, "X-Signature": sign(k, b) } });

r = await up(raw, key1);
check("signed upload is 201, stores 3, skips the malformed one", r.status === 201 && r.j.stored === 3 && r.j.skipped === 1, r);
r = await up(raw, key1);
check("the same upload again stores no duplicates (hub-timed or server-timed)", r.status === 201 && sql.prepare("SELECT COUNT(*) n FROM field_readings").get().n === 3, r);

// 3. Forgeries.
r = await up(raw, "0".repeat(64));
check("wrong key is 401", r.status === 401, r);
r = await call("/field/readings", { method: "POST", body: raw.replace("12.5", "99.5"), headers: { "Content-Type": "application/json", "X-Device": device, "X-Signature": sign(key1, raw) } });
check("altered body with the old signature is 401", r.status === 401, r);
r = await up(raw, key1, "gvk-000000000000");
check("unknown device is 401 (same answer as a bad signature)", r.status === 401 && r.j.error === "bad signature", r);
r = await call("/field/readings", { method: "POST", body: raw, headers: { "Content-Type": "application/json" } });
check("unsigned upload is 401", r.status === 401, r);
const other = JSON.stringify({ ...batch, device: "gvk-111111111111" });
r = await up(other, key1);
check("body naming another device is refused", r.status === 400, r);

// 4. The owner reads them back; nobody else does.
r = await call("/field/latest", { headers: auth("tok-a") });
const tag = r.j.readings && r.j.readings.find(x => x.dev === "a0b1c2d3e4f5" && x.seq === 7);
check("owner's /field/latest has the readings in the Hub's shape", r.status === 200 && r.j.readings.length === 3 && tag && tag.v.soil_pct[0] === 12.5 && tag.cal === true && tag.ts === now - 60000, r.j.readings);
check("a null hub time is stamped by the server and says so", r.j.readings.some(x => x.dev === "a0b1c2d3e4f6" && x.ts_src === "server"), r.j.readings);
check("the device key is never returned by /field/latest", !JSON.stringify(r.j).includes(key1));
check("the Hub's analysis comes back with its reading, not inside the values", r.j.readings.some(x => x.ai && x.ai.need === "soon" && !("_ai" in x.v)), r.j.readings.map(x => x.ai));
check("the Hub's local address and LAN token come back to the owner", r.j.hubs && r.j.hubs[0].lan_ip === "192.168.1.42" && r.j.hubs[0].lan_token === "00112233445566778899aabbccddeeff" && r.j.hubs[0].fw === "1.1.0", r.j.hubs);
sql.prepare("UPDATE field_codes SET redeemed_by = ? WHERE kit = 'kit-002'").run("other@example.com");
r = await call("/field/latest", { headers: auth("tok-b") });
check("another (activated) account sees none of them", r.status === 200 && r.j.readings.length === 0, r);

// 5. Re-registering rotates the key; the old one stops working.
r = await call("/field/devices", { method: "POST", body: JSON.stringify({ hub: "hub-a1b2c3" }), headers: auth("tok-a") });
check("re-register keeps the id and rotates the key", r.status === 200 && r.j.device === device && r.j.key !== key1 && r.j.rotated, r);
const raw2 = JSON.stringify({ ...batch, readings: [{ ...batch.readings[0], seq: 99 }] });
check("old key now refused", (await up(raw2, key1)).status === 401);
check("new key accepted", (await up(raw2, r.j.key)).status === 201);

// 6. One sapling's soil: signed-in only, and no owner in it.
r = await call("/field/sapling/a0b1c2d3e4f5");
check("the sapling view needs sign-in", r.status === 401, r);
r = await call("/field/sapling/a0b1c2d3e4f5", { headers: auth("tok-b") });
check("signed in, it gives soil and no owner", r.status === 200 && Array.isArray(r.j.soil_pct) && !JSON.stringify(r.j).includes("example.com") && !("device" in r.j), r);
r = await call("/field/sapling/ffffffffffff", { headers: auth("tok-b") });
check("unknown sapling is 404", r.status === 404, r);

// 7. Relay: an app forwards what it got from the Hub directly (USB, or the
// Hub's Wi-Fi without internet), so the other apps see it from anywhere.
const relay = (t, body) => call("/field/relay", { method: "POST", body: JSON.stringify(body), headers: auth(t) });
const fresh = Date.now() - 30000;
r = await relay("tok-a", { hub: "hub-a1b2c3", via: "desktop-usb",
  info: { fw: "1.3.0", rssi: -61, queued: 4, devices: 2, max_dev: 48, time: true, key: true, list: [{ dev: "a0b1c2d3e4f5", kind: "tag", age_s: 40, vbat_mv: 3900 }, { dev: "bad", kind: "tag" }] },
  readings: [
    { dev: "a0b1c2d3e4f5", kind: "tag", seq: 200, ts: fresh, cal: true, vbat_mv: 3880, v: { soil_pct: [18, 25, 31] } },
    { dev: "a0b1c2d3e4f5", kind: "tag", seq: 7, ts: now - 60000, cal: true, v: { soil_pct: [99, 99, 99] } },   // the Hub already uploaded this one
    { dev: "a0b1c2d3e4f5", kind: "tag", seq: 201, ts: null, v: { soil_pct: [1, 1, 1] } },                     // no Hub clock: refused
    { dev: "de000000a0a1", kind: "tag", seq: 1, ts: fresh, sim: true, v: { soil_pct: [5, 5, 5] } }             // demo data: refused
  ] });
check("relay stores the new reading and the Hub status, skips the rest", r.status === 201 && r.j.stored === 2 && r.j.skipped === 2 && r.j.status === true, r);
r = await call("/field/latest", { headers: auth("tok-a") });
const rel = r.j.readings.find(x => x.seq === 200);
check("a relayed reading comes back labelled with how it arrived", rel && rel.via === "desktop-usb" && !("_via" in rel.v) && rel.v.soil_pct[0] === 18, rel);
const orig = r.j.readings.find(x => x.seq === 7 && x.dev === "a0b1c2d3e4f5");
check("a reading that arrives both ways is kept once, as the Hub sent it", r.j.readings.filter(x => x.seq === 7 && x.dev === "a0b1c2d3e4f5").length === 1 && orig.v.soil_pct[0] === 12.5 && !orig.via, orig);
const hh = r.j.hubs.find(h => h.hub === "hub-a1b2c3");
check("the Hub's status reaches the account with who heard it", hh.heard && hh.heard.via === "desktop-usb" && hh.heard.info.rssi === -61 && hh.heard.info.list.length === 1 && Date.now() - hh.heard.at < 60000, hh);
check("relayed status does not pretend the Hub checked in itself", hh.last_seen !== hh.heard.at, hh);
r = await relay("tok-b", { hub: "hub-a1b2c3", via: "phone-wifi", readings: [] });
check("relay for a Hub on someone else's account is refused", r.status === 404, r);
r = await relay("tok-a", { hub: "hub-a1b2c3", via: "carrier-pigeon" });
check("relay needs a known route", r.status === 400, r);
r = await call("/field/relay", { method: "POST", body: "{}", headers: { "Content-Type": "application/json" } });
check("relay needs sign-in", r.status === 401, r);

// 8. Settings made in one app reach the others; the newest change wins.
const put = (t, body) => call("/field/state", { method: "PUT", body: JSON.stringify(body), headers: auth(t) });
const t0 = Date.now();
r = await put("tok-a", { by: "phone", changes: { pos: { v: { a0b1c2d3e4f5: { lat: 23.1, lon: 72.6 } }, at: t0 }, names: { v: { a0b1c2d3e4f5: "Neem by the gate" }, at: t0 }, secret: { v: 1, at: t0 } } });
check("settings saved; unknown keys ignored", r.status === 200 && r.j.state.pos.v.a0b1c2d3e4f5.lat === 23.1 && r.j.state.names.by === "phone" && !r.j.state.secret, r);
r = await put("tok-a", { by: "desktop", changes: { names: { v: { a0b1c2d3e4f5: "older edit" }, at: t0 - 5000 } } });
check("an older change does not overwrite a newer one", r.j.state.names.v.a0b1c2d3e4f5 === "Neem by the gate", r.j.state);
r = await put("tok-a", { by: "desktop", changes: { names: { v: { a0b1c2d3e4f5: "Neem, north gate" }, at: t0 + 5000 } } });
r = await call("/field/state", { headers: auth("tok-a") });
check("a newer change wins and every app reads it", r.status === 200 && r.j.state.names.v.a0b1c2d3e4f5 === "Neem, north gate" && r.j.state.names.by === "desktop", r.j);
r = await put("tok-a", { changes: { plan: { v: null, at: Date.now() + 9e9 } } });
await new Promise(res => setTimeout(res, 5));
r = await put("tok-a", { changes: { plan: { v: { ha: 2 }, at: Date.now() + 120e3 } } });
check("a clock far in the future cannot lock a setting", r.j.state.plan.v && r.j.state.plan.v.ha === 2, r.j.state.plan);
r = await call("/field/state", { headers: auth("tok-b") });
check("another account sees none of these settings", r.status === 200 && Object.keys(r.j.state).length === 0, r.j);

// ---- paging: a full kit's week is more than one answer ----
{
  const dev = sql.prepare("SELECT d.id FROM field_devices d WHERE d.owner = (SELECT owner FROM field_devices WHERE hub = 'hub-a1b2c3' LIMIT 1) AND d.hub = 'hub-a1b2c3'").get();
  const before = sql.prepare("SELECT COUNT(*) n FROM field_readings WHERE device = ?").get(dev.id).n;
  const ins = sql.prepare("INSERT INTO field_readings (device, dev, kind, seq, measured_at, ts_src, received, cal, raw_json) VALUES (?, ?, 'tag', ?, ?, 'hub', ?, 1, '{}')");
  const t1 = Date.now();
  sql.exec("BEGIN");
  let n = 0;
  // 48 modules every 15 minutes for 7 days = 32,256, the stress test's week
  for (let t = t1 - 7 * 864e5 + 60000; t < t1; t += 15 * 60000)
    for (let m = 0; m < 48; m++) { ins.run(dev.id, "c0ffee" + String(m).padStart(6, "0"), ++n, t + m * 1000, t1); }
  sql.exec("COMMIT");
  const total = before + n;
  r = await call("/field/latest?days=7", { headers: auth("tok-a") });
  check("without `after` the answer is unchanged (newest 3,000, no paging fields)", r.status === 200 && r.j.readings.length === 3000 && r.j.more === undefined && r.j.next === undefined, { len: r.j.readings && r.j.readings.length, more: r.j.more });
  const seen = new Set(); let after = 0, pages = 0, last;
  do {
    last = await call("/field/latest?days=7&after=" + after, { headers: auth("tok-a") });
    if (last.status !== 200) break;
    for (const x of last.j.readings) seen.add(x.device + "|" + x.dev + "|" + x.seq + "|" + x.ts);
    after = last.j.next; pages++;
  } while (last.j.more && pages < 50);
  check("paging with `after` returns every reading of the week once", seen.size === total && pages === Math.ceil(total / 3000), { seen: seen.size, total, pages });
  r = await call("/field/latest?days=7&after=" + after, { headers: auth("tok-a") });
  check("asking again from the end returns nothing new and keeps the cursor", r.status === 200 && r.j.readings.length === 0 && r.j.more === false && r.j.next === after, { len: r.j.readings.length, next: r.j.next, after });
  ins.run(dev.id, "c0ffee000000", ++n, t1 - 3 * 864e5, Date.now());   // relayed late from a Hub's log
  r = await call("/field/latest?days=7&after=" + after, { headers: auth("tok-a") });
  check("a reading stored late with an old time still comes after the cursor", r.j.readings.length === 1 && r.j.readings[0].ts === t1 - 3 * 864e5, r.j.readings);
  r = await call("/field/latest?days=7&after=0", { headers: auth("tok-b") });
  check("paging never shows another account's readings", r.status !== 200 || r.j.readings.length === 0, { status: r.status, len: r.j && r.j.readings && r.j.readings.length });
  r = await call("/field/latest?days=7&after=abc", { headers: auth("tok-a") });
  check("a bad `after` falls back to the old answer", r.status === 200 && r.j.readings.length === 3000 && r.j.next === undefined, { len: r.j.readings && r.j.readings.length });
}

// ---- rate limits hold when requests arrive together ----
{
  sql.prepare("DELETE FROM rate_hits WHERE k LIKE 'state:%'").run();
  const codes = {};
  await Promise.all(Array.from({ length: 500 }, (_, i) =>
    call("/field/state", { method: "PUT", body: JSON.stringify({ by: "desktop", changes: { names: { v: { a0b1c2d3e4f5: "n" + i }, at: Date.now() } } }), headers: auth("tok-a") })
      .then(x => { codes[x.status] = (codes[x.status] || 0) + 1; })));
  check("500 settings saves at once: exactly 30 accepted (limit 30 a minute)", codes[200] === 30 && codes[429] === 470, codes);
  // Hits older than the window stop counting.
  sql.prepare("UPDATE rate_hits SET t = t - 61000 WHERE k LIKE 'state:%'").run();
  r = await call("/field/state", { method: "PUT", body: JSON.stringify({ by: "phone", changes: { cut: { v: [], at: Date.now() } } }), headers: auth("tok-a") });
  check("a minute later the limit has room again", r.status === 200, r.status);
  sql.prepare("DELETE FROM rate_hits WHERE k LIKE 'relay:%'").run();
  const rc = {};
  await Promise.all(Array.from({ length: 200 }, () =>
    call("/field/relay", { method: "POST", body: JSON.stringify({ hub: "hub-a1b2c3", via: "desktop-usb", readings: [] }), headers: auth("tok-a") })
      .then(x => { const k = x.status === 429 ? "429" : "ok"; rc[k] = (rc[k] || 0) + 1; })));
  check("200 relays at once: exactly 60 let past the limit", rc.ok === 60 && rc["429"] === 140, rc);
}

console.log(fails ? fails + " FAILED" : "all passed");
process.exit(fails ? 1 : 0);
