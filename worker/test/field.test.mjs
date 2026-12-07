// Field-kit routes, run against the real Worker code with an in-memory
// SQLite standing in for D1 (Node 22+ has node:sqlite built in), so no
// wrangler, no network and no account. Run from worker/:
//   node test/field.test.mjs
// It signs uploads exactly as the Hub firmware does (HMAC-SHA256 of the
// raw body, key used as its ASCII text; field-kit/src/hub/main.cpp).
import { DatabaseSync } from "node:sqlite";
import { createHmac } from "node:crypto";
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

// 1. Registering needs a session.
let r = await call("/field/devices", { method: "POST", body: JSON.stringify({ hub: "hub-a1b2c3" }), headers: { "Content-Type": "application/json" } });
check("register without sign-in is 401", r.status === 401, r);

r = await call("/field/devices", { method: "POST", body: JSON.stringify({ hub: "hub-a1b2c3", fw: "1.0.0" }), headers: auth("tok-a") });
check("register returns 201 with a device id and a 64-hex key", r.status === 201 && /^gvk-[0-9a-f]{12}$/.test(r.j.device) && /^[0-9a-f]{64}$/.test(r.j.key), r);
const device = r.j.device, key1 = r.j.key;

// 2. A correctly signed upload is stored; the same batch again adds nothing.
const now = Date.now();
const batch = {
  device, fw: "1.0.0", readings: [
    { t: "reading", hub: "hub-a1b2c3", dev: "a0b1c2d3e4f5", kind: "tag", seq: 7, ts: now - 60000, vbat_mv: 3900, cal: true, lat: 23.02, lon: 72.57,
      v: { soil_pct: [12.5, 30, null], soil_raw: [2600, 2350, 0], t_soil_c: 29.1, has_t: true } },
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
r = await call("/field/latest", { headers: auth("tok-b") });
check("another account sees none of them", r.status === 200 && r.j.readings.length === 0, r);

// 5. Re-registering rotates the key; the old one stops working.
r = await call("/field/devices", { method: "POST", body: JSON.stringify({ hub: "hub-a1b2c3" }), headers: auth("tok-a") });
check("re-register keeps the id and rotates the key", r.status === 200 && r.j.device === device && r.j.key !== key1 && r.j.rotated, r);
const raw2 = JSON.stringify({ ...batch, readings: [{ ...batch.readings[0], seq: 99 }] });
check("old key now refused", (await up(raw2, key1)).status === 401);
check("new key accepted", (await up(raw2, r.j.key)).status === 201);

// 6. The public sapling page: soil only, no owner.
r = await call("/field/sapling/a0b1c2d3e4f5");
check("public sapling page gives soil and no owner", r.status === 200 && Array.isArray(r.j.soil_pct) && !JSON.stringify(r.j).includes("example.com") && !("device" in r.j), r);
r = await call("/field/sapling/ffffffffffff");
check("unknown sapling is 404", r.status === 404, r);

console.log(fails ? fails + " FAILED" : "all passed");
process.exit(fails ? 1 : 0);
