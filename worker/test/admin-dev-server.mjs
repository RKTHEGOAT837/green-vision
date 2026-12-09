// Local stand-in for trying the admin page: serves C:/gvrel/docs (or the
// folder in GV_DOCS) and answers API calls with the real Worker code over an
// in-memory SQLite. Brevo is stubbed: mail is kept in memory and shown at
// /__mail (newest last), so nothing is ever sent. From worker/:
//   node test/admin-dev-server.mjs            (port 8790)
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/index.js";

const PORT = +(process.env.PORT || 8790);
const DOCS = process.env.GV_DOCS || "C:/gvrel/docs";
const sql = new DatabaseSync(":memory:");
sql.exec("CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
function stmt(q, args = []) {
  return {
    bind: (...a) => stmt(q, a),
    run: async () => { const r = sql.prepare(q).run(...args); return { success: true, meta: { changes: r.changes, last_row_id: r.lastInsertRowid } }; },
    first: async () => sql.prepare(q).get(...args) || null,
    all: async () => ({ results: sql.prepare(q).all(...args) }),
    _exec: () => sql.prepare(q).run(...args)
  };
}
const DB = { prepare: q => stmt(q), batch: async l => { sql.exec("BEGIN"); try { l.forEach(s => s._exec()); sql.exec("COMMIT"); } catch (e) { sql.exec("ROLLBACK"); throw e; } return []; } };
const env = { DB, BREVO_KEY: "stub", SENDER_EMAIL: "support@example.org", ADMIN_PAGE: `http://localhost:${PORT}/admin.html` };
const put = (k, v) => sql.prepare("INSERT INTO kv (k, v) VALUES (?, ?)").run(k, JSON.stringify(v));

// Sample data: one owner, two users, a hub, readings, kits, an order, a patch.
const now = Date.now();
put("admin:list", [{ email: "owner@example.com", role: "owner", added_by: "setup", at: now }]);
put("acct:asha@example.com", { email: "asha@example.com", created: now - 9e9, sign_ins: 4, last_seen: now - 2e8, active_at: now - 3e6, profile: { name: "Asha Rao", org: "Pune Municipal Corporation", city: "Pune", state: "Maharashtra" } });
put("acct:vikram@example.com", { email: "vikram@example.com", created: now - 5e9, sign_ins: 0, profile: { name: "Vikram S" } });
put("idx:accounts", ["asha@example.com", "vikram@example.com"]);
put("sess:demo", { email: "asha@example.com", expires: now + 1e9 });
put("patch", { version: "1.9.33", url: "https://rkthegoat837.github.io/green-vision-releases/patch/studio-1.9.33.html", sha256: "a".repeat(64), bytes: 912000, updated: now - 8e7 });
put("app:notice", { title: "Green Vision 1.6.3 is required", message: "Field kit support.", latest: "1.6.3", min: "1.6.3", min_mac: "1.6.3", updated: now - 2e8 });
put("idx:orders", ["GV-261208-2714EA"]);
put("order:GV-261208-2714EA", { id: "GV-261208-2714EA", at: now - 9e7, test: true, name: "Test Customer", email: "buyer@example.com", city: "Pune", items: [{ sku: "kit", name: "Complete field kit", qty: 1 }] });
await worker.fetch(new Request("http://x/field/status", { headers: { Authorization: "Bearer demo" } }), env);
sql.prepare("INSERT INTO field_devices (id, owner, hub, secret, fw, created, last_seen) VALUES (?,?,?,?,?,?,?)").run("gvk-0123456789ab", "asha@example.com", "hub-7f3a21", "s", "1.2.4", now - 6e8, now - 120e3);
sql.prepare("INSERT INTO field_readings (device, dev, kind, seq, measured_at, ts_src, received, raw_json) VALUES (?,?,?,?,?,?,?,?)").run("gvk-0123456789ab", "aaaaaaaaaaaa", "node", 1, now - 1e5, "hub", now - 1e5, "{}");
for (let i = 1; i <= 10; i++) sql.prepare("INSERT INTO field_codes (hash, kit, created, redeemed_by, redeemed_at) VALUES (?,?,?,?,?)").run("seed" + i, "kit-" + String(i).padStart(3, "0"), now - 2e8, i === 1 ? "asha@example.com" : null, i === 1 ? now - 1e8 : null);

const mail = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const u = String(url);
  if (u === "https://api.brevo.com/v3/smtp/email") { const m = JSON.parse(init.body); mail.push({ to: m.to[0].email, subject: m.subject, text: m.textContent }); return new Response("{}", { status: 201 }); }
  if (u.startsWith("https://api.brevo.com/v3/account")) return Response.json({ email: "support@example.org", relay: { enabled: true }, plan: [{ type: "free", credits: 300, creditsType: "sendLimit" }] });
  if (u.startsWith("https://api.brevo.com/v3/senders")) return Response.json({ senders: [{ email: "support@example.org", active: true }] });
  if (u.startsWith("https://api.brevo.com/v3/smtp/blockedContacts")) return Response.json({ contacts: [] });
  if (u.startsWith("https://api.brevo.com/v3/smtp/statistics/events")) return Response.json({ events: [{ date: new Date(now - 6e5).toISOString(), event: "delivered", email: "asha@example.com" }] });
  if (u.startsWith("https://api.brevo.com/v3/smtp/statistics/aggregatedReport")) return Response.json({ requests: 12 });
  return realFetch(url, init);
};

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".png": "image/png", ".css": "text/css", ".svg": "image/svg+xml" };
http.createServer(async (req, res) => {
  const u = new URL(req.url, "http://localhost:" + PORT);
  if (u.pathname === "/__mail") { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify(mail)); }
  const file = path.join(DOCS, decodeURIComponent(u.pathname));
  if (req.method === "GET" && file.startsWith(path.normalize(DOCS)) && fs.existsSync(file) && fs.statSync(file).isFile()) {
    res.writeHead(200, { "content-type": TYPES[path.extname(file)] || "application/octet-stream" });
    return res.end(fs.readFileSync(file));
  }
  const chunks = []; for await (const c of req) chunks.push(c);
  const body = chunks.length ? Buffer.concat(chunks) : undefined;
  const r = await worker.fetch(new Request("http://localhost:" + PORT + req.url, { method: req.method, headers: req.headers, body: req.method === "GET" || req.method === "HEAD" ? undefined : body }), env);
  res.writeHead(r.status, Object.fromEntries(r.headers));
  res.end(Buffer.from(await r.arrayBuffer()));
}).listen(PORT, "127.0.0.1", () => console.log("admin dev server on http://localhost:" + PORT + "/admin.html (owner@example.com)"));
