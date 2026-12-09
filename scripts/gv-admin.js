#!/usr/bin/env node
/* The Green Vision admin API from a terminal, for Claude and for scripts.

     node scripts/gv-admin.js status              how the app is doing (summary)
     node scripts/gv-admin.js status --json       the whole status answer
     node scripts/gv-admin.js get /admin/users    any admin GET
     node scripts/gv-admin.js post /admin/kitcodes/revoke '{"kit":"kit-011"}'

   The key is an API key made by an owner on the admin page (Admins & keys).
   It is read from GV_ADMIN_KEY, or from .claude/gv-admin-key in this repo
   (git-ignored). It is sent only to the API, never printed. A read key can
   read everything; a write key can also change things; no key can manage
   administrators or keys. */
"use strict";
const fs = require("fs");
const path = require("path");

const API = process.env.GV_API || "https://green-vision-api.greenvision-rk.workers.dev";
const KEY_FILE = path.join(__dirname, "..", ".claude", "gv-admin-key");

function key() {
  let k = process.env.GV_ADMIN_KEY || "";
  if (!k && fs.existsSync(KEY_FILE)) k = fs.readFileSync(KEY_FILE, "utf8").trim();
  if (!/^gvak_[A-Za-z0-9_-]{20,}$/.test(k)) {
    console.error("No admin API key. An owner makes one on the admin page (Admins & keys) and saves it to\n  " + KEY_FILE);
    process.exit(2);
  }
  return k;
}

async function call(method, p, body) {
  // "admin/x" works too, and so does Git Bash's rewrite of "/admin/x" into
  // "C:/Program Files/Git/admin/x".
  p = String(p).replace(/^(?:[A-Za-z]:)?[^?]*?\/?(admin\/)/, "/$1");
  if (!/^\/admin\/[a-z/-]+(\?[\w=&%.@-]*)?$/.test(p)) { console.error("path must be /admin/..."); process.exit(2); }
  const r = await fetch(API + p, {
    method,
    headers: { Authorization: "Bearer " + key(), "Content-Type": "application/json", "Cache-Control": "no-cache" },
    body: body === undefined ? undefined : body
  });
  const text = await r.text();
  let j; try { j = JSON.parse(text); } catch { j = { raw: text.slice(0, 300) }; }
  if (!r.ok) { console.error("HTTP " + r.status + ": " + (j.error || text.slice(0, 200))); process.exit(1); }
  return j;
}

const ago = ts => {
  if (!ts) return "never";
  const s = (Date.now() - ts) / 1000;
  return s < 3600 ? Math.round(s / 60) + " min ago" : s < 86400 ? Math.round(s / 3600) + " h ago" : Math.round(s / 86400) + " days ago";
};

(async () => {
  const [cmd, a, b] = process.argv.slice(2);
  if (cmd === "status") {
    const s = await call("GET", "/admin/status");
    if (process.argv.includes("--json")) { console.log(JSON.stringify(s, null, 2)); return; }
    const n = s.notice, f = s.field, ac = s.accounts;
    console.log([
      "Studio patch     " + (s.patch.version || "none") + (s.patch.updated ? " (set " + ago(s.patch.updated) + ")" : ""),
      "Notice           " + (n.killed ? "APP DISABLED" : (n.title || n.message ? "live: " + (n.title || n.message.slice(0, 60)) : "none")) + (n.only ? " (only " + n.only + ")" : ""),
      "Installer floor  " + (n.min || "none") + "   newest " + (n.latest || "-") + "   Mac floor " + (n.min_mac || "none"),
      "Accounts         " + ac.total + " (" + ac.signed_in_ever + " signed in, " + ac.revoked + " revoked)",
      "Active users     " + ac.active_24h + " today, " + ac.active_7d + " this week, " + ac.active_30d + " in 30 days",
      "Hubs             " + f.hubs.online_15m + " online of " + f.hubs.total + ", " + f.hubs.seen_24h + " uploaded today",
      "Readings         " + f.readings.total + " (" + f.readings.last_24h + " today, last " + ago(f.readings.last_received) + ")",
      "Kit codes        " + f.codes.activated + " activated of " + f.codes.total + ", " + f.codes.revoked + " withdrawn",
      "Shop orders      " + s.shop.total + (s.shop.recent[0] ? " (newest " + ago(s.shop.recent[0].at) + ")" : ""),
      "Mail             " + (s.mail.provider || "NO PROVIDER"),
      "Worker errors    " + s.errors.last_24h + " in 24 h" + (s.errors.recent[0] ? " (last: " + s.errors.recent[0].status + " " + s.errors.recent[0].path + ", " + ago(s.errors.recent[0].ts) + ")" : "")
    ].join("\n"));
    return;
  }
  if (cmd === "get" && a) { console.log(show(await call("GET", a))); return; }
  if (cmd === "post" && a) {
    if (b) JSON.parse(b);                                   // refuse bad JSON before sending
    console.log(show(await call("POST", a, b || "{}"))); return;
  }
  if (cmd === "kit-check") return kitCheck();
  console.error("usage: node scripts/gv-admin.js status [--json] | get /admin/<route> | post /admin/<route> '<json>' | kit-check");
  process.exit(2);
})().catch(e => { console.error(String(e.message || e)); process.exit(1); });

