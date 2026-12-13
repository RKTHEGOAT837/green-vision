// Admin sign-in by email, admin list, API keys, status, kit codes and the
// error log, run against the real Worker code with an in-memory SQLite
// standing in for D1 and Brevo stubbed, so nothing is sent. From worker/:
//   node test/admin.test.mjs
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import worker from "../src/index.js";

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
const DB = {
  prepare: q => stmt(q),
  batch: async list => { sql.exec("BEGIN"); try { list.forEach(s => s._exec()); sql.exec("COMMIT"); } catch (e) { sql.exec("ROLLBACK"); throw e; } return []; }
};
const env = { DB, BREVO_KEY: "test-key-not-real", SENDER_EMAIL: "support@example.org" };

const sent = [];
globalThis.fetch = async (url, init) => {
  if (String(url).startsWith("https://api.brevo.com/v3/smtp/email")) {
    const m = JSON.parse(init.body);
    if (m.to[0].email === "fails@example.com" || /fails@example\.com/.test(JSON.stringify(m.replyTo))) return new Response("boom", { status: 500 });
    sent.push(m); return new Response("{}", { status: 201 });
  }
  throw new Error("unexpected fetch " + url);
};

let ipN = 1;
const call = (path, { method = "GET", body, token, ip } = {}) =>
  worker.fetch(new Request("https://api.test" + path, {
    method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: { "Content-Type": "application/json", "CF-Connecting-IP": ip || "198.51.100." + (ipN++ % 250),
               ...(token ? { Authorization: "Bearer " + token } : {}) }
  }), env).then(async r => ({ status: r.status, j: await r.json() }));

