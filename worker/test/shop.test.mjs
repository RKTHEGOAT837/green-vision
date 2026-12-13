// Shop order route, run against the real Worker code with an in-memory
// SQLite standing in for D1 and Brevo's HTTP API stubbed, so nothing is
// sent and no account is needed. Run from worker/:
//   node test/shop.test.mjs
import { DatabaseSync } from "node:sqlite";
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
const DB = { prepare: q => stmt(q),
  batch: async list => { sql.exec("BEGIN"); try { list.forEach(s => s._exec()); sql.exec("COMMIT"); } catch (e) { sql.exec("ROLLBACK"); throw e; } return []; } };
const env = { DB, BREVO_KEY: "test-key-not-real", SENDER_EMAIL: "support@example.org" };

const sent = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (String(url).startsWith("https://api.brevo.com/")) { sent.push(JSON.parse(init.body)); return new Response("{}", { status: 201 }); }
  return realFetch(url, init);
};

const call = (body, ip = "203.0.113.7") =>
  worker.fetch(new Request("https://api.test/shop/order", {
    method: "POST", headers: { "Content-Type": "application/json", "CF-Connecting-IP": ip }, body: JSON.stringify(body)
  }), env).then(async r => ({ status: r.status, j: await r.json() }));

let fails = 0;
const check = (name, ok, extra) => { console.log((ok ? "PASS " : "FAIL ") + name + (ok ? "" : "  " + JSON.stringify(extra))); if (!ok) fails++; };

const good = {
  name: "Test Customer", email: "buyer@example.com", phone: "+91 98765 43210",
  address: "12 Example Road\nNear the park", city: "Pune", state: "Maharashtra", pin: "411001",
  items: [{ sku: "hub", qty: 1 }, { sku: "tag_a", qty: 2 }, { sku: "hub", qty: 1 }], note: "Please call after 5 pm", test: true,
  card_number: "4111111111111111"
};

let r = await call(good);
check("a valid order is accepted", r.status === 200 && r.j.ok && /^GV-\d{6}-[0-9A-F]{6}$/.test(r.j.order), r);
check("exactly one email is sent", sent.length === 1, sent.length);
const m = sent[0] || {};
check("it goes to the support address only", m.to && m.to.length === 1 && m.to[0].email === "support@example.org", m.to);
check("Reply-To is the customer", m.replyTo && m.replyTo.email === "buyer@example.com", m.replyTo);
check("a test order is marked TEST in the subject and body", /^TEST — /.test(m.subject) && /TEST ORDER/.test(m.textContent), m.subject);
check("contact details are in the email", ["Test Customer", "buyer@example.com", "+91 98765 43210", "12 Example Road", "Pune", "Maharashtra", "411001"].every(s => m.textContent.includes(s)), m.textContent);
check("items are merged and counted", m.textContent.includes("2 × Hub") && m.textContent.includes("2 × Sapling Tag A") && /\(4 items\)/.test(m.subject), m.textContent);
check("extra fields (a card number) are never forwarded", !JSON.stringify(m).includes("4111"), "");
const stored = JSON.parse(sql.prepare("SELECT v FROM kv WHERE k = ?").get("order:" + r.j.order).v);
check("the order is stored without extra fields", stored.email === "buyer@example.com" && !("card_number" in stored), stored);
check("HTML is escaped", (await call({ ...good, email: "x2@example.com", name: "<b>Eve</b>" }, "198.51.100.1")).status === 200 && !sent[1].htmlContent.includes("<b>Eve</b>") && sent[1].htmlContent.includes("&lt;b&gt;Eve"), "");

const bad = async (name, patch) => { const n = sent.length; const x = await call({ ...good, ...patch }, "192.0.2." + Math.floor(Math.random() * 250)); check(name, x.status === 400 && sent.length === n, x); };
await bad("no name is refused", { name: "" });
await bad("a bad email is refused", { email: "not-an-email" });
await bad("a bad phone is refused", { phone: "12ab" });
await bad("no address is refused", { address: "" });
await bad("no PIN is refused", { pin: "" });
await bad("no items is refused", { items: [] });
await bad("an unknown item is refused", { items: [{ sku: "laptop", qty: 1 }] });
await bad("a zero quantity is refused", { items: [{ sku: "hub", qty: 0 }] });
await bad("a fractional quantity is refused", { items: [{ sku: "hub", qty: 1.5 }] });
await bad("a huge quantity is refused", { items: [{ sku: "hub", qty: 51 }] });
await bad("a very long note is refused", { note: "x".repeat(1001) });

let n = sent.length;
r = await call({ ...good, website: "http://spam" }, "192.0.2.200");
check("the hidden bot field looks accepted but sends nothing", r.status === 200 && sent.length === n, r);

n = sent.length;
const ip = "203.0.113.99";
const res = [];
for (let i = 0; i < 4; i++) res.push((await call({ ...good, email: "rl" + i + "@example.com" }, ip)).status);
check("one IP gets 3 orders per 10 minutes, then 429", res.join() === "200,200,200,429" && sent.length === n + 3, res);

n = sent.length;
const res2 = [];
for (let i = 0; i < 4; i++) res2.push((await call({ ...good, email: "same@example.com" }, "198.18.0." + i)).status);
check("one email gets 3 orders per hour, then 429", res2.join() === "200,200,200,429" && sent.length === n + 3, res2);

r = await call({ ...good, test: false, email: "real@example.com" }, "198.18.1.1");
check("a normal order is not marked TEST", r.status === 200 && r.j.test === false && !/TEST/.test(sent[sent.length - 1].subject), sent[sent.length - 1].subject);

const pre = await worker.fetch(new Request("https://api.test/shop/order", { method: "OPTIONS" }), env);
check("CORS preflight is answered", pre.status === 204 && pre.headers.get("access-control-allow-origin") === "*", pre.status);

console.log(fails ? fails + " FAILED" : "all passed");
process.exit(fails ? 1 : 0);