/* Never put a working secret on the terminal: kit codes, sign-in tokens
   and links, keys. Labels and states are printed; the secrets are not. */
function show(j) {
  return JSON.stringify(j, (k, v) =>
    (["code", "token", "verify", "deep", "key", "session"].includes(k) && typeof v === "string") ? "[hidden]" : v, 2);
}

/* End-to-end check that a code made by the admin API activates the field
   kit, through the same routes the app calls, then cleans up. Needs a write
   key. Prints only the kit label and each step's result.
     1 make one code (kept in memory only)
     2 make a test account and a session for it (/admin/signin-link, then
       /auth/exchange: no email is sent for a first sign-in)
     3 /field/activate with the code -> activated, and /field/status agrees
     4 withdraw the kit -> the account loses it and the code is refused
     5 revoke the test account */
async function kitCheck() {
  const TEST = "gv-kit-check-" + Date.now().toString(36) + "@example.com";
  let ok = true;
  const step = (name, pass, extra) => { console.log((pass ? "PASS " : "FAIL ") + name + (pass || !extra ? "" : "  " + extra)); if (!pass) ok = false; };
  const user = (method, p, body, sess) => fetch(API + p, { method, headers: { "Content-Type": "application/json", Authorization: "Bearer " + sess },
    body: body ? JSON.stringify(body) : undefined }).then(async r => ({ status: r.status, j: await r.json().catch(() => ({})) }));

  const made = await call("POST", "/admin/kitcodes", JSON.stringify({ count: 1 }));
  const { kit, code } = made.codes[0];
  step("made one code: " + kit, /^GV(-[A-Z0-9]{4}){4}$/.test(code));
  const state = require("crypto").randomBytes(24).toString("hex");
  const link = await call("POST", "/admin/signin-link", JSON.stringify({ email: TEST, state }));
  const ex = await fetch(API + "/auth/exchange", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: link.token, state }) }).then(r => r.json());
  step("test account signed in (" + TEST + ")", !!ex.session, ex.error);
  try {
    let r = await user("GET", "/field/status", null, ex.session);
    step("before: field kit not activated", r.status === 200 && !r.j.activated, JSON.stringify(r.j));
    r = await user("POST", "/field/activate", { code }, ex.session);
    step("the new code activates the field kit", r.status === 200 && r.j.activated && r.j.kit === kit, JSON.stringify(r.j));
    r = await user("GET", "/field/status", null, ex.session);
    step("status says activated with " + kit, r.status === 200 && r.j.activated && r.j.kit === kit, JSON.stringify(r.j));
  } finally {
    const w = await call("POST", "/admin/kitcodes/revoke", JSON.stringify({ kit }));
    step("withdrew " + kit, w.withdrawn === 1);
    let r = await user("GET", "/field/status", null, ex.session);
    step("after: the account no longer has the kit", r.status === 200 && !r.j.activated, JSON.stringify(r.j));
    r = await user("POST", "/field/activate", { code }, ex.session);
    step("after: the code is refused", r.status === 410, r.status);
    const rv = await call("POST", "/admin/revoke", JSON.stringify({ email: TEST, revoked: true, reason: "kit-check test account" }));
    step("test account revoked", rv.revoked === true);
  }
  console.log(ok ? "kit-check passed" : "kit-check FAILED");
  process.exitCode = ok ? 0 : 1;
}