let fails = 0;
const check = (name, ok, extra) => { console.log((ok ? "PASS " : "FAIL ") + name + (ok ? "" : "  " + JSON.stringify(extra))); if (!ok) fails++; };
const kv = k => { const r = sql.prepare("SELECT v FROM kv WHERE k = ?").get(k); return r ? JSON.parse(r.v) : null; };
const putKv = (k, v) => sql.prepare("INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(k, JSON.stringify(v));
const lastMail = () => sent[sent.length - 1];
const codeOf = m => (m.textContent.match(/code: (\d{6})/) || [])[1];
const linkOf = m => decodeURIComponent((m.textContent.match(/#signin=([^\s]+)/) || [])[1] || "");

const OWNER = "owner@example.com", ADMIN2 = "helper@example.com";
putKv("admin:list", [{ email: OWNER, role: "owner", added_by: "setup", at: 1 }]);

async function signIn(email) {
  const n = sent.length;
  const r = await call("/admin/auth/request", { method: "POST", body: { email } });
  if (r.status !== 200 || sent.length !== n + 1) throw new Error("no mail for " + email + " " + JSON.stringify(r));
  const v = await call("/admin/auth/verify", { method: "POST", body: { email, code: codeOf(lastMail()) } });
  return v.j.token;
}

// ---- 1. Email sign-in ----
let r = await call("/admin/auth/request", { method: "POST", body: { email: "stranger@example.com" } });
check("a stranger gets the same answer as an admin", r.status === 200 && r.j.ok, r);
check("...but no mail is sent and nothing is stored", sent.length === 0 && !kv("admcode:stranger@example.com"), sent);
r = await call("/admin/auth/request", { method: "POST", body: { email: "not an email" } });
check("a non-address is refused", r.status === 400, r);

r = await call("/admin/auth/request", { method: "POST", body: { email: " Owner@Example.com " } });
check("an admin's request is accepted", r.status === 200 && r.j.ok, r);
let m = lastMail();
check("one mail, to that admin only", sent.length === 1 && m.to.length === 1 && m.to[0].email === OWNER, m && m.to);
check("it carries a 6-digit code and a sign-in link to the admin page", /^\d{6}$/.test(codeOf(m) || "") &&
  /admin\.html#signin=/.test(m.textContent) && m.htmlContent.includes(codeOf(m)), m.textContent);
check("the code is not stored in plain", !JSON.stringify(kv("admcode:" + OWNER)).includes(codeOf(m)), "");
const code1 = codeOf(m), link1 = linkOf(m);

r = await call("/admin/auth/verify", { method: "POST", body: { email: OWNER, code: code1 === "000000" ? "111111" : "000000" } });
check("a wrong code is refused", r.status === 401, r);
r = await call("/admin/auth/verify", { method: "POST", body: { email: OWNER, code: code1 } });
check("the right code signs in, as owner", r.status === 200 && r.j.token && r.j.role === "owner", r);
let ownerTok = r.j.token;
r = await call("/admin/auth/verify", { method: "POST", body: { email: OWNER, code: code1 } });
check("the code works once", r.status === 401, r);
r = await call("/admin/auth/verify", { method: "POST", body: { link: link1 } });
check("using the code spends the link too", r.status === 401, r);

await call("/admin/auth/request", { method: "POST", body: { email: OWNER } });
m = lastMail();
r = await call("/admin/auth/verify", { method: "POST", body: { link: linkOf(m) } });
check("the link signs in", r.status === 200 && r.j.token, r);
r = await call("/admin/auth/verify", { method: "POST", body: { link: linkOf(m) } });
check("the link works once", r.status === 401, r);
r = await call("/admin/auth/verify", { method: "POST", body: { email: OWNER, code: codeOf(m) } });
check("using the link spends the code too", r.status === 401, r);

// Expiry.
sql.prepare("DELETE FROM kv WHERE k LIKE 'rladm:%'").run(); try { sql.prepare("DELETE FROM rate_hits WHERE k LIKE 'rladm:%'").run(); } catch (e) { /* not created yet */ }
await call("/admin/auth/request", { method: "POST", body: { email: OWNER } });
m = lastMail();
const rec = kv("admcode:" + OWNER); putKv("admcode:" + OWNER, { ...rec, expires: Date.now() - 1 });
r = await call("/admin/auth/verify", { method: "POST", body: { email: OWNER, code: codeOf(m) } });
check("an expired code is refused", r.status === 401, r);
const lk = Object.keys(Object.fromEntries(sql.prepare("SELECT k, v FROM kv WHERE k LIKE 'admlink:%'").all().map(x => [x.k, 1])));
for (const k of lk) { const v = kv(k); putKv(k, { ...v, expires: Date.now() - 1 }); }
r = await call("/admin/auth/verify", { method: "POST", body: { link: linkOf(m) } });
check("an expired link is refused", r.status === 401, r);

// Five wrong codes spend the request.
sql.prepare("DELETE FROM kv WHERE k LIKE 'rladm:%'").run(); try { sql.prepare("DELETE FROM rate_hits WHERE k LIKE 'rladm:%'").run(); } catch (e) { /* not created yet */ }
await call("/admin/auth/request", { method: "POST", body: { email: OWNER } });
m = lastMail();
const wrong = codeOf(m) === "123456" ? "654321" : "123456";
for (let i = 0; i < 5; i++) await call("/admin/auth/verify", { method: "POST", body: { email: OWNER, code: wrong } });
r = await call("/admin/auth/verify", { method: "POST", body: { email: OWNER, code: codeOf(m) } });
check("after five wrong codes the right one no longer works", r.status === 401, r);

// Rate limits.
sql.prepare("DELETE FROM kv WHERE k LIKE 'rladm:%'").run(); try { sql.prepare("DELETE FROM rate_hits WHERE k LIKE 'rladm:%'").run(); } catch (e) { /* not created yet */ }
const n0 = sent.length;
for (let i = 0; i < 3; i++) await call("/admin/auth/request", { method: "POST", body: { email: OWNER } });
r = await call("/admin/auth/request", { method: "POST", body: { email: OWNER } });
check("a fourth email in ten minutes is refused", r.status === 429 && sent.length === n0 + 3, r);
sql.prepare("DELETE FROM kv WHERE k LIKE 'rladm:%'").run(); try { sql.prepare("DELETE FROM rate_hits WHERE k LIKE 'rladm:%'").run(); } catch (e) { /* not created yet */ }
for (let i = 0; i < 10; i++) await call("/admin/auth/request", { method: "POST", body: { email: "x" + i + "@example.com" }, ip: "203.0.113.9" });
r = await call("/admin/auth/request", { method: "POST", body: { email: OWNER }, ip: "203.0.113.9" });
check("an IP asking eleven times in an hour is refused", r.status === 429, r);
for (let i = 0; i < 30; i++) await call("/admin/auth/verify", { method: "POST", body: { email: OWNER, code: "000001" }, ip: "203.0.113.10" });
r = await call("/admin/auth/verify", { method: "POST", body: { email: OWNER, code: "000001" }, ip: "203.0.113.10" });
check("an IP guessing thirty times in an hour is stopped", r.status === 429, r);
sql.prepare("DELETE FROM kv WHERE k LIKE 'rladm:%'").run(); try { sql.prepare("DELETE FROM rate_hits WHERE k LIKE 'rladm:%'").run(); } catch (e) { /* not created yet */ }

// ---- 2. Gate, whoami, status ----
r = await call("/admin/status");
check("status needs sign-in", r.status === 401, r);
r = await call("/admin/whoami", { token: ownerTok });
check("whoami names the owner", r.status === 200 && r.j.user === OWNER && r.j.role === "owner" && r.j.via === "email", r);
r = await call("/admin/users", { token: ownerTok });
check("an email session opens the existing admin routes", r.status === 200 && Array.isArray(r.j.users), r);

// A user, a hub and readings so status has something to count.
putKv("acct:user@example.com", { email: "user@example.com", created: Date.now(), sign_ins: 1, last_seen: Date.now() - 40 * 864e5 });
putKv("idx:accounts", ["user@example.com"]);
putKv("sess:usr1", { email: "user@example.com", expires: Date.now() + 1e9 });
r = await call("/me", { token: "usr1" });
check("a signed-in user's call records activity", r.status === 200 && kv("acct:user@example.com").active_at > Date.now() - 5000, kv("acct:user@example.com"));
await call("/field/status", { token: "usr1" });           // creates the field tables
sql.prepare("INSERT INTO field_devices (id, owner, hub, secret, created, last_seen) VALUES (?,?,?,?,?,?)").run("gvk-aaaaaaaaaaaa", "user@example.com", "hub-1", "s", Date.now(), Date.now() - 60e3);
sql.prepare("INSERT INTO field_readings (device, dev, kind, seq, measured_at, ts_src, received, raw_json) VALUES (?,?,?,?,?,?,?,?)").run("gvk-aaaaaaaaaaaa", "aaaaaaaaaaaa", "node", 1, Date.now(), "hub", Date.now(), "{}");
for (let i = 1; i <= 10; i++) sql.prepare("INSERT INTO field_codes (hash, kit, created) VALUES (?,?,?)").run("h" + i, "kit-" + String(i).padStart(3, "0"), 1);

// A failing shop order is a 502: the error log should catch it.
await call("/shop/order", { method: "POST", body: { name: "Fail Test", email: "fails@example.com", phone: "9876543210",
  address: "1 Some Road", city: "Pune", state: "MH", pin: "411001", items: [{ sku: "hub", qty: 1 }], test: true } });
putKv("patch", { version: "1.9.33", url: "https://x/p.html", sha256: "a".repeat(64), updated: 5 });
putKv("app:notice", { title: "T", message: "M", min: "1.6.3", latest: "1.6.3", updated: 6 });

r = await call("/admin/status", { token: ownerTok });
const st = r.j;
check("status answers", r.status === 200 && st.ok, r);
check("status: patch and notice", st.patch.version === "1.9.33" && st.notice.min === "1.6.3" && st.notice.title === "T", st.notice);
check("status: accounts and active users", st.accounts.total === 1 && st.accounts.active_24h === 1 && st.accounts.with_live_session === 1, st.accounts);
check("status: hubs online and readings", st.field.hubs.total === 1 && st.field.hubs.online_15m === 1 && st.field.readings.total === 1 && st.field.readings.last_24h === 1, st.field);
check("status: kit codes", st.field.codes.total === 10 && st.field.codes.activated === 0, st.field.codes);
check("status: shop orders, with the mail failure", st.shop.total === 1 && st.shop.recent[0].mail_error, st.shop);
check("status: Worker errors caught the 502", st.errors.last_24h >= 1 && st.errors.recent.some(e => e.path === "/shop/order" && e.status === 502), st.errors);
check("status: mail provider", st.mail.provider === "brevo", st.mail);

// ---- 3. The admin list ----
r = await call("/admin/admins", { token: ownerTok });
check("the owner sees the list", r.status === 200 && r.j.admins.length === 1 && r.j.admins[0].email === OWNER, r);
r = await call("/admin/admins", { method: "POST", token: ownerTok, body: { email: OWNER, remove: true } });
check("the last owner cannot be removed", r.status === 400, r);
r = await call("/admin/admins", { method: "POST", token: ownerTok, body: { email: ADMIN2 } });
check("the owner adds an admin", r.status === 200 && r.j.admins.some(a => a.email === ADMIN2 && a.role === "admin"), r);
const helperTok = await signIn(ADMIN2);
check("the new admin can sign in by email", !!helperTok, helperTok);
r = await call("/admin/status", { token: helperTok });
check("an admin reads status", r.status === 200, r);
r = await call("/admin/admins", { method: "POST", token: helperTok, body: { email: "third@example.com" } });
check("an admin (not owner) cannot add admins", r.status === 403, r);
r = await call("/admin/keys", { token: helperTok });
check("an admin (not owner) cannot see API keys", r.status === 403, r);
r = await call("/admin/admins", { method: "POST", token: ownerTok, body: { email: ADMIN2, remove: true } });
check("the owner removes the admin", r.status === 200 && !r.j.admins.some(a => a.email === ADMIN2), r);
r = await call("/admin/status", { token: helperTok });
check("a removed admin's session ends at once", r.status === 401, r);

// ---- 4. API keys (how Claude gets in) ----
r = await call("/admin/keys", { method: "POST", token: ownerTok, body: { name: "Claude", scope: "read", days: 30 } });
check("the owner makes a read key, shown once", r.status === 200 && /^gvak_/.test(r.j.key), r);
const readKey = r.j.key, readId = r.j.id;
check("the key is stored only as a hash", !sql.prepare("SELECT v FROM kv").all().some(x => x.v.includes(readKey)) &&
  !sql.prepare("SELECT k FROM kv").all().some(x => x.k.includes(readKey)), "");
r = await call("/admin/status", { token: readKey });
check("a read key reads status", r.status === 200, r);
r = await call("/admin/users", { token: readKey });
check("a read key reads users", r.status === 200, r);
r = await call("/admin/notice", { method: "POST", token: readKey, body: { title: "x" } });
check("a read key cannot write", r.status === 403, r);
r = await call("/admin/kitcodes", { method: "POST", token: readKey, body: { count: 10 } });
check("a read key cannot make kit codes", r.status === 403, r);
r = await call("/admin/keys", { method: "POST", token: readKey, body: { name: "x" } });
check("a key cannot make keys", r.status === 403, r);
r = await call("/admin/admins", { method: "POST", token: readKey, body: { email: "evil@example.com" } });
check("a key cannot add admins", r.status === 403, r);
r = await call("/admin/admins", { token: readKey });
check("a key does not see who the admins are", r.status === 200 && !("admins" in r.j), r);
r = await call("/admin/keys", { method: "POST", token: ownerTok, body: { name: "Claude write", scope: "write", days: 999 } });
const writeKey = r.j.key;
check("a key lasts at most 90 days", r.status === 200 && r.j.expires <= Date.now() + 90 * 864e5 + 1000, r);
r = await call("/admin/keys", { token: ownerTok });
check("keys are listed without the key", r.status === 200 && r.j.keys.length === 2 && !JSON.stringify(r.j).includes("gvak_"), r);
r = await call("/admin/keys", { method: "POST", token: ownerTok, body: { revoke: readId } });
r = await call("/admin/status", { token: readKey });
check("a revoked key stops working", r.status === 401, r);
r = await call("/admin/status", { token: "gvak_madeup" });
check("a made-up key is refused", r.status === 401, r);

// ---- 5. Kit codes ----
r = await call("/admin/kitcodes", { method: "POST", token: writeKey, body: { count: 10 } });
check("ten codes are made", r.status === 200 && r.j.codes.length === 10, r);
const codes = r.j.codes;
check("they are GV-XXXX-XXXX-XXXX-XXXX from the kit alphabet", codes.every(c => /^GV(-[ABCDEFGHJKMNPQRSTUVWXYZ2-9]{4}){4}$/.test(c.code)), codes);
check("numbering continues after the existing kits", codes[0].kit === "kit-011" && codes[9].kit === "kit-020", codes.map(c => c.kit));
check("all ten are different", new Set(codes.map(c => c.code)).size === 10, "");
const hashOf = c => createHash("sha256").update("gvkit:" + c.replace(/^GV-/, "").replace(/-/g, "")).digest("hex");
check("stored exactly as make_kit_codes.js stores them (hash only)", codes.every(c => sql.prepare("SELECT kit FROM field_codes WHERE hash = ?").get(hashOf(c.code))?.kit === c.kit) &&
  !JSON.stringify(sql.prepare("SELECT * FROM field_codes").all()).includes(codes[0].code.slice(3, 7) + codes[0].code.slice(8, 12)), "");
r = await call("/field/activate", { method: "POST", token: "usr1", body: { code: codes[0].code } });
check("a new code activates the app's field kit", r.status === 200 && r.j.activated && r.j.kit === "kit-011", r);
r = await call("/admin/kitcodes", { token: ownerTok });
check("the list shows it activated, by whom", r.status === 200 && r.j.kits.find(k => k.kit === "kit-011").state === "activated" &&
  r.j.kits.find(k => k.kit === "kit-011").account === "user@example.com", r.j.kits && r.j.kits.slice(0, 3));
r = await call("/admin/kitcodes/revoke", { method: "POST", token: writeKey, body: { kit: "kit-011" } });
check("a kit can be withdrawn", r.status === 200 && r.j.withdrawn === 1, r);
r = await call("/field/status", { token: "usr1" });
check("...which takes the kit off the account", r.status === 200 && !r.j.activated, r);
r = await call("/field/activate", { method: "POST", token: "usr1", body: { code: codes[0].code } });
check("...and the code cannot be used again", r.status === 410, r);
r = await call("/admin/kitcodes", { method: "POST", token: ownerTok, body: { count: 500 } });
check("at most 50 at a time", r.status === 200 && r.j.codes.length === 50, r.status);

// ---- 6. Password sign-in, being retired ----
r = await call("/admin/login", { method: "POST", body: { username: "greenvision-admin", password: "ChangeThisNow!2026" } });
check("the old fallback password no longer works", r.status === 410, r);
env.ADMIN_USER = "u"; env.ADMIN_PASS = "p";
r = await call("/admin/login", { method: "POST", body: { username: "u", password: "p" } });
check("while configured and not retired, the password still signs in", r.status === 200 && r.j.token, r);
const pwTok = r.j.token;
r = await call("/admin/security", { method: "POST", token: pwTok, body: { retire_password: true } });
check("a password session cannot retire anything", r.status === 403, r);
r = await call("/admin/security", { method: "POST", token: ownerTok, body: { retire_password: true } });
check("the owner retires password sign-in", r.status === 200 && r.j.password_login_retired, r);
r = await call("/admin/users", { token: pwTok });
check("...which ends password sessions", r.status === 401, r);
r = await call("/admin/login", { method: "POST", body: { username: "u", password: "p" } });
check("...and refuses the password", r.status === 410, r);
delete env.ADMIN_USER; delete env.ADMIN_PASS;

// ---- 7. Audit and sign-out ----
r = await call("/admin/audit", { token: ownerTok });
const acts = (r.j.events || []).map(e => e.action);
check("the audit log has sign-ins, refusals and changes", r.status === 200 && ["signed in", "sign-in refused", "added administrator",
  "removed administrator", "made API key", "revoked API key", "made kit codes", "withdrew kit codes", "retired password sign-in"].every(a => acts.includes(a)), acts);
check("the audit log holds no codes or keys", !JSON.stringify(r.j).includes(writeKey) && !JSON.stringify(r.j).includes(codes[1].code), "");
const second = await signIn(OWNER);
r = await call("/admin/signout", { method: "POST", token: ownerTok, body: { all: true } });
check("sign out everywhere", r.status === 200 && r.j.ended >= 2, r);
r = await call("/admin/status", { token: second });
check("...ends the other session too", r.status === 401, r);

// ADMIN_EMAILS owners on the Worker can always get in.
env.ADMIN_EMAILS = "rescue@example.com";
const rescue = await signIn("rescue@example.com");
r = await call("/admin/whoami", { token: rescue });
check("an ADMIN_EMAILS address is an owner", r.status === 200 && r.j.role === "owner", r);
r = await call("/admin/admins", { method: "POST", token: rescue, body: { email: "rescue@example.com", remove: true } });
check("...that the page cannot remove", r.status === 400, r);

// ---- 8. Invitations moved from /invite to the admin page ----
r = await call("/invite", { method: "POST", body: { key: "SKKJPWnWu5reNl9UBfrVUUl_n4wQ9htJ", email: "colleague@example.com" } });
check("the old /invite route is retired, even with the old key", r.status === 410 && /admin page/.test(r.j.error), r);
env.INVITE_KEY = "configured-secret";
r = await call("/invite", { method: "POST", body: { key: "configured-secret", email: "colleague@example.com" } });
check("...and with the configured key", r.status === 410, r);
delete env.INVITE_KEY;
check("no account was made by the old route", !kv("acct:colleague@example.com"), "");
r = await call("/admin/invite", { method: "POST", body: { email: "colleague@example.com" } });
check("inviting needs an admin", r.status === 401, r);
r = await call("/admin/invite", { method: "POST", token: writeKey, body: { email: "colleague@example.com" } });
check("an API key cannot send invitations", r.status === 403, r);
let nInv = sent.length;
r = await call("/admin/invite", { method: "POST", token: rescue, body: { email: " Colleague@Example.com ", name: "Meera Iyer", org: "BBMP", note: "Welcome aboard" } });
check("an admin invites a colleague", r.status === 200 && r.j.sent === "colleague@example.com" && r.j.isNew && r.j.edition === "managed", r);
check("one invitation email goes to them", sent.length === nInv + 1 && lastMail().to[0].email === "colleague@example.com" &&
  /access to Green Vision/.test(lastMail().subject) && lastMail().htmlContent.includes("Welcome aboard"), lastMail() && lastMail().subject);
check("their account is created with the profile", kv("acct:colleague@example.com")?.profile?.org === "BBMP" &&
  kv("idx:accounts").includes("colleague@example.com"), kv("acct:colleague@example.com"));
r = await call("/admin/invite", { method: "POST", token: rescue, body: { email: "user@example.com", edition: "open" } });
check("an existing account can be invited again, open edition", r.status === 200 && !r.j.isNew && r.j.edition === "open", r);
await call("/admin/revoke", { method: "POST", token: rescue, body: { email: "colleague@example.com" } });
nInv = sent.length;
r = await call("/admin/invite", { method: "POST", token: rescue, body: { email: "colleague@example.com" } });
check("a revoked account is not re-invited", r.status === 409 && sent.length === nInv, r);
r = await call("/admin/invite", { method: "POST", token: rescue, body: { email: "nope" } });
check("a bad address is refused", r.status === 400, r);
r = await call("/admin/audit", { token: rescue });
check("invitations are audited", r.j.events.some(e => e.action === "invited" && /colleague@example.com/.test(e.detail)), "");
putKv("invites:day:" + new Date().toISOString().slice(0, 10), 50);
r = await call("/admin/invite", { method: "POST", token: rescue, body: { email: "fifty-one@example.com" } });
check("50 invitations a day is the limit", r.status === 429, r);

console.log(fails ? fails + " FAILED" : "all passed");
process.exit(fails ? 1 : 0);
