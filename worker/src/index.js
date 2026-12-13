/* =====================================================================
   Green Vision account API - Cloudflare Worker
   =====================================================================
   Ported from the Netlify function, which ran out of credits mid-cycle and
   took production deploys down with it. Netlify meters builds, bandwidth and
   invocations against one 300-credit allowance; this runs on 100,000
   requests a day that reset every day and cost nothing.

   The routes are unchanged. Storage is D1 behind the same key/value helpers,
   configuration comes from `env` instead of `process.env`, and the mail path
   is Brevo's HTTP API because a Worker cannot open an SMTP socket - the
   Gmail transport simply cannot exist here.

   Bindings expected:
     DB                D1 database (see schema.sql)
     BREVO_KEY         Brevo API key            (secret)
     ADMIN_USER        admin username           (secret)
     ADMIN_PASS        admin password           (secret)
     INVITE_KEY        no longer used: invitations are sent from the admin page
     SENDER_EMAIL      verified Brevo sender
     SITE_URL          the studio, for email images
     DOWNLOAD_URL      the page people are sent to
     DOWNLOAD_FILE     the installer itself
   ===================================================================== */

/* base64url from Web Crypto, since Workers have neither Buffer nor
   randomBytes. 32 bytes, the same length the Netlify version used. */
/* Set once per request by fetch(), before any route runs.

   These are `let`, not `const`, and they are ASSIGNED per request rather
   than initialised at module load. A Worker evaluates the module once and
   then serves many requests from it, so a `const SENDER = ENV.SENDER_EMAIL`
   at the top level runs before any request exists: it threw on deploy,
   because ENV was not yet defined, and had it not thrown it would have
   captured the fallback for the lifetime of the isolate and ignored every
   configured value thereafter. */
let ENV = {};
// Push alerts for the phone app (mobile/): routes and the 5-minute cron.
import { pushRoute, alertsTick } from "./push.js";
import { assistantRoute } from "./assistant.js";
let DB = null;
let SENDER, SITE, DOWNLOAD, DOWNLOAD_FILE, DOWNLOAD_MANAGED;

function readEnv(env) {
  ENV = env;
  DB = env.DB;
  SENDER = env.SENDER_EMAIL || "greenvision.support@gmail.com";
  /* The email header logo lives here. This was the old Netlify host, which
     still answered but is a site this project no longer maintains - and
     whose free allowance it had already exhausted once, which is why the
     API moved to Cloudflare in the first place. An email's logo outliving
     the deployment it points at is how a brand mark quietly turns into a
     broken-image icon in somebody's inbox months later.

     The GitHub Pages site that already serves the download pages now holds
     the mark under /brand/ as well, so this is one host fewer to keep
     alive for the whole product. */
  SITE = env.SITE_URL || "https://green-vision-india.netlify.app";
  DOWNLOAD = env.DOWNLOAD_URL || "https://rkthegoat837.github.io/green-vision-releases/";
  // The filename is part of the path even under /releases/latest/, so this
  // fallback pins a version and has to move with the release. It said 1.0.0
  // after 1.0.1 shipped and was a 404.
  DOWNLOAD_FILE = env.DOWNLOAD_FILE ||
    "https://github.com/RKTHEGOAT837/green-vision-releases/releases/latest/download/GreenVision-1.2.2-x64.exe";
  /* The managed edition - the same app with an account required for
     anything at all. It is what invitations point at, because revoking
     somebody's account only removes their access in the build where an
     account is what their access consists of. The open edition runs its
     whole analysis from an engine and a map index on the reader's own
     disk, so taking the account away there leaves a working planner. */
  /* The PAGE, not a versioned filename.

     This used to name the asset directly -
     .../releases/latest/download/GreenVision-Managed-1.2.2-x64.exe - and
     `latest/download/<name>` only resolves while an asset of that exact
     name is still in the newest release. The moment 1.3.0 shipped, that
     URL began returning 404, and it is the link inside every invitation
     email: a colleague invited to the managed build would have been sent
     to a dead download with no way to tell it from a broken account.

     managed.html reads the release from the GitHub API and resolves the
     managed asset itself, so it cannot go stale on the next release. */
  DOWNLOAD_MANAGED = env.DOWNLOAD_MANAGED ||
    "https://rkthegoat837.github.io/green-vision-releases/managed.html";
}

function randomToken() {
  const b = new Uint8Array(32);
  crypto.getRandomValues(b);
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}


const STORE = "greenvision";

/* Anything the app might be served from. The desktop app runs on file://,
   which sends `Origin: null`, so "*" is the only value that works for it -
   and every route that matters is already gated on a bearer session, which
   an attacker's page cannot read out of the app's storage. */
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,PUT,DELETE,OPTIONS",
  /* X-GV-Filename carries the name of an uploaded review clip, because the
     file itself is the request body and there is nowhere else to put it.
     A custom header makes the browser send a preflight, and a preflight
     that does not name the header is refused before the request is ever
     made - which surfaces as "Failed to fetch" with nothing in the
     Worker's log, because the Worker was never asked. */
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-GV-Filename, X-Team-Key, X-GV-Client",
  "Access-Control-Max-Age": "86400"
};

const LIMITS = {
  library: 60, projects: 60, chats: 400, history: 60,
  bodyBytes: 900000
};
const TOKEN_TTL_MS = 15 * 60 * 1000;
const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const SESSION_TTL_MS = 90 * 24 * 60 * 60 * 1000;

const json = (status, obj) =>
  new Response(JSON.stringify(obj), {
    status, headers: { ...CORS, "content-type": "application/json" }
  });
const html = (status, s) =>
  new Response(s, {
    status, headers: { ...CORS, "content-type": "text/html; charset=utf-8" }
  });

/* The team feed's live view, for teammates who are not in a Claude session.
   The key is typed once and kept in this browser only; every event is put
   on the page with textContent, never as markup, because the text comes
   from whoever holds the key. */
const TEAM_LIVE_PAGE = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Green Vision team feed</title><style>
body{margin:0;background:#0D1A17;color:#E6F0EC;font:15px/1.5 system-ui,Segoe UI,Arial,sans-serif}
main{max-width:760px;margin:0 auto;padding:24px 16px}h1{font-size:20px;margin:0 0 4px}p.s{color:#9FB5AC;margin:0 0 18px;font-size:13px}
.e{background:#132A23;border-left:3px solid #2FD69B;border-radius:8px;padding:10px 14px;margin:0 0 8px}
.m{font-size:12px;color:#9FB5AC}.w{color:#A7F3D0;font-weight:700}.f{font-family:Consolas,monospace;font-size:12px;color:#9FB5AC;word-break:break-all}
form{display:flex;gap:8px;margin:0 0 18px}input{flex:1;padding:9px;border-radius:8px;border:1px solid #2A4A40;background:#08110E;color:#E6F0EC}
button{padding:9px 14px;border:0;border-radius:8px;background:#2FD69B;color:#08110E;font-weight:700}</style></head><body><main>
<h1>Green Vision team feed</h1><p class="s" id="st">Live: what each teammate's Claude is doing. Updates every 3 seconds.</p>
<form id="k" hidden><input id="ki" type="password" placeholder="Team key" autocomplete="off"><button>Open</button></form>
<div id="list"></div></main><script>
let key="";try{key=localStorage.getItem("gvTeamKey")||""}catch(e){}
let since=0;const list=document.getElementById("list"),st=document.getElementById("st"),f=document.getElementById("k");
f.onsubmit=e=>{e.preventDefault();key=document.getElementById("ki").value.trim();try{localStorage.setItem("gvTeamKey",key)}catch(e){}f.hidden=true;since=0;list.textContent="";tick()};
function add(ev){const d=document.createElement("div");d.className="e";const m=document.createElement("div");m.className="m";
const w=document.createElement("span");w.className="w";w.textContent=ev.who;m.append(w," \\u00b7 "+ev.kind+" \\u00b7 "+new Date(ev.ts).toLocaleString());
const t=document.createElement("div");t.textContent=ev.text;d.append(m,t);if(ev.files&&ev.files.length){const fl=document.createElement("div");fl.className="f";fl.textContent=ev.files.join("  ");d.append(fl)}
list.prepend(d)}
async function tick(){if(!key){f.hidden=false;return}
try{const r=await fetch("/team/events?since="+since+"&limit=100",{headers:{"X-Team-Key":key}});
if(r.status===401){st.textContent="Wrong team key.";try{localStorage.removeItem("gvTeamKey")}catch(e){}key="";f.hidden=false;return}
const j=await r.json();(j.events||[]).forEach(ev=>{add(ev);since=Math.max(since,ev.id)});st.textContent="Live \\u00b7 last checked "+new Date().toLocaleTimeString()}catch(e){st.textContent="Offline, retrying\\u2026"}
setTimeout(tick,3000)}tick();
</script></body></html>`;

const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const isEmail = e => /^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/.test(e);

/* Compare two dotted versions. -1, 0, 1. Missing parts read as zero, so
   "1.4" and "1.4.0" are the same version, and anything unparseable sorts
   low rather than throwing - a malformed version must not be able to make
   the patch check fail closed in the wrong direction. */
function cmpVer(a, b) {
  const pa = String(a || "").split(".").map(n => parseInt(n, 10) || 0);
  const pb = String(b || "").split(".").map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0, y = pb[i] || 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

/* ---------- storage helpers ----------

   One table, key to JSON. The routes were written against a key/value store
   and stay that way; D1 is simply a more durable one with a free tier that
   does not expire. Everything is upserted, because "save this" is the only
   write the routes ever make. */
async function get(key) {
  try {
    const r = await DB.prepare("SELECT v FROM kv WHERE k = ?").bind(key).first();
    return r ? JSON.parse(r.v) : null;
  } catch { return null; }
}
async function set(key, value) {
  await DB.prepare("INSERT INTO kv (k, v) VALUES (?, ?) " +
                   "ON CONFLICT(k) DO UPDATE SET v = excluded.v")
          .bind(key, JSON.stringify(value)).run();
}
async function del(key) {
  try { await DB.prepare("DELETE FROM kv WHERE k = ?").bind(key).run(); }
  catch { /* gone */ }
}

/* Expiry is ours to enforce: Blobs has no TTL. A record past its window is
   absent, and is deleted on the way out so the store does not grow
   forever. */
async function getFresh(key) {
  const rec = await get(key);
  if (!rec) return null;
  if (rec.expires && Date.now() > rec.expires) { await del(key); return null; }
  return rec;
}

/* ---------- email ---------- */

const SENDER_NAME = "Green Vision";

/* Where a reply goes.

   These are transactional emails, so the temptation is a no-reply address.
   That is the wrong call here: the people receiving them are colleagues and
   reviewers being invited to try an unsigned installer, and the single most
   likely reply is "Windows blocked this, is it safe?". Bouncing that into a
   void is worse than answering it.

   Left unset, both providers default Reply-To to the sender, which already
   happens to be a real monitored mailbox. It is set explicitly anyway so
   that pointing SENDER_EMAIL at a domain address later - one that is not an
   inbox - does not silently start dropping replies. */
function replyTo() { return ENV.REPLY_TO || SENDER; }

/* What a revoked account is told, in one place so that the three routes that
   can hit it - asking for a link, exchanging a token, and every authenticated
   route - all say exactly the same thing.

   `support` travels with it so the app can offer an appeal without shipping
   an address of its own. The installer is on people's machines and cannot be
   edited; the support address can change, and when it does the app should
   follow rather than mail somewhere nobody reads.

   The reason is deliberately optional and never invented. An administrator
   who gave one has said something the person should see; one who did not has
   not, and filling in a plausible-sounding reason on their behalf would put
   words in their mouth. */
function revokedBody(acct) {
  return {
    error: "revoked",
    revoked: true,
    email: acct.email || null,
    reason: acct.revoked_reason || null,
    at: acct.revoked_at || null,
    support: replyTo()
  };
}

/* Brevo over HTTP, and only that.

   The Netlify build sent through Gmail SMTP, which was the right answer
   there: no third-party mail service, and a free Google account relays 500
   messages a day. It cannot come across. A Worker has no TCP sockets to
   arbitrary ports, so there is no way to speak SMTP from here at all - the
   transport is absent, not merely awkward.

   Brevo is the replacement because it needs no domain: a single sender
   address is verified by clicking a link, which suits an account that is
   already just a Gmail address. Free tier is 300 messages a day, well past
   what sign-in links and invitations use. */
async function sendMail({ to, subject, html: body, text, reply }) {
  /* `reply` is for mail that goes TO the support inbox on someone else's
     behalf (a shop order): pressing Reply there should answer the customer,
     not loop back into the inbox it came from. Everything else keeps the
     support address. */
  const rt = reply && reply.email ? reply : { email: replyTo(), name: SENDER_NAME };
  if (ENV.BREVO_KEY) {
    const r = await fetch("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: { "api-key": ENV.BREVO_KEY, "content-type": "application/json" },
      body: JSON.stringify({
        sender: { email: SENDER, name: SENDER_NAME },
        replyTo: rt,
        to: [{ email: to }], subject, htmlContent: body, textContent: text
      })
    });
    if (!r.ok) throw new Error("Brevo " + r.status + " " + (await r.text()).slice(0, 200));
    return "brevo";
  }
  if (ENV.RESEND_KEY) {
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: "Bearer " + ENV.RESEND_KEY,
                 "content-type": "application/json" },
      body: JSON.stringify({ from: SENDER_NAME + " <" + SENDER + ">",
                             reply_to: rt.email,
                             to: [to], subject, html: body, text })
    });
    if (!r.ok) throw new Error("Resend " + r.status + " " + (await r.text()).slice(0, 200));
    return "resend";
  }
  const e = new Error("no email provider configured");
  e.code = "NO_MAILER";
  throw e;
}

/* ---------- the branded emails ---------- */

/* Two URLs, because they are two different things.

   DOWNLOAD is the page a person is sent to - branded, in plain English, with
   the SmartScreen warning explained before they meet it. It is what goes in
   emails and in the app's update prompt.

   DOWNLOAD_FILE is where the bytes actually are: a GitHub release asset.
   GitHub does not meter bandwidth on those, and the installer is 178 MB, so
   every colleague who downloaded it from the web host was spending that
   site's allowance. The page is a few kilobytes; the file is not on it. */



const SHELL = (inner, pre) => `<!doctype html><html><body style="margin:0;padding:0;background:#f2f5f3;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${esc(pre)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f2f5f3;padding:32px 12px;">
<tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#fff;border-radius:16px;border:1px solid #dfe6e1;overflow:hidden;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;">
<tr><td style="padding:26px 28px 8px;">
<table role="presentation" cellpadding="0" cellspacing="0"><tr>
<td style="width:44px;height:44px;vertical-align:middle;">
<img src="${SITE}/brand/green-vision-mark-128.png" width="44" height="44" alt="Green Vision" style="display:block;width:44px;height:44px;border:0;border-radius:12px;"/></td>
<td style="padding-left:11px;">
<div style="font-size:17px;font-weight:800;color:#0f2a22;letter-spacing:-.2px;">Green Vision</div>
<div style="font-size:10.5px;font-weight:700;color:#5c7168;letter-spacing:.12em;">ENVIRONMENTAL INTELLIGENCE</div>
</td></tr></table></td></tr>
${inner}
<tr><td style="padding:18px 28px 24px;">
<div style="border-top:1px solid #e6ece8;padding-top:14px;font-size:11px;line-height:1.6;color:#8a9a92;">
Green Vision — tree-planting prioritisation for Indian cities.</div>
</td></tr></table></td></tr></table></body></html>`;

const BUTTON = (href, label) => `<tr><td style="padding:0 28px 4px;">
<a href="${href}" style="display:block;background:#0e9f6e;color:#fff;text-decoration:none;text-align:center;padding:14px 18px;border-radius:12px;font-size:15px;font-weight:700;">${label}</a>
</td></tr>`;

const FALLBACK = link => `<tr><td style="padding:16px 28px 0;">
<p style="margin:0;font-size:12px;line-height:1.6;color:#5c7168;">This link works once and expires in 15 minutes.</p>
<p style="margin:10px 0 0;font-size:12px;line-height:1.6;color:#5c7168;">If you did not ask to sign in, ignore this email — nothing happens until the link is clicked.</p>
<p style="margin:10px 0 0;font-size:11px;line-height:1.6;color:#8a9a92;">Button not working? Paste this into your browser:<br>
<span style="word-break:break-all;color:#5c7168;">${link}</span></p></td></tr>`;

function mailFor(kind, { name, link, profile, note, edition, subject, intro, steps, changes, code }) {
  const hi = name ? `Hello ${esc(name)},` : "Hello,";
  if (kind === "welcome" || kind === "signin") {
    const isNew = kind === "welcome";
    return {
      subject: isNew ? "Welcome to Green Vision — confirm your email"
                     : "Your Green Vision sign-in link",
      html: SHELL(`<tr><td style="padding:14px 28px 0;">
        <h1 style="margin:0 0 10px;font-size:20px;line-height:1.3;color:#0f2a22;font-weight:800;">
          ${isNew ? "Welcome to Green Vision" : "Your sign-in link"}</h1>
        <p style="margin:0 0 6px;font-size:14px;line-height:1.65;color:#33473f;">${hi}</p>
        <p style="margin:0 0 18px;font-size:14px;line-height:1.65;color:#33473f;">
          ${isNew ? "Your account is ready. Click below to confirm this address and open the app, signed in. There is no password to remember."
                  : "Click the button below and Green Vision will open, signed in."}</p>
        </td></tr>
        ${BUTTON(link, isNew ? "Confirm and open Green Vision" : "Sign in to Green Vision")}
        ${FALLBACK(link)}`, "Your Green Vision sign-in link"),
      text: [hi, "", "Your Green Vision sign-in link (works once, expires in 15 minutes):",
             "", link, "", "If you did not ask to sign in, ignore this email."].join("\n")
    };
  }
  if (kind === "admin") {
    /* The code is the main thing: it is typed into the admin page, which
       works on any device. The button opens the page and asks for one more
       click before it signs in, so a mail scanner that follows links cannot
       spend it. */
    return {
      subject: "Green Vision admin sign-in code: " + code,
      html: SHELL(`<tr><td style="padding:14px 28px 0;">
        <h1 style="margin:0 0 10px;font-size:20px;line-height:1.3;color:#0f2a22;font-weight:800;">Admin sign-in</h1>
        <p style="margin:0 0 14px;font-size:14px;line-height:1.65;color:#33473f;">Your code for the Green Vision admin page:</p>
        <p style="margin:0 0 16px;font:800 30px/1.2 Consolas,Menlo,monospace;letter-spacing:.18em;color:#0f2a22;">${esc(code)}</p>
        <p style="margin:0 0 18px;font-size:14px;line-height:1.65;color:#33473f;">Or use the button. Either one works once, within 10 minutes.</p>
        </td></tr>
        ${BUTTON(link, "Sign in to the admin page")}
        ${FALLBACK(link)}
        <tr><td style="padding:14px 28px 0;"><p style="margin:0;font-size:12px;line-height:1.6;color:#5c7168;">
          If you did not ask for this, ignore it: nobody can sign in without the code or the button.</p></td></tr>`,
        "Your admin sign-in code is " + code),
      text: ["Your Green Vision admin sign-in code: " + code, "",
             "Or open this link (works once, within 10 minutes):", link, "",
             "If you did not ask for this, ignore it."].join("\n")
    };
  }
  if (kind === "broadcast") {
    /* An announcement, not a transaction. It carries the administrator's own
       words - `intro` - then the steps to follow and what changed, each
       supplied by the caller rather than written into this file, so the
       template can never claim something the sender did not say. */
    const stepHtml = (steps || []).map((t, i) => `
      <tr><td style="padding:0 0 9px;vertical-align:top;width:26px;">
            <div style="width:20px;height:20px;border-radius:50%;background:#0e9f6e;color:#fff;
                        font:700 11px -apple-system,Segoe UI,Roboto,sans-serif;
                        text-align:center;line-height:20px;">${i + 1}</div></td>
          <td style="padding:0 0 9px 9px;font-size:13.5px;line-height:1.6;color:#33473f;">${esc(t)}</td></tr>`).join("");
    const changeHtml = (changes || []).map(c => `
      <li style="margin:0 0 7px;font-size:13.5px;line-height:1.6;color:#33473f;">${esc(c)}</li>`).join("");
    return {
      subject,
      html: SHELL(`<tr><td style="padding:14px 28px 0;">
        <h1 style="margin:0 0 10px;font-size:20px;line-height:1.3;color:#0f2a22;font-weight:800;">
          ${esc(subject)}</h1>
        <p style="margin:0 0 14px;font-size:14px;line-height:1.65;color:#33473f;">${hi}</p>
        <p style="margin:0 0 16px;font-size:14px;line-height:1.65;color:#33473f;white-space:pre-wrap;">${esc(intro)}</p>
        </td></tr>
        ${steps && steps.length ? `<tr><td style="padding:4px 28px 0;">
          <p style="margin:0 0 10px;font-size:13px;font-weight:700;color:#0f2a22;">How to update</p>
          <table role="presentation" cellpadding="0" cellspacing="0" width="100%">${stepHtml}</table>
        </td></tr>` : ""}
        ${BUTTON(DOWNLOAD, "Download the latest version")}
        ${changes && changes.length ? `<tr><td style="padding:18px 28px 0;">
          <p style="margin:0 0 8px;font-size:13px;font-weight:700;color:#0f2a22;">What has changed</p>
          <ul style="margin:0;padding-left:18px;">${changeHtml}</ul>
        </td></tr>` : ""}
        <tr><td style="padding:16px 28px 0;">
          <p style="margin:0;font-size:12px;line-height:1.6;color:#5c7168;">
            Your saved projects and your sign-in are not affected by installing
            a new version. Reply to this email if anything does not work.</p>
        </td></tr>`, subject),
      text: [hi, "", intro, "",
             steps && steps.length ? "How to update:" : "",
             ...(steps || []).map((t, i) => (i + 1) + ". " + t), "",
             "Download: " + DOWNLOAD, "",
             changes && changes.length ? "What has changed:" : "",
             ...(changes || []).map(c => " - " + c), "",
             "Your saved projects and your sign-in are not affected."].join("\n")
    };
  }

  if (kind === "invite") {
    const p = profile || {};
    const rows = [["Name", p.name], ["Organisation", p.org], ["Role", p.role],
                  ["City", p.city], ["State", p.state], ["Sign in with", p.email]]
      .filter(([, v]) => v)
      .map(([k, v]) => `<tr><td style="padding:3px 0;font-size:12px;color:#8a9a92;width:118px;">${k}</td>
        <td style="padding:3px 0;font-size:12px;color:#33473f;font-weight:600;">${esc(v)}</td></tr>`).join("");
    return {
      subject: "You have been given access to Green Vision",
      html: SHELL(`<tr><td style="padding:14px 28px 0;">
        <h1 style="margin:0 0 10px;font-size:20px;line-height:1.3;color:#0f2a22;font-weight:800;">
          You have been given access to Green Vision</h1>
        <p style="margin:0 0 14px;font-size:14px;line-height:1.65;color:#33473f;">${hi}</p>
        ${note ? `<p style="margin:0 0 14px;padding:12px 14px;background:#f7faf8;border-radius:10px;font-size:13.5px;line-height:1.6;color:#33473f;">${esc(note)}</p>` : ""}
        <p style="margin:0 0 16px;font-size:14px;line-height:1.65;color:#33473f;">
          Green Vision works out where a city should plant trees, and what it would cost.
          Air quality, canopy loss, traffic bottlenecks, soil and a 25-year projection, on one map.</p>
        </td></tr>
        ${/* No size on the button. It said "178 MB" for every build that
              ever shipped, including the 1.2 GB one, and a figure that is
              wrong by a factor of seven is worse than no figure - the
              download page states the real size, from the release itself. */
          BUTTON(edition === "managed" ? DOWNLOAD_MANAGED : DOWNLOAD,
                 "Download for Windows")}
        <tr><td style="padding:14px 28px 0;">
          <p style="margin:0 0 8px;font-size:13px;font-weight:700;color:#0f2a22;">Your account</p>
          <table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 14px;background:#f7faf8;border-radius:10px;padding:10px 12px;width:100%;">${rows}</table>
          <p style="margin:0 0 14px;font-size:13px;line-height:1.65;color:#33473f;">
            It is already set up — open the app, click <b>Sign in</b>, and enter
            <b>${esc((profile || {}).email || "")}</b>. A link arrives in seconds.</p>
          ${edition === "managed" ? `<p style="margin:0 0 14px;font-size:12.5px;line-height:1.6;color:#5c7168;">
            This copy is licensed to your account and asks you to sign in before use.</p>` : ""}
          <p style="margin:0 0 6px;font-size:13px;font-weight:700;color:#0f2a22;">Windows will warn you — this is expected</p>
          <p style="margin:0 0 14px;font-size:12.5px;line-height:1.6;color:#5c7168;">
            The installer is not code-signed, so SmartScreen shows “Windows protected your PC”.
            Click <b>More info</b>, then <b>Run anyway</b>. Nothing else needs installing — the
            analysis engine and a 2.6-million-feature map index are inside the download.</p>
        </td></tr>`, "Download Green Vision and sign in"),
      text: [hi, "", note || "You have been given access to Green Vision.", "",
             "Download for Windows: " +
               (edition === "managed" ? DOWNLOAD_MANAGED : DOWNLOAD), "",
             "Open the app, click Sign in, and enter: " + ((profile || {}).email || ""), "",
             "Windows will warn about an unsigned installer — More info, then Run anyway."].join("\n")
    };
  }
  // notice
  return {
    subject: "You signed in to Green Vision",
    html: SHELL(`<tr><td style="padding:14px 28px 0;">
      <h1 style="margin:0 0 10px;font-size:19px;color:#0f2a22;font-weight:800;">You signed in to Green Vision</h1>
      <p style="margin:0 0 6px;font-size:14px;line-height:1.65;color:#33473f;">${hi}</p>
      <p style="margin:0 0 14px;font-size:14px;line-height:1.65;color:#33473f;">
        Your account was signed in just now.</p>
      <p style="margin:0;font-size:13px;line-height:1.65;color:#5c7168;">
        If that was you, nothing to do. If it was not, reply to this email — the link that
        did it has already been used and cannot be reused.</p></td></tr>`,
      "A sign-in to your Green Vision account"),
    text: [hi, "", "Your Green Vision account was signed in just now.",
           "", "If that was not you, reply to this email."].join("\n")
  };
}

/* The two pages a reader can land on after clicking a link in their mail. */
function page(title, body, deep, opts) {
  /* The label says what the button does AND why, because the page it sits on
     is the one moment a reader is most likely to be confused: they clicked a
     link in their email and landed in a browser, when what they wanted was to
     be signed in to an app. "Open Green Vision" does not tell them that
     pressing it is what completes the sign-in. */
  const btn = deep ? `<a class="b" href="${deep}">Click here to open Green Vision and sign in</a>` : "";
  /* Somebody clicking a sign-in link on a machine with no Green Vision on it
     sees a button that does nothing: the greenvision:// protocol is
     registered by the installer, so with no installer there is no handler and
     the browser silently drops it. That is the most likely first experience
     of an invited colleague, and the page said nothing about it.

     The download is offered as a quiet second line rather than a second
     button, because for everybody who DOES have the app it is noise. */
  const dl = (opts && opts.download === false) ? "" : `
    <p class="dl">Don't have Green Vision on this computer?
      <a href="${DOWNLOAD}">Download it for Windows</a> — then click your
      sign-in link again.</p>`;
  const go = deep ? `<script>setTimeout(function(){location.href=${JSON.stringify(deep)};},400);<\/script>` : "";
  return `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · Green Vision</title><style>
body{margin:0;background:#f2f5f3;font:15px/1.6 -apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#33473f;display:grid;place-items:center;min-height:100vh;padding:24px;}
.c{max-width:460px;background:#fff;border:1px solid #dfe6e1;border-radius:16px;padding:28px;text-align:center;}
.l{width:48px;height:48px;border-radius:14px;display:block;margin:0 auto 16px;}
h1{margin:0 0 10px;font-size:20px;color:#0f2a22;font-weight:800;}p{margin:0 0 18px;font-size:14px;}
.b{display:block;background:#0e9f6e;color:#fff;text-decoration:none;padding:13px;border-radius:12px;font-weight:700;}
.f{margin-top:18px;font-size:11.5px;color:#8a9a92;}
.dl{margin:16px 0 0;font-size:12.5px;color:#5c7168;}
.dl a{color:#0e9f6e;font-weight:700;}
</style></head><body><div class="c">
<img class="l" src="${SITE}/brand/green-vision-mark-128.png" alt="Green Vision" width="48" height="48">
<h1>${esc(title)}</h1><p>${esc(body)}</p>${btn}${dl}
<div class="f">Green Vision — tree-planting prioritisation for Indian cities.</div>
</div>${go}</body></html>`;
}

/* ---------- field kit ----------
   The Green Vision field kit's Hub uploads sensor readings over Wi-Fi.

   Each Hub is registered by a signed-in user (POST /field/devices), which
   returns a random 256-bit key ONCE; the studio writes it straight to the
   Hub over USB and never shows it. The Hub signs every upload body with
   HMAC-SHA256 under that key (X-Device + X-Signature). The server has to
   keep the key itself to check an HMAC - storing only its hash, as the 2.0
   API notes suggested, cannot work for HMAC. Registering the same Hub again
   rotates the key, which is also how a lost Hub is revoked.

   Readings live in their own tables, created on first use like
   team_events, so nothing here can touch kv. */
const FIELD_KINDS = new Set(["node", "tag", "pen"]);
const FIELD_MAX_BATCH = 100;
const FIELD_MAX_BODY = 200000;
async function fieldEnsure() {
  await DB.batch([
    DB.prepare("CREATE TABLE IF NOT EXISTS field_devices (id TEXT PRIMARY KEY, owner TEXT NOT NULL, hub TEXT NOT NULL, secret TEXT NOT NULL, fw TEXT, created INTEGER NOT NULL, last_seen INTEGER, lan_ip TEXT, lan_token TEXT)"),
    DB.prepare("CREATE TABLE IF NOT EXISTS field_codes (hash TEXT PRIMARY KEY, kit TEXT, created INTEGER NOT NULL, redeemed_by TEXT, redeemed_at INTEGER)"),
    DB.prepare("CREATE TABLE IF NOT EXISTS field_readings (id INTEGER PRIMARY KEY AUTOINCREMENT, device TEXT NOT NULL, dev TEXT NOT NULL, kind TEXT NOT NULL, seq INTEGER NOT NULL, measured_at INTEGER NOT NULL, ts_src TEXT NOT NULL, received INTEGER NOT NULL, lat REAL, lon REAL, cal INTEGER NOT NULL DEFAULT 0, vbat_mv INTEGER, raw_json TEXT NOT NULL)"),
    DB.prepare("CREATE UNIQUE INDEX IF NOT EXISTS field_readings_uniq ON field_readings (device, dev, seq, measured_at)"),
    DB.prepare("CREATE INDEX IF NOT EXISTS field_readings_dev ON field_readings (dev, measured_at)"),
    DB.prepare("CREATE TABLE IF NOT EXISTS field_heard (device TEXT PRIMARY KEY, owner TEXT NOT NULL, at INTEGER NOT NULL, via TEXT NOT NULL, info TEXT)"),
    DB.prepare("CREATE TABLE IF NOT EXISTS field_state (owner TEXT NOT NULL, k TEXT NOT NULL, v TEXT NOT NULL, at INTEGER NOT NULL, by TEXT, PRIMARY KEY (owner, k))")
  ]);
}
const hexOf = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
async function hmacHex(key, text) {
  const enc = new TextEncoder();
  const k = await crypto.subtle.importKey("raw", enc.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hexOf(await crypto.subtle.sign("HMAC", k, enc.encode(text)));
}
function sameText(a, b) {
  a = String(a || ""); b = String(b || "");
  let d = a.length ^ b.length;
  for (let i = 0; i < Math.min(a.length, b.length); i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
/* Activation. Every kit ships with its own code (scripts/make_kit_codes.js
   makes them). Redeeming one ties it to the signed-in account for good: it
   then works on every computer that account signs in on, and on no other
   account. Only a SHA-256 of the code is stored, so a leaked table does not
   leak working codes (unlike the Hub keys, a code is only ever compared,
   never used to sign anything). */
function normaliseCode(c) {
  const s = String(c || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  return s.length === 18 && s.startsWith("GV") ? s.slice(2) : s;   // "GV-" prefix is optional
}
async function codeHash(norm) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("gvkit:" + norm));
  return hexOf(d);
}
async function fieldKitOf(email) {
  await fieldEnsure();
  return await DB.prepare("SELECT kit, redeemed_at FROM field_codes WHERE redeemed_by = ? ORDER BY redeemed_at LIMIT 1").bind(email).first();
}
const NEEDS_ACTIVATION = () => json(403, { error: "activate the field kit on this account first", needs_activation: true });
async function fieldActivate(email, body) {
  await fieldEnsure();
  const norm = normaliseCode(body.code);
  if (norm.length !== 16) { await new Promise(r => setTimeout(r, 400)); return json(400, { error: "that is not a kit code (it has 16 letters and digits)" }); }
  const h = await codeHash(norm);
  const row = await DB.prepare("SELECT kit, redeemed_by FROM field_codes WHERE hash = ?").bind(h).first();
  // The same answer and the same delay for an unknown code and a used one
  // would hide which codes exist; a used code gets its own message because
  // its owner needs to know it is spoken for, and guessing 80-bit codes is
  // not made easier by that.
  if (!row) { await new Promise(r => setTimeout(r, 600)); return json(404, { error: "that code is not valid" }); }
  if (row.redeemed_by === "(revoked)") return json(410, { error: "that code has been withdrawn; ask for a new one" });
  if (row.redeemed_by && row.redeemed_by !== email) return json(409, { error: "that code is already activated on another account" });
  if (!row.redeemed_by) {
    const r = await DB.prepare("UPDATE field_codes SET redeemed_by = ?, redeemed_at = ? WHERE hash = ? AND redeemed_by IS NULL")
      .bind(email, Date.now(), h).run();
    if (!r.meta || !r.meta.changes) return json(409, { error: "that code is already activated on another account" });
  }
  return json(200, { ok: true, activated: true, kit: row.kit || null });
}

async function fieldRegister(email, body) {
  await fieldEnsure();
  const hub = String(body.hub || "").replace(/[^a-z0-9-]/gi, "").slice(0, 32);
  if (!hub) return json(400, { error: "no hub id" });
  const fw = String(body.fw || "").slice(0, 20);
  const key = hexOf(crypto.getRandomValues(new Uint8Array(32)));
  const now = Date.now();
  const mine = (await DB.prepare("SELECT id, hub FROM field_devices WHERE owner = ?").bind(email).all()).results || [];
  const same = mine.find(d => d.hub === hub);
  if (same) {
    await DB.prepare("UPDATE field_devices SET secret = ?, fw = ?, created = ? WHERE id = ?").bind(key, fw, now, same.id).run();
    return json(200, { ok: true, device: same.id, key, rotated: true });
  }
  if (mine.length >= 10) return json(400, { error: "ten Hubs is the limit per account" });
  const id = "gvk-" + hexOf(crypto.getRandomValues(new Uint8Array(6)));
  await DB.prepare("INSERT INTO field_devices (id, owner, hub, secret, fw, created) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(id, email, hub, key, fw, now).run();
  return json(201, { ok: true, device: id, key });
}
async function fieldUpload(req, body, rawText) {
  if (rawText.length > FIELD_MAX_BODY) return json(413, { error: "too large" });
  const id = String(req.headers.get("x-device") || "");
  const sig = String(req.headers.get("x-signature") || "").toLowerCase();
  if (!/^gvk-[0-9a-f]{12}$/.test(id) || !/^[0-9a-f]{64}$/.test(sig)) return json(401, { error: "unsigned" });
  await fieldEnsure();
  const dev = await DB.prepare("SELECT id, secret FROM field_devices WHERE id = ?").bind(id).first();
  // One answer for "no such device" and "wrong signature": the difference
  // would tell a guesser which ids exist.
  if (!dev || !sameText(await hmacHex(dev.secret, rawText), sig)) {
    await new Promise(r => setTimeout(r, 300));
    return json(401, { error: "bad signature" });
  }
  if (body.device !== id) return json(400, { error: "device mismatch" });
  const list = Array.isArray(body.readings) ? body.readings : [];
  if (list.length > FIELD_MAX_BATCH) return json(413, { error: "batch over " + FIELD_MAX_BATCH });
  const now = Date.now(), stmts = [];
  let skipped = 0;
  for (const r of list) {
    const v = r && r.v;
    const ok = r && FIELD_KINDS.has(r.kind) && /^[0-9a-f]{12}$/.test(String(r.dev || "")) &&
      Number.isInteger(r.seq) && r.seq >= 0 && v && typeof v === "object" && !Array.isArray(v);
    // The Hub's own analysis of the reading (firmware 1.2.0+) rides along as _ai.
    const ai = ok && r.ai && typeof r.ai === "object" && !Array.isArray(r.ai) ? r.ai : null;
    const raw = ok ? JSON.stringify(ai ? Object.assign({}, v, { _ai: ai }) : v) : "";
    if (!ok || raw.length > 4000) { skipped++; continue; }
    // A reading from the future is a clock fault, and one from a month ago
    // is not "latest" of anything: neither is stored with its own time.
    // No time at all (a Hub that has not got the clock yet sends null, and
    // Number(null) is 0 - which read as thirty years stale) is the same case.
    let ts = r.ts == null ? NaN : Number(r.ts), src = "hub";
    if (!Number.isFinite(ts) || ts <= 0 || ts > now + 5 * 60e3) { ts = now; src = "server"; }
    if (ts < now - 30 * 864e5) { skipped++; continue; }
    const lat = Number.isFinite(r.lat) && Math.abs(r.lat) <= 90 ? r.lat : null;
    const lon = Number.isFinite(r.lon) && Math.abs(r.lon) <= 180 ? r.lon : null;
    const vb = Number.isInteger(r.vbat_mv) && r.vbat_mv >= 0 && r.vbat_mv < 10000 ? r.vbat_mv : null;
    const vals = [id, r.dev, r.kind, r.seq, Math.round(ts), src, now, lat, lon, r.cal ? 1 : 0, vb, raw];
    const cols = "(device, dev, kind, seq, measured_at, ts_src, received, lat, lon, cal, vbat_mv, raw_json)";
    if (src === "hub") {
      stmts.push(DB.prepare("INSERT OR IGNORE INTO field_readings " + cols + " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").bind(...vals));
    } else {
      // A server-stamped reading gets a new time on every retry, so the
      // unique index cannot catch the Hub re-sending a batch whose reply it
      // missed. Match on the sensor's sequence number over the last day
      // instead. (A module that lost power restarts its count, so in the
      // rare case of a clockless Hub AND a reboot, a reading can be dropped
      // here - never duplicated.)
      stmts.push(DB.prepare("INSERT OR IGNORE INTO field_readings " + cols +
        " SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM field_readings" +
        " WHERE device = ? AND dev = ? AND seq = ? AND ts_src = 'server' AND received > ?)")
        .bind(...vals, id, r.dev, r.seq, now - 864e5));
    }
  }
  // The Hub's address on its own Wi-Fi and the token its local reader asks
  // for, so the owner's app on the same network can read it directly. Both
  // come inside the signed body. Only private (RFC 1918) addresses are kept.
  const ip = String(body.lan_ip || "");
  const lan = /^(10\.\d{1,3}|192\.168|172\.(1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}$/.test(ip) ? ip : null;
  const tok = /^[0-9a-f]{32}$/.test(String(body.lan_token || "")) ? body.lan_token : null;
  stmts.push(DB.prepare("UPDATE field_devices SET last_seen = ?, lan_ip = COALESCE(?, lan_ip), lan_token = COALESCE(?, lan_token), fw = COALESCE(?, fw) WHERE id = ?")
    .bind(now, lan, tok, typeof body.fw === "string" ? body.fw.slice(0, 16) : null, id));
  await DB.batch(stmts);
  // Keep the table to a year per device: the app shows days, not seasons.
  if (Math.random() < 0.02) await DB.prepare("DELETE FROM field_readings WHERE measured_at < ?").bind(now - 365 * 864e5).run();
  return json(201, { ok: true, stored: stmts.length - 1, skipped });
}
function fieldRow(r) {
  let v = {};
  try { v = JSON.parse(r.raw_json); } catch {}
  const ai = v && v._ai, via = v && v._via; if (v) { delete v._ai; delete v._via; }
  return { device: r.device, dev: r.dev, kind: r.kind, seq: r.seq, ts: r.measured_at, ts_src: r.ts_src,
           lat: r.lat, lon: r.lon, cal: !!r.cal, vbat_mv: r.vbat_mv || 0, v, ...(ai ? { ai } : {}), ...(via ? { via } : {}) };
}
async function fieldLatest(email, url) {
  await fieldEnsure();
  const days = Math.min(30, Math.max(1, Number(url.searchParams.get("days")) || 7));
  /* Paging. Without `after` this is the old answer - the newest 3,000 in the
     window - which a full kit (48 modules every 15 min, 4,608 a day) passes
     in under a day, so a week's first pull showed only its last 16 hours and
     even the once-a-minute 1-day refresh was cut short (stress test,
     2026-12-12: 3,000 returned of 32,256 stored). With `after` (a row id,
     0 to start) it walks the rows in the order they were stored, 3,000 at a
     time, and says where to carry on. Stored order, not measured order, so a
     reading relayed late from a Hub's log still arrives after the cursor
     has passed its measured time. */
  const afterRaw = url.searchParams.get("after");
  const paged = afterRaw != null && /^\d{1,15}$/.test(afterRaw);
  const PAGE = 3000;
  const rows = (await (paged
    ? DB.prepare(
        "SELECT r.* FROM field_readings r JOIN field_devices d ON r.device = d.id " +
        "WHERE d.owner = ? AND r.measured_at > ? AND r.id > ? ORDER BY r.id ASC LIMIT " + (PAGE + 1))
        .bind(email, Date.now() - days * 864e5, Number(afterRaw))
    : DB.prepare(
        "SELECT r.* FROM field_readings r JOIN field_devices d ON r.device = d.id " +
        "WHERE d.owner = ? AND r.measured_at > ? ORDER BY r.measured_at DESC LIMIT " + PAGE)
        .bind(email, Date.now() - days * 864e5)).all()).results || [];
  const more = paged && rows.length > PAGE;
  if (more) rows.length = PAGE;
  const next = paged ? (rows.length ? rows[rows.length - 1].id : Number(afterRaw)) : undefined;
  const hubs = (await DB.prepare("SELECT d.id, d.hub, d.fw, d.created, d.last_seen, d.lan_ip, d.lan_token, h.at AS heard_at, h.via AS heard_via, h.info AS heard_info" +
    " FROM field_devices d LEFT JOIN field_heard h ON h.device = d.id WHERE d.owner = ?").bind(email).all()).results || [];
  for (const h of hubs) {
    // The Hub's own status, as the last app that talked to it directly saw it
    // (USB, or its Wi-Fi). Separate from last_seen, which only the Hub's own
    // signed uploads move.
    let info = null;
    try { info = h.heard_info ? JSON.parse(h.heard_info) : null; } catch {}
    h.heard = h.heard_at ? { at: h.heard_at, via: h.heard_via, info } : null;
    delete h.heard_at; delete h.heard_via; delete h.heard_info;
  }
  return json(200, { ok: true, hubs, readings: rows.map(fieldRow), ...(paged ? { more, next } : {}) });
}

/* ---------- field kit: one account, every app ----------
   A Hub with working internet uploads its own readings (signed, above). But
   a Hub can also reach an app directly: over USB on the desktop, or on its
   own Wi-Fi when that Wi-Fi has no internet. Without these two routes, what
   one app learnt that way stayed on that device, so the phone on mobile
   data or the laptop at home never saw it.

   /field/relay: an app forwards readings and the Hub's own status that it
   received directly. Only for a Hub registered to this account. These are
   vouched for by the signed-in account, not signed by the Hub, so each one
   is stored with how it arrived (_via) and the apps say so. The Hub's
   clock is required: a relayed reading without one cannot be matched
   against the same reading uploaded by the Hub, and would be counted twice.

   /field/state: the kit's settings that people make in one app (module
   names and positions, removed modules, the land plan, the kit location),
   one row per setting, newest change wins. */
const RELAY_VIA = new Set(["desktop-usb", "desktop-wifi", "phone-wifi"]);
const STATE_KEYS = new Set(["names", "pos", "cut", "plan", "loc"]);
function cleanHubInfo(x) {
  if (!x || typeof x !== "object") return null;
  const num = (v, lo, hi) => (Number.isFinite(+v) && +v >= lo && +v <= hi ? +v : null);
  const out = { fw: typeof x.fw === "string" ? x.fw.slice(0, 16) : null, rssi: num(x.rssi, -127, 0), up_s: num(x.up_s, 0, 1e9),
    queued: num(x.queued, 0, 1e7), devices: num(x.devices, 0, 255), max_dev: num(x.max_dev, 0, 255),
    time: typeof x.time === "boolean" ? x.time : null, key: typeof x.key === "boolean" ? x.key : null,
    wifi: typeof x.wifi === "string" ? x.wifi.slice(0, 12) : null, list: [] };
  if (Array.isArray(x.list)) for (const d of x.list.slice(0, 64)) {
    if (!d || !/^[0-9a-f]{12}$/.test(String(d.dev || "")) || !FIELD_KINDS.has(d.kind)) continue;
    out.list.push({ dev: d.dev, kind: d.kind, age_s: num(d.age_s, 0, 1e9), vbat_mv: num(d.vbat_mv, 0, 10000), pending: !!d.pending });
  }
  return out;
}
async function fieldRelay(email, body) {
  await fieldEnsure();
  const via = String(body.via || "");
  if (!RELAY_VIA.has(via)) return json(400, { error: "via must be one of " + [...RELAY_VIA].join(", ") });
  const hub = String(body.hub || "");
  const dev = await DB.prepare("SELECT id FROM field_devices WHERE owner = ? AND hub = ?").bind(email, hub).first();
  if (!dev) return json(404, { error: "that Hub is not linked to this account; connect it over USB once to link it" });
  const list = Array.isArray(body.readings) ? body.readings : [];
  if (list.length > FIELD_MAX_BATCH) return json(413, { error: "batch over " + FIELD_MAX_BATCH });
  const now = Date.now(), stmts = [];
  let skipped = 0;
  for (const r of list) {
    const v = r && r.v;
    const ts = r && r.ts != null ? Number(r.ts) : NaN;
    const ok = r && FIELD_KINDS.has(r.kind) && /^[0-9a-f]{12}$/.test(String(r.dev || "")) && !r.sim &&
      Number.isInteger(r.seq) && r.seq >= 0 && v && typeof v === "object" && !Array.isArray(v) &&
      Number.isFinite(ts) && ts > now - 30 * 864e5 && ts <= now + 5 * 60e3;
    const ai = ok && r.ai && typeof r.ai === "object" && !Array.isArray(r.ai) ? r.ai : null;
    const raw = ok ? JSON.stringify(Object.assign({}, v, ai ? { _ai: ai } : {}, { _via: via })) : "";
    if (!ok || raw.length > 4000) { skipped++; continue; }
    const lat = Number.isFinite(r.lat) && Math.abs(r.lat) <= 90 ? r.lat : null;
    const lon = Number.isFinite(r.lon) && Math.abs(r.lon) <= 180 ? r.lon : null;
    const vb = Number.isInteger(r.vbat_mv) && r.vbat_mv >= 0 && r.vbat_mv < 10000 ? r.vbat_mv : null;
    // Same unique key as the Hub's own upload (device, module, sequence, the
    // Hub's time), so a reading that arrives both ways is kept once.
    stmts.push(DB.prepare("INSERT OR IGNORE INTO field_readings (device, dev, kind, seq, measured_at, ts_src, received, lat, lon, cal, vbat_mv, raw_json)" +
      " VALUES (?, ?, ?, ?, ?, 'hub', ?, ?, ?, ?, ?, ?)").bind(dev.id, r.dev, r.kind, r.seq, Math.round(ts), now, lat, lon, r.cal ? 1 : 0, vb, raw));
  }
  const info = body.info ? cleanHubInfo(body.info) : null;
  if (info) stmts.push(DB.prepare("INSERT INTO field_heard (device, owner, at, via, info) VALUES (?, ?, ?, ?, ?)" +
    " ON CONFLICT(device) DO UPDATE SET at = excluded.at, via = excluded.via, info = excluded.info").bind(dev.id, email, now, via, JSON.stringify(info)));
  if (stmts.length) await DB.batch(stmts);
  return json(201, { ok: true, stored: stmts.length - (info ? 1 : 0), skipped, status: !!info });
}
async function fieldStateGet(email) {
  await fieldEnsure();
  const rows = (await DB.prepare("SELECT k, v, at, by FROM field_state WHERE owner = ?").bind(email).all()).results || [];
  const state = {};
  for (const r of rows) { try { state[r.k] = { v: JSON.parse(r.v), at: r.at, by: r.by || "" }; } catch {} }
  return state;
}
async function fieldStatePut(email, body) {
  await fieldEnsure();
  const ch = body.changes && typeof body.changes === "object" ? body.changes : {};
  const by = ["desktop", "phone", "web"].includes(body.by) ? body.by : "";
  const now = Date.now(), stmts = [];
  for (const [k, c] of Object.entries(ch)) {
    if (!STATE_KEYS.has(k) || !c || typeof c !== "object") continue;
    const text = JSON.stringify(c.v === undefined ? null : c.v);
    if (text.length > 100000) return json(413, { error: k + " is too large" });
    // The app's clock says when the change was made; one far in the future
    // would win every later change, so it is held to now.
    const at = Math.min(Number(c.at) || now, now + 60e3);
    stmts.push(DB.prepare("INSERT INTO field_state (owner, k, v, at, by) VALUES (?, ?, ?, ?, ?)" +
      " ON CONFLICT(owner, k) DO UPDATE SET v = excluded.v, at = excluded.at, by = excluded.by WHERE excluded.at > field_state.at")
      .bind(email, k, text, at, by));
  }
  if (stmts.length) await DB.batch(stmts);
  return json(200, { ok: true, state: await fieldStateGet(email) });
}
/* One sapling's newest soil reading (the id an NFC sticker on the tree
   carries), for any signed-in account, and nothing about whose it is. */
async function fieldSapling(dev) {
  await fieldEnsure();
  const r = await DB.prepare("SELECT * FROM field_readings WHERE dev = ? AND kind IN ('tag','node') ORDER BY measured_at DESC LIMIT 1").bind(dev).first();
  if (!r) return json(404, { error: "no readings for this sensor" });
  const x = fieldRow(r);
  return json(200, { ok: true, dev, kind: x.kind, ts: x.ts, calibrated: x.cal,
                     soil_pct: x.v.soil_pct ?? null, t_soil_c: x.v.t_soil_c ?? null });
}

/* ---------- the handler ---------- */
/* Set per request. A Worker gets its configuration and its bindings as
   arguments, not from a process, and the routes below read them as plain
   names - so they are put here once rather than threaded through every
   function that needs one. */
/* ---------- the field-kit shop ----------

   The shop page (green-vision-releases/shop/) takes no payment at all: it
   collects who wants what and how to reach them, and this route mails that
   to the support inbox so the team can follow up. Nothing here touches a
   card or a bank: there is no field for one, and any extra field in the
   body is ignored rather than stored or forwarded.

   It is a public form that sends mail, so it is limited three ways before a
   message goes out: per sender IP (kept only as a hash), per customer
   address, and in total per day, because Brevo's free 300 a day is shared
   with sign-in links and a flood of fake orders must not lock people out. */
const SHOP_ITEMS = {
  kit:   "Complete field kit (Hub, Field Node, Sapling Tag A, Sapling Tag B, Penetrometer, carry case)",
  hub:   "Hub",
  node:  "Field Node",
  tag_a: "Sapling Tag A",
  tag_b: "Sapling Tag B",
  pen:   "Penetrometer"
};
const SHOP_LIMITS = { perIp10m: 3, perIpDay: 10, perEmailHour: 3, perDay: 60, maxQty: 50 };

async function sha256hex(s) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, "0")).join("");
}
// One line of plain text: control characters (newlines included) become spaces.
const shopLine = (v, max) => String(v == null ? "" : v).replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max + 1);

/* Sliding-window limit: true when `key` has had `max` hits in `windowMs`.
   One statement checks and records - a hit row is inserted only while the
   window holds fewer than `max` - so it is atomic, and the database's own
   count of inserted rows says whether this request was let in. It used to
   read a list from kv, then write it back: requests arriving together all
   read the same old list and all got through - 300 of 500 settings saves
   against a limit of 30 a minute (stress test, 2026-12-12; 500 of 500 in
   the test), and the same gap was open on admin sign-in tries and shop
   orders. Counters kept in kv by the old code are not carried over: every
   limit starts empty once, at deploy. */
let rlReady = false;
async function hitLimit(key, windowMs, max) {
  const now = Date.now();
  if (!rlReady) {
    await DB.batch([
      DB.prepare("CREATE TABLE IF NOT EXISTS rate_hits (k TEXT NOT NULL, t INTEGER NOT NULL)"),
      DB.prepare("CREATE INDEX IF NOT EXISTS rate_hits_kt ON rate_hits (k, t)")
    ]);
    rlReady = true;
  }
  const r = await DB.prepare(
    "INSERT INTO rate_hits (k, t) SELECT ?, ? WHERE (SELECT COUNT(*) FROM rate_hits WHERE k = ? AND t > ?) < ?")
    .bind(key, now, key, now - windowMs, max).run();
  // The longest window is a day; trim older hits now and then.
  if (Math.random() < 0.01) await DB.prepare("DELETE FROM rate_hits WHERE t < ?").bind(now - 2 * 864e5).run();
  return !(r && r.meta && r.meta.changes === 1);
}

async function shopOrder(req, body) {
  const bad = msg => json(400, { error: msg });
  const name = shopLine(body.name, 100);
  const email = shopLine(body.email, 254).toLowerCase();
  const phone = shopLine(body.phone, 30);
  const address = String(body.address == null ? "" : body.address).replace(/\r/g, "").trim();
  const city = shopLine(body.city, 80);
  const state = shopLine(body.state, 80);
  const pin = shopLine(body.pin, 12);
  const note = String(body.note == null ? "" : body.note).replace(/\r/g, "").trim();
  const test = body.test === true;

  if (name.length < 2 || name.length > 100) return bad("Please give your name.");
  if (!isEmail(email) || email.length > 254 || email.split("@")[0].length > 64)
    return bad("Please give a valid email address.");
  const digits = phone.replace(/[\s\-().]/g, "");
  if (!/^\+?\d{7,15}$/.test(digits)) return bad("Please give a phone number (7 to 15 digits).");
  if (address.length < 5 || address.length > 400) return bad("Please give your delivery address.");
  if (city.length < 2 || city.length > 80) return bad("Please give your city.");
  if (state.length < 2 || state.length > 80) return bad("Please give your state.");
  if (!/^[A-Za-z0-9 \-]{3,10}$/.test(pin)) return bad("Please give your PIN / postal code.");
  if (note.length > 1000) return bad("The note is too long (1,000 characters at most).");

  if (!Array.isArray(body.items) || !body.items.length || body.items.length > 12)
    return bad("Choose at least one item.");
  const qty = {};
  for (const it of body.items) {
    const sku = String((it && it.sku) || "");
    const q = Number(it && it.qty);
    if (!SHOP_ITEMS[sku]) return bad("Unknown item: " + sku.slice(0, 20));
    if (!Number.isInteger(q) || q < 1 || q > SHOP_LIMITS.maxQty)
      return bad("Quantity must be a whole number from 1 to " + SHOP_LIMITS.maxQty + ".");
    qty[sku] = Math.min((qty[sku] || 0) + q, SHOP_LIMITS.maxQty);
  }
  const lines = Object.keys(SHOP_ITEMS).filter(k => qty[k]).map(k => ({ sku: k, name: SHOP_ITEMS[k], qty: qty[k] }));

  /* A hidden field people never see. A bot that fills every input gets a
     normal-looking answer and nothing is sent. */
  if (String(body.website || "").trim()) return json(200, { ok: true, order: "GV-" + Date.now().toString(36).toUpperCase() });

  const ip = req.headers.get("cf-connecting-ip") || "unknown";
  const ipKey = await sha256hex("gvshop:" + ip);
  const day = new Date().toISOString().slice(0, 10);
  const busy = () => json(429, { error: "Too many orders from here just now. Please wait a few minutes, or write to " + replyTo() + "." });
  if (await hitLimit("rlshop:ip10:" + ipKey, 600000, SHOP_LIMITS.perIp10m)) return busy();
  if (await hitLimit("rlshop:ipd:" + ipKey, 86400000, SHOP_LIMITS.perIpDay)) return busy();
  if (await hitLimit("rlshop:em:" + email, 3600000, SHOP_LIMITS.perEmailHour)) return busy();
  const daily = (await get("rlshop:day:" + day)) || 0;
  if (daily >= SHOP_LIMITS.perDay)
    return json(503, { error: "The shop has had a lot of orders today. Please write to " + replyTo() + " instead." });
  await set("rlshop:day:" + day, daily + 1);

  const rnd = new Uint8Array(3); crypto.getRandomValues(rnd);
  const id = "GV-" + day.replace(/-/g, "").slice(2) + "-" + [...rnd].map(b => b.toString(16).padStart(2, "0")).join("").toUpperCase();
  const order = { id, at: Date.now(), test, name, email, phone, address, city, state, pin, note, items: lines };
  await set("order:" + id, order);
  const idx = (await get("idx:orders")) || [];
  await set("idx:orders", [...idx, id].slice(-500));

  const T = test ? "TEST — " : "";
  const count = lines.reduce((a, l) => a + l.qty, 0);
  const itemText = lines.map(l => "  " + l.qty + " × " + l.name).join("\n");
  const fullAddr = address + "\n" + city + ", " + state + " " + pin;
  const text = [
    (test ? "*** TEST ORDER: placed to check the shop. Do not fulfil. ***\n\n" : "") +
    "New field-kit order " + id + " from the website shop.", "",
    "Items:", itemText, "",
    "Name:    " + name,
    "Email:   " + email,
    "Phone:   " + phone,
    "Address:", fullAddr, "",
    "Note:", note || "(none)", "",
    "No payment was taken: the shop only collects contact details. Reply to this email to answer the customer.",
    "Placed " + new Date(order.at).toUTCString()
  ].join("\n");
  const row = (k, v) => `<tr><td style="padding:3px 12px 3px 0;font-size:13px;color:#5c7168;vertical-align:top;white-space:nowrap;">${k}</td><td style="padding:3px 0;font-size:14px;color:#0f2a22;">${v}</td></tr>`;
  const html = SHELL(
    `<tr><td style="padding:0 28px 18px;">
      ${test ? `<p style="margin:0 0 12px;padding:10px 12px;background:#fdf6e3;border:1px solid #e8d9a8;border-radius:10px;font-size:13px;color:#8a6d1f;"><b>TEST ORDER</b>: placed to check the shop. Do not fulfil.</p>` : ""}
      <p style="margin:0 0 12px;font-size:15px;color:#0f2a22;">New field-kit order <b>${esc(id)}</b></p>
      <p style="margin:0 0 6px;font-size:12px;font-weight:700;color:#0f2a22;">Items (${count})</p>
      <ul style="margin:0 0 14px;padding-left:18px;font-size:14px;color:#33473f;">${lines.map(l => `<li>${l.qty} × ${esc(l.name)}</li>`).join("")}</ul>
      <table role="presentation" cellpadding="0" cellspacing="0">
        ${row("Name", esc(name))}${row("Email", esc(email))}${row("Phone", esc(phone))}
        ${row("Address", esc(fullAddr).replace(/\n/g, "<br>"))}
        ${row("Note", esc(note || "(none)").replace(/\n/g, "<br>"))}
      </table>
      <p style="margin:14px 0 0;font-size:12px;color:#5c7168;">No payment was taken: the shop only collects contact details. Reply to this email to answer the customer.</p></td></tr>`,
    T + "Order " + id + " from " + name);
  try {
    await sendMail({ to: replyTo(), subject: T + "Field-kit order " + id + " — " + name + " (" + count + " item" + (count === 1 ? "" : "s") + ")",
                     text, html, reply: { email, name } });
  } catch (e) {
    order.mail_error = String(e.message || e).slice(0, 200);
    await set("order:" + id, order);
    if (e.code === "NO_MAILER") return json(503, { error: "Orders cannot be sent right now. Please write to " + replyTo() + "." });
    return json(502, { error: "Your order was saved but the notification could not be sent. Please also write to " + replyTo() + " quoting " + id + "." , order: id });
  }
  return json(200, { ok: true, order: id, test });
}

/* ---------- administrators ----------

   The admin page used to take one shared username and password, with a
   fallback password written into this file (a public repository), and
   nobody could tell which person had used it. Now:

   WHO. A list of addresses in D1 (`admin:list`), each an "owner" or an
   "admin". Owners manage the list and the API keys; admins do everything
   else. ADMIN_EMAILS (an optional wrangler secret) names extra owners that
   the page cannot remove, as a way back in if the list is ever emptied.
   The list is not in the repository, so it is not published.

   HOW, for people. Type your address and get a six-digit code and a
   sign-in button by email. Codes and links last ten minutes and work once
   (using one spends the other); five wrong codes spend the request; asking
   is limited per address and per IP, and checking per IP. Anyone not on
   the list gets the same answer, so the page does not reveal who the
   administrators are, but nothing is stored and no mail is sent.

   HOW, for programs (Claude). An owner makes a named API key on the page:
   "read" or "write", expiring in at most 90 days, shown once and stored
   only as a hash. A key can never manage administrators or keys, and dies
   when the owner who made it is taken off the list.

   Every sign-in, refusal and change is written to `admin_audit`. */
const ADMIN_TTL_MS = 10 * 60 * 1000;
const ADMIN_SESSION_MS = 12 * 60 * 60 * 1000;
const ADMIN_MAX_TRIES = 5;
const ADMIN_PAGE_DEFAULT = "https://rkthegoat837.github.io/green-vision-releases/admin.html";
const KEY_PREFIX = "gvak_";

const normEmail = e => String(e || "").trim().toLowerCase();
function envOwners() {
  return String(ENV.ADMIN_EMAILS || "").toLowerCase().split(/[\s,;]+/).filter(isEmail);
}
async function adminList() {
  const stored = ((await get("admin:list")) || []).filter(a => a && isEmail(a.email));
  const out = stored.map(a => ({ email: normEmail(a.email), role: a.role === "owner" ? "owner" : "admin",
                                 added_by: a.added_by || null, at: a.at || 0, fixed: false }));
  for (const e of envOwners()) {
    const hit = out.find(a => a.email === e);
    if (hit) { hit.role = "owner"; hit.fixed = true; }
    else out.push({ email: e, role: "owner", added_by: "ADMIN_EMAILS", at: 0, fixed: true });
  }
  return out;
}
async function adminRole(email) {
  const e = normEmail(email);
  const a = (await adminList()).find(x => x.email === e);
  return a ? a.role : null;
}

async function audit(who, action, detail) {
  try {
    await DB.prepare("CREATE TABLE IF NOT EXISTS admin_audit (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, who TEXT, via TEXT, action TEXT NOT NULL, detail TEXT)").run();
    await DB.prepare("INSERT INTO admin_audit (ts, who, via, action, detail) VALUES (?, ?, ?, ?, ?)")
      .bind(Date.now(), String((who && who.user) || who || "").slice(0, 120), String((who && who.via) || "").slice(0, 20),
            String(action).slice(0, 80), String(detail || "").slice(0, 300)).run();
    if (Math.random() < 0.02)
      await DB.prepare("DELETE FROM admin_audit WHERE ts < ?").bind(Date.now() - 365 * 864e5).run();
  } catch { /* the audit log must never become the error */ }
}

const pwRetired = async () => !!(await get("admin:pw_retired"));

/* Who is calling, and may they do this? Returns the caller, or the
   Response to send back.
     need "read"  - any admin session or key
     need "write" - any admin session, a "write" key, or (until retired)
                    the old password session
     need "owner" - an owner, signed in as a person; never a key */
async function gate(bearer, need, method, path) {
  const no = () => json(401, { error: "sign in first" });
  if (!bearer) return no();
  let who = null;
  if (bearer.startsWith(KEY_PREFIX)) {
    const h = await sha256hex("gvadmkey:" + bearer);
    const k = await getFresh("admkey:" + h);
    if (!k) return no();
    const role = await adminRole(k.created_by);
    if (!role) return no();                       // its owner was removed
    who = { user: "key:" + k.name, email: null, via: "key", role: "key", scope: k.scope, key: h.slice(0, 12) };
    if (!k.last_used || Date.now() - k.last_used > 60e3) await set("admkey:" + h, { ...k, last_used: Date.now() });
  } else {
    const s = await getFresh("adm:" + bearer);
    if (!s) return no();
    if (s.email) {
      const role = await adminRole(s.email);
      if (!role) { await del("adm:" + bearer); return no(); }
      who = { user: s.email, email: s.email, via: "email", role, scope: "write" };
    } else {
      if (await pwRetired()) { await del("adm:" + bearer); return no(); }
      who = { user: s.user || "password", email: null, via: "password", role: "admin", scope: "write" };
    }
  }
  if (need === "owner" && (who.via !== "email" || who.role !== "owner"))
    return json(403, { error: "only an owner, signed in by email, can do this" });
  if (need === "write" && who.scope !== "write")
    return json(403, { error: "this key is read-only" });
  if (need !== "read" && method) await audit(who, method + " " + path, "");
  return who;
}

// Six digits, without the bias of `random % 1e6`.
function sixDigits() {
  const b = new Uint32Array(1);
  for (;;) {
    crypto.getRandomValues(b);
    if (b[0] < 4294000000) return String(b[0] % 1000000).padStart(6, "0");
  }
}
const ipHash = async req => sha256hex("gvadm:" + (req.headers.get("cf-connecting-ip") || "unknown"));

async function adminRequest(req, body) {
  const email = normEmail(body.email);
  if (!isEmail(email) || email.length > 254) return json(400, { error: "Type your email address." });
  const generic = () => json(200, { ok: true,
    message: "If that address belongs to an administrator, a code is on its way. It lasts 10 minutes." });
  const busy = () => json(429, { error: "Too many sign-in emails. Wait a few minutes and try again." });
  if (await hitLimit("rladm:ip:" + await ipHash(req), 3600000, 10)) return busy();
  if (!(await adminRole(email))) {
    await audit(email, "sign-in refused", "not an administrator");
    await new Promise(r => setTimeout(r, 250));
    return generic();
  }
  if (await hitLimit("rladm:em:" + email, 600000, 3)) return busy();

  const now = Date.now();
  const code = sixDigits();
  const link = randomToken();
  const linkHash = await sha256hex("gvadmlink:" + link);
  // A new request replaces the last one: only the newest email works.
  const prev = await get("admcode:" + email);
  if (prev && prev.link) await del("admlink:" + prev.link);
  await set("admcode:" + email, { code: await sha256hex("gvadmcode:" + email + ":" + code),
    link: linkHash, tries: 0, expires: now + ADMIN_TTL_MS });
  await set("admlink:" + linkHash, { email, expires: now + ADMIN_TTL_MS });

  const href = (ENV.ADMIN_PAGE || ADMIN_PAGE_DEFAULT) + "#signin=" + encodeURIComponent(link);
  const m = mailFor("admin", { link: href, code });
  try {
    await sendMail({ to: email, subject: m.subject, html: m.html, text: m.text });
  } catch (e) {
    await del("admcode:" + email); await del("admlink:" + linkHash);
    if (e.code === "NO_MAILER") return json(503, { error: "No email provider is configured on the Worker." });
    return json(502, { error: "Could not send the email: " + String(e.message || e).slice(0, 160) });
  }
  await audit(email, "sign-in code sent", "");
  return generic();
}

async function adminVerify(req, body) {
  const now = Date.now();
  const fail = async (msg, who) => {
    await audit(who || "?", "sign-in failed", msg.slice(0, 60));
    await new Promise(r => setTimeout(r, 300));
    return json(401, { error: msg });
  };
  if (await hitLimit("rladm:try:" + await ipHash(req), 3600000, 30))
    return json(429, { error: "Too many attempts from here. Wait an hour." });
  let email = null;
  if (body.link) {
    const linkHash = await sha256hex("gvadmlink:" + String(body.link).slice(0, 100));
    const rec = await getFresh("admlink:" + linkHash);
    if (!rec) return fail("That sign-in link has expired or was already used. Ask for a new one.");
    email = rec.email;
    const c = await get("admcode:" + email);
    await del("admlink:" + linkHash);                          // spend both
    if (c && c.link === linkHash) await del("admcode:" + email);
  } else {
    email = normEmail(body.email);
    const code = String(body.code || "").replace(/\D/g, "");
    const c = isEmail(email) ? await getFresh("admcode:" + email) : null;
    if (!c || code.length !== 6) return fail("That code is wrong or has expired. Ask for a new one.", email);
    if (!sameText(c.code, await sha256hex("gvadmcode:" + email + ":" + code))) {
      const tries = (c.tries || 0) + 1;
      if (tries >= ADMIN_MAX_TRIES) { await del("admcode:" + email); if (c.link) await del("admlink:" + c.link); }
      else await set("admcode:" + email, { ...c, tries });
      return fail(tries >= ADMIN_MAX_TRIES ? "Too many wrong codes. Ask for a new one."
                                           : "That code is wrong or has expired. Ask for a new one.", email);
    }
    await del("admcode:" + email);
    if (c.link) await del("admlink:" + c.link);
  }
  // Checked again: someone taken off the list since asking gets nothing.
  const role = await adminRole(email);
  if (!role) return fail("That address is not an administrator.", email);
  const t = randomToken();
  await set("adm:" + t, { user: email, email, via: "email", issued: now, expires: now + ADMIN_SESSION_MS });
  await audit({ user: email, via: "email" }, "signed in", "");
  return json(200, { ok: true, token: t, user: email, role, expires: now + ADMIN_SESSION_MS });
}

async function adminSignOut(bearer, body) {
  if (!bearer || bearer.startsWith(KEY_PREFIX)) return json(400, { error: "not a sign-in session" });
  const s = await get("adm:" + bearer);
  await del("adm:" + bearer);
  let ended = 1;
  if (body.all && s && s.email) {
    const r = await DB.prepare("DELETE FROM kv WHERE k LIKE 'adm:%' AND json_extract(v, '$.email') = ?").bind(s.email).run();
    ended += (r.meta && r.meta.changes) || 0;
  }
  if (s) await audit({ user: s.email || s.user, via: "email" }, body.all ? "signed out everywhere" : "signed out", "");
  return json(200, { ok: true, ended });
}

async function adminAdmins(who, method, body) {
  let list = await adminList();
  if (method === "POST") {
    const email = normEmail(body.email);
    if (!isEmail(email) || email.length > 254) return json(400, { error: "invalid email" });
    const stored = list.filter(a => !(a.fixed && a.added_by === "ADMIN_EMAILS"));
    if (body.remove) {
      const hit = list.find(a => a.email === email);
      if (!hit) return json(404, { error: "not an administrator" });
      if (hit.fixed) return json(400, { error: "that owner is set on the Worker (ADMIN_EMAILS) and cannot be removed here" });
      const owners = list.filter(a => a.role === "owner" && a.email !== email);
      if (hit.role === "owner" && !owners.length) return json(400, { error: "the last owner cannot be removed" });
      await set("admin:list", stored.filter(a => a.email !== email).map(({ fixed, ...a }) => a));
      // End their sessions now rather than at the next call.
      await DB.prepare("DELETE FROM kv WHERE k LIKE 'adm:%' AND json_extract(v, '$.email') = ?").bind(email).run();
      await audit(who, "removed administrator", email);
    } else {
      const role = body.role === "owner" ? "owner" : "admin";
      if (list.length >= 25 && !list.some(a => a.email === email)) return json(400, { error: "25 administrators is the limit" });
      const hit = stored.find(a => a.email === email);
      if (hit && hit.role === "owner" && role === "admin" && !list.some(a => a.role === "owner" && a.email !== email))
        return json(400, { error: "the last owner cannot be made an admin" });
      const next = hit ? stored.map(a => a.email === email ? { ...a, role } : a)
                       : [...stored, { email, role, added_by: who.user, at: Date.now() }];
      await set("admin:list", next.map(({ fixed, ...a }) => a));
      await audit(who, hit ? "changed role" : "added administrator", email + " as " + role);
    }
    list = await adminList();
  }
  return json(200, { ok: true, admins: list });
}

async function adminKeys(who, method, body) {
  const idx = (await get("admin:keys")) || [];
  const rows = [];
  for (const h of idx) {
    const k = await getFresh("admkey:" + h);
    if (k) rows.push({ id: h.slice(0, 12), name: k.name, scope: k.scope, created_by: k.created_by,
                       created: k.created, expires: k.expires, last_used: k.last_used || null });
  }
  const live = idx.filter(h => rows.some(r => r.id === h.slice(0, 12)));
  if (method === "POST" && body.revoke) {
    const h = live.find(x => x.slice(0, 12) === String(body.revoke));
    if (!h) return json(404, { error: "no such key" });
    await del("admkey:" + h);
    await set("admin:keys", live.filter(x => x !== h));
    await audit(who, "revoked API key", h.slice(0, 12));
    return json(200, { ok: true, revoked: h.slice(0, 12) });
  }
  if (method === "POST") {
    const name = String(body.name || "").replace(/[^\w .-]/g, "").trim().slice(0, 40);
    if (!name) return json(400, { error: "give the key a name, e.g. Claude" });
    const scope = body.scope === "write" ? "write" : "read";
    const days = Math.max(1, Math.min(90, parseInt(body.days, 10) || 30));
    if (live.length >= 10) return json(400, { error: "10 keys is the limit; revoke one first" });
    const key = KEY_PREFIX + randomToken();
    const h = await sha256hex("gvadmkey:" + key);
    const now = Date.now();
    await set("admkey:" + h, { name, scope, created_by: who.email, created: now, expires: now + days * 864e5 });
    await set("admin:keys", [...live, h]);
    await audit(who, "made API key", name + " (" + scope + ", " + days + " days)");
    return json(200, { ok: true, key, id: h.slice(0, 12), name, scope, expires: now + days * 864e5 });
  }
  if (live.length !== idx.length) await set("admin:keys", live);
  return json(200, { ok: true, keys: rows });
}

async function adminAudit(url) {
  const lim = Math.min(500, Math.max(10, parseInt(url.searchParams.get("limit"), 10) || 100));
  try {
    const rows = (await DB.prepare("SELECT ts, who, via, action, detail FROM admin_audit ORDER BY id DESC LIMIT ?").bind(lim).all()).results || [];
    return json(200, { ok: true, events: rows });
  } catch { return json(200, { ok: true, events: [] }); }
}

/* ---------- invite a colleague, from the admin page ----------
   Creates (or updates) the account and emails the branded invitation.
   This used to be POST /invite behind one shared INVITE_KEY, with the
   key's fallback value written into this public file; it now needs an
   administrator signed in by email (not an API key, since it sends mail
   to any address typed), is audited, and is limited to 50 a day. */
async function inviteColleague(body, who) {
  const day = new Date().toISOString().slice(0, 10);
  const sentToday = (await get("invites:day:" + day)) || 0;
  if (sentToday >= 50) return json(429, { error: "50 invitations a day is the limit." });
  const to = String(body.email || "").trim().toLowerCase();
  if (!isEmail(to) || to.length > 254 || to.split("@")[0].length > 64) return json(400, { error: "invalid email" });

  const now = Date.now();
  const prof = {};
  for (const k of ["name", "org", "role", "city", "state"]) {
    const v = String(body[k] || "").trim();
    if (v) prof[k] = v.slice(0, 200);
  }
  const had = await get("acct:" + to);
  /* Inviting somebody whose access was revoked does not restore it, and
     must not look as though it did. Un-revoking is a deliberate act on
     the admin page, not a side effect of re-sending an invitation. */
  if (had && had.revoked) return json(409, {
    error: "revoked",
    message: "Access for " + to + " has been revoked. Restore it on the " +
             "admin page before inviting them again."
  });
  const merged = { ...((had && had.profile) || {}), ...prof };
  // ...had first, for the same reason as /auth/request above.
  await set("acct:" + to, {
    ...(had || {}),
    email: to, profile: merged,
    created: (had && had.created) || now, updated: now,
    sign_ins: (had && had.sign_ins) || 0
  });
  if (!had) {
    const idx = (await get("idx:accounts")) || [];
    if (!idx.includes(to)) await set("idx:accounts", [...idx, to]);
  }

  /* Managed unless the sender explicitly asks for the open build.

     The default matters. An invitation is the one path where somebody
     who is not the author ends up with a copy, and the whole point of
     being able to revoke their access is that it works - which it only
     does in the managed edition. Defaulting to the open build would
     mean the common case silently produced the one where revocation
     leaves a fully working planner behind. */
  const edition = String(body.edition || "managed").toLowerCase() === "open"
    ? "open" : "managed";
  const m = mailFor("invite", {
    name: merged.name ? String(merged.name).split(" ")[0] : null,
    profile: { ...merged, email: to },
    note: String(body.note || "").trim().slice(0, 600),
    edition
  });
  try { await sendMail({ to, subject: m.subject, html: m.html, text: m.text }); }
  catch (e) {
    if (e.code === "NO_MAILER") return json(503, {
      error: "No email provider configured. Set BREVO_KEY on the Worker." });
    return json(502, { error: "Could not send: " + e.message });
  }
  await set("invites:day:" + day, sentToday + 1);
  await audit(who, "invited", to + " (" + edition + ")" + (had ? " - existing account" : ""));
  return json(200, { ok: true, sent: to, isNew: !had, edition });
}

/* ---------- Worker errors ----------
   There is no log a person can read without a Cloudflare login, so every
   5xx this Worker answers is kept here (the last 30 days, at most 500 rows)
   for the admin status page. Only the path, the status and the first 300
   characters of the error: never a body, a header or an address. */
async function logError(method, path, status, msg) {
  try {
    await DB.prepare("CREATE TABLE IF NOT EXISTS worker_errors (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, method TEXT, path TEXT, status INTEGER, msg TEXT)").run();
    await DB.prepare("INSERT INTO worker_errors (ts, method, path, status, msg) VALUES (?, ?, ?, ?, ?)")
      .bind(Date.now(), String(method).slice(0, 8), String(path).slice(0, 120), status, String(msg || "").slice(0, 300)).run();
    if (Math.random() < 0.1)
      await DB.prepare("DELETE FROM worker_errors WHERE ts < ? OR id <= (SELECT MAX(id) FROM worker_errors) - 500").bind(Date.now() - 30 * 864e5).run();
  } catch { /* logging must never become the error */ }
}

/* ---------- the admin status page ----------
   One read-only call for "how is the app doing". Everything comes from
   this Worker's own storage; mail health has its own routes because those
   ask Brevo and are slower. */
async function adminStatus() {
  const now = Date.now(), H = 3600e3, D = 864e5;
  const one = async (q, ...a) => { try { return await DB.prepare(q).bind(...a).first(); } catch { return null; } };
  const all = async (q, ...a) => { try { return (await DB.prepare(q).bind(...a).all()).results || []; } catch { return []; } };

  const accts = (await all("SELECT v FROM kv WHERE k LIKE 'acct:%'")).map(r => { try { return JSON.parse(r.v); } catch { return {}; } });
  const seen = a => Math.max(a.active_at || 0, a.last_seen || 0);
  const within = ms => accts.filter(a => now - seen(a) < ms).length;
  const sess = await all("SELECT v FROM kv WHERE k LIKE 'sess:%'");
  const live = new Set();
  for (const r of sess) { try { const s = JSON.parse(r.v); if (s.expires > now) live.add(s.email); } catch {} }

  await fieldEnsure();
  const codes = await one("SELECT COUNT(*) n, SUM(CASE WHEN redeemed_by IS NOT NULL AND redeemed_by <> '(revoked)' THEN 1 ELSE 0 END) used, SUM(CASE WHEN redeemed_by = '(revoked)' THEN 1 ELSE 0 END) revoked FROM field_codes");
  const hubs = await all("SELECT id, hub, owner, fw, created, last_seen FROM field_devices ORDER BY COALESCE(last_seen, 0) DESC LIMIT 50");
  const rd = await one("SELECT COUNT(*) n, SUM(CASE WHEN received > ? THEN 1 ELSE 0 END) d1, SUM(CASE WHEN received > ? THEN 1 ELSE 0 END) d7, MAX(received) last FROM field_readings", now - D, now - 7 * D);

  const oidx = (await get("idx:orders")) || [];
  const orders = [];
  for (const id of oidx.slice(-20).reverse()) {
    const o = await get("order:" + id);
    if (o) orders.push({ id: o.id, at: o.at, test: !!o.test, name: o.name, email: o.email, city: o.city,
                         items: o.items, mail_error: o.mail_error || null });
  }

  const errs = await all("SELECT ts, method, path, status, msg FROM worker_errors ORDER BY id DESC LIMIT 25");
  const e24 = await one("SELECT COUNT(*) n FROM worker_errors WHERE ts > ?", now - D);
  const n = (await get("app:notice")) || {};

  return json(200, {
    ok: true, at: now,
    patch: (await get("patch")) || {},
    notice: { title: n.title || "", message: n.message || "", killed: !!n.killed, only: n.only || "",
              latest: n.latest || "", min: n.min || "", min_managed: n.min_managed || "",
              latest_mac: n.latest_mac || "", min_mac: n.min_mac || "", updated: n.updated || 0, by: n.by || null },
    accounts: { total: accts.length, signed_in_ever: accts.filter(a => a.sign_ins > 0).length,
                revoked: accts.filter(a => a.revoked).length,
                active_24h: within(D), active_7d: within(7 * D), active_30d: within(30 * D),
                with_live_session: live.size },
    field: {
      codes: { total: (codes && codes.n) || 0, activated: (codes && codes.used) || 0, revoked: (codes && codes.revoked) || 0 },
      hubs: { total: hubs.length, online_15m: hubs.filter(h => h.last_seen && now - h.last_seen < 15 * 60e3).length,
              seen_24h: hubs.filter(h => h.last_seen && now - h.last_seen < D).length,
              list: hubs.map(h => ({ id: h.id, hub: h.hub, owner: h.owner, fw: h.fw, created: h.created, last_seen: h.last_seen })) },
      readings: { total: (rd && rd.n) || 0, last_24h: (rd && rd.d1) || 0, last_7d: (rd && rd.d7) || 0, last_received: (rd && rd.last) || null }
    },
    shop: { total: oidx.length, recent: orders },
    mail: { provider: ENV.BREVO_KEY ? "brevo" : ENV.RESEND_KEY ? "resend" : null, sender: SENDER },
    errors: { last_24h: (e24 && e24.n) || 0, recent: errs },
    admin: { count: (await adminList()).length, password_login: !(await pwRetired()) && !!(ENV.ADMIN_USER && ENV.ADMIN_PASS) }
  });
}

/* ---------- field-kit codes, made from the admin page ----------
   The same codes as scripts/make_kit_codes.js: 16 signs from a 31-sign
   alphabet, shown as GV-XXXX-XXXX-XXXX-XXXX, stored only as
   SHA-256("gvkit:" + the 16 signs) with the next kit-NNN label. The plain
   codes are in this one response and nowhere else, so the page has to
   print them now; a lost sheet is fixed by withdrawing its kits. */
const KIT_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
function kitCode() {
  let c = "";
  const b = new Uint8Array(1);
  while (c.length < 16) { crypto.getRandomValues(b); if (b[0] < 248) c += KIT_ALPHABET[b[0] % 31]; }
  return c;
}
async function adminKitCodes(adm, body) {
  await fieldEnsure();
  const n = Math.max(1, Math.min(50, parseInt(body.count, 10) || 10));
  const day = new Date().toISOString().slice(0, 10);
  const made = (await get("kitcodes:day:" + day)) || 0;
  if (made + n > 200) return json(429, { error: "200 codes a day is the limit." });
  const rows = await DB.prepare("SELECT kit FROM field_codes WHERE kit LIKE 'kit-%'").all();
  let top = 0;
  for (const r of (rows.results || [])) { const k = parseInt(String(r.kit).slice(4), 10); if (k > top) top = k; }
  const now = Date.now(), out = [], stmts = [];
  for (let i = 0; i < n; i++) {
    const c = kitCode();
    const kit = "kit-" + String(top + 1 + i).padStart(3, "0");
    out.push({ kit, code: "GV-" + c.match(/.{4}/g).join("-") });
    stmts.push(DB.prepare("INSERT INTO field_codes (hash, kit, created) VALUES (?, ?, ?)").bind(await codeHash(c), kit, now));
  }
  await DB.batch(stmts);
  await set("kitcodes:day:" + day, made + n);
  const log = (await get("kitcodes:log")) || [];
  await audit(adm, "made kit codes", out[0].kit + " to " + out[out.length - 1].kit);
  await set("kitcodes:log", [...log, { at: now, by: adm.user, from: out[0].kit, to: out[out.length - 1].kit }].slice(-200));
  return json(200, { ok: true, codes: out, created: now });
}
async function adminKitList() {
  await fieldEnsure();
  const rows = (await DB.prepare("SELECT kit, created, redeemed_by, redeemed_at FROM field_codes ORDER BY created DESC, kit DESC LIMIT 500").all()).results || [];
  return json(200, { ok: true, kits: rows.map(r => ({ kit: r.kit, created: r.created,
    state: r.redeemed_by === "(revoked)" ? "withdrawn" : r.redeemed_by ? "activated" : "unused",
    account: r.redeemed_by && r.redeemed_by !== "(revoked)" ? r.redeemed_by : null, at: r.redeemed_at || null })),
    log: ((await get("kitcodes:log")) || []).slice(-20).reverse() });
}
/* Withdraw a kit's code: it can no longer be activated, and an account it
   was activated on loses the kit (fieldKitOf finds nothing). */
async function adminKitRevoke(who, body) {
  await fieldEnsure();
  const kits = (Array.isArray(body.kits) ? body.kits : [body.kit]).map(k => String(k || "")).filter(k => /^kit-\d{3,6}$/.test(k)).slice(0, 50);
  if (!kits.length) return json(400, { error: "name the kit, e.g. kit-011" });
  let n = 0;
  for (const k of kits) {
    const r = await DB.prepare("UPDATE field_codes SET redeemed_by = '(revoked)', redeemed_at = ? WHERE kit = ?").bind(Date.now(), k).run();
    n += (r.meta && r.meta.changes) || 0;
  }
  await audit(who, "withdrew kit codes", kits.join(", "));
  return json(200, { ok: true, withdrawn: n });
}

async function handle(req) {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

  const url = new URL(req.url);
  // Strip the function prefix so routes read the same as they did on the
  // old host, whether Netlify called us through /api/* or directly.
  const path = url.pathname
    .replace(/^\/\.netlify\/functions\/api/, "")
    .replace(/^\/api/, "")
    .replace(/\/+$/, "") || "/";
  const method = req.method.toUpperCase();

  /* Read once, at the top. This used to be declared halfway down the route
     list, which was fine until a route ABOVE it needed a session - gating
     the Library on sign-in then threw "Cannot access 'bearer' before
     initialization" on every call, a 500 rather than the 401 it was meant
     to be. It is derived from the request and depends on nothing, so the
     top of the handler is where it belongs. */
  const bearer = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();

  /* ONE ROUTE SENDS A FILE, NOT JSON, AND MUST NOT COME THROUGH HERE.

     Every non-GET request used to be read as text and capped at 900 KB
     before routing. That cap is right for the JSON this API otherwise
     takes - a 900 KB design is already implausible - and fatal for an
     upload: a review clip was refused at 413 "too large" no matter how
     small it was, because 1 MB is over the limit too.

     Worse than the cap: `req.text()` CONSUMES the body. Raising the number
     alone would have moved the failure to `req.arrayBuffer()` returning
     nothing, which reads as a corrupt upload rather than a rejected one.

     So the media route is excluded and reads its own body, with its own
     limit, in its own handler. */
  const rawBodyRoute = method === "POST" && path === "/admin/reviews/media";

  let body = {};
  /* Kept as received: /field/readings checks an HMAC over these exact
     bytes, and re-serialising the parsed object would not reproduce them. */
  let rawText = "";
  if (method !== "GET" && !rawBodyRoute) {
    try {
      const raw = await req.text();
      if (raw.length > LIMITS.bodyBytes) return json(413, { error: "too large" });
      rawText = raw;
      body = raw ? JSON.parse(raw) : {};
    } catch { body = {}; }
    if (!body || typeof body !== "object") body = {};
  }

  try {
    /* ---------- health ---------- */
    if (path === "/health" || path === "/") {
      return json(200, { ok: true, service: "green-vision-api",
                         mailer: ENV.BREVO_KEY ? "brevo"
                               : ENV.RESEND_KEY ? "resend" : null });
    }

    /* ---------- ask for a sign-in link ---------- */
    if (method === "POST" && path === "/auth/request") {
      const email = String(body.email || "").trim().toLowerCase();
      const state = String(body.state || "");
      if (!isEmail(email)) return json(400, { error: "invalid email" });
      /* Length, before state. A 60-character local part sailed past
         isEmail() and then tripped the state check, so the caller was told
         "missing state" about a state that was present and correct - and
         went looking for a bug in their own code. RFC 5321 caps the local
         part at 64 and the whole address at 254; say which one it is. */
      if (email.length > 254 || email.split("@")[0].length > 64)
        return json(400, { error: "email address too long" });
      if (!state || state.length < 16) return json(400, { error: "missing state" });

      /* Refused before the rate limiter and before any mail goes out. A
         revoked account that could still request links would get an email,
         click it, and be turned away at the exchange - which spends our
         sending quota to deliver a dead end. */
      const known = await get("acct:" + email);
      if (known && known.revoked) return json(403, revokedBody(known));

      /* Rate limit per address, or this is a free mail cannon pointed at
         anyone whose address you can type - and it is our sending
         reputation that pays for it. */
      const rlKey = "rl:" + email;
      const now = Date.now();
      const hits = ((await get(rlKey)) || []).filter(t => now - t < 60000);
      if (hits.length >= 3) return json(429, { error: "Too many sign-in emails. Wait a minute." });
      await set(rlKey, [...hits, now]);

      const profile = body.profile && typeof body.profile === "object" ? body.profile : {};
      const token = randomToken();
      await set("tok:" + token,
                { email, state, profile, created: now, used: false,
                  expires: now + TOKEN_TTL_MS });

      const existing = await get("acct:" + email);
      const isNew = !existing;
      const merged = { ...((existing && existing.profile) || {}) };
      for (const [k, v] of Object.entries(profile)) {
        if (v !== "" && v != null) merged[k] = typeof v === "string" ? v.slice(0, 200) : v;
      }
      /* Spread `existing` first. Listing the fields explicitly used to be
         enough, but an account now carries state that is not in that list -
         revoked, revoked_at, revoked_reason - and rebuilding the object from
         named fields silently dropped it. That is a privilege escalation by
         accident: a revoked person asking for a sign-in link would have
         cleared their own revocation on the way past. */
      await set("acct:" + email, {
        ...(existing || {}),
        email, profile: merged,
        created: (existing && existing.created) || now,
        updated: now, sign_ins: (existing && existing.sign_ins) || 0
      });
      if (isNew) {
        const idx = (await get("idx:accounts")) || [];
        if (!idx.includes(email)) await set("idx:accounts", [...idx, email]);
      }

      const link = url.origin + "/auth/verify?token=" + encodeURIComponent(token);
      const m = mailFor(isNew ? "welcome" : "signin",
                        { name: merged.name ? String(merged.name).split(" ")[0] : null, link });
      try {
        await sendMail({ to: email, subject: m.subject, html: m.html, text: m.text });
      } catch (e) {
        if (e.code === "NO_MAILER") {
          return json(503, { error: "No email provider is configured. Set " +
            "BREVO_KEY on the Worker (Brevo free tier, sender verified as " +
            SENDER + ")." });
        }
        return json(502, { error: "Could not send the email: " + e.message });
      }
      return json(200, { ok: true, isNew });
    }

    /* ---------- the click in the mail ----------
       This must NOT spend the token. Mail scanners follow links before the
       reader ever sees them, and a token spent by a scanner is a sign-in
       the reader can never complete. The page hands the token to the app,
       and /auth/exchange is what consumes it. */
    if (method === "GET" && path === "/auth/verify") {
      const token = url.searchParams.get("token") || "";
      const rec = token ? await getFresh("tok:" + token) : null;
      if (!rec) return html(200, page("This link has expired",
        "Sign-in links last 15 minutes and work once. Open Green Vision and ask for a new one."));
      if (rec.used) return html(200, page("This link has already been used",
        "Open Green Vision and ask for a new one."));
      const deep = "greenvision://auth?token=" + encodeURIComponent(token) +
                   "&state=" + encodeURIComponent(rec.state || "");
      return html(200, page("Opening Green Vision…",
        "If nothing happens, use the button below.", deep));
    }

    /* ---------- the app exchanges the token for a session ---------- */
    if (method === "POST" && path === "/auth/exchange") {
      const token = String(body.token || "");
      const state = String(body.state || "");
      const rec = token ? await getFresh("tok:" + token) : null;
      if (!rec) return json(400, { error: "expired" });
      if (rec.used) return json(400, { error: "already used" });
      /* The state proves this callback belongs to a sign-in THIS copy of
         the app started. Without it, any page could fire a greenvision://
         link and sign the reader into somebody else's account. */
      if (!state || state !== rec.state) return json(400, { error: "state mismatch" });

      await set("tok:" + token, { ...rec, used: true });

      const now = Date.now();
      const acct = (await get("acct:" + rec.email)) || { email: rec.email, profile: {}, created: now };
      /* Revoked between asking for the link and clicking it. The token is
         left unspent: it will expire on its own, and burning it here would
         mean an administrator who revokes by mistake cannot simply restore
         access and tell the person to click the link they already have. */
      if (acct.revoked) return json(403, revokedBody(acct));
      const isFirst = !acct.sign_ins;
      const updated = { ...acct, sign_ins: (acct.sign_ins || 0) + 1, last_seen: now };
      await set("acct:" + rec.email, updated);

      const session = randomToken();
      await set("sess:" + session,
                { email: rec.email, issued: now, expires: now + SESSION_TTL_MS });

      if (!isFirst) {
        const m = mailFor("notice", {
          name: (updated.profile || {}).name ? String(updated.profile.name).split(" ")[0] : null });
        try { await sendMail({ to: rec.email, subject: m.subject, html: m.html, text: m.text }); }
        catch { /* a sign-in must not fail because a notice did */ }
      }
      return json(200, { ok: true, email: rec.email, session,
                         profile: updated.profile || {}, sign_ins: updated.sign_ins,
                         isNew: isFirst });
    }

    /* ---------- the public Library ---------- */
    /* ---------- roughly where the caller is ----------

       Electron ships without a Google geolocation API key, so Chromium's
       network location provider is absent and navigator.getCurrentPosition
       always fails with POSITION_UNAVAILABLE - "Failed to query location
       from network service". There is no page-side fix for that; the
       "My location" button simply could not work on the desktop.

       Cloudflare already resolves the connecting IP to a coarse location
       and hands it to the Worker for free. Using that avoids adding a
       third-party lookup service and avoids a billable Google key, and the
       app is talking to this host anyway.

       It is CITY-level and derived from the network route, not from the
       device. A VPN or a corporate connection will place the reader
       somewhere else entirely, so the response says how it was obtained and
       the app labels it approximate rather than presenting it as a fix.

       No session required: it reveals nothing the caller does not already
       know about themselves, and the button has to work before sign-in. */
    if (method === "GET" && path === "/whereami") {
      const cf = req.cf || {};
      const lat = parseFloat(cf.latitude), lon = parseFloat(cf.longitude);
      if (!isFinite(lat) || !isFinite(lon)) {
        return json(503, { error: "no location for this connection" });
      }
      return json(200, {
        ok: true, lat, lon,
        city: cf.city || null,
        region: cf.region || null,
        country: cf.country || null,
        source: "ip",
        accuracy: "city"
      });
    }

    /* ---------- the shared Library ----------

       Shared between every Green Vision account, and readable only with one.
       It was open to anyone who knew the URL, which is wrong for what it
       actually holds: named designs, with the author's name, organisation
       and role attached. That is a directory of who is planning what, and
       publishing to colleagues is not publishing to the web.

       Deliberately NOT filtered to the caller - the whole point is to see
       what other people have published. What is private is History, and
       that lives under u:<email>:history where it cannot be reached by
       anyone else. */
    if (method === "GET" && path === "/library") {
      const s = bearer ? await getFresh("sess:" + bearer) : null;
      if (!s) return json(401, { error: "sign in first" });
      const a = await get("acct:" + s.email);
      if (a && a.revoked) return json(403, revokedBody(a));
      const index = (await get("lib:index")) || [];
      return json(200, { ok: true, designs: index.slice(0, LIMITS.library) });
    }

    /* ---------- admin: a username and password, not a magic link ----------
       Different audience, different mechanism. This is a list of everybody
       who has an account, so it is gated on a shared credential held in the
       environment rather than on an emailed link to one of them. */
    if (method === "POST" && path === "/admin/login") {
      /* Being retired: email sign-in replaces it. It works only while
         ADMIN_USER and ADMIN_PASS are both set on the Worker (there is no
         fallback password any more) and until an owner retires it. */
      if (await pwRetired()) return json(410, { error: "password sign-in has been retired: sign in with your email" });
      if (!ENV.ADMIN_USER || !ENV.ADMIN_PASS) return json(410, { error: "password sign-in is not configured: sign in with your email" });
      const u = String(body.username || ""), p = String(body.password || "");
      const U = ENV.ADMIN_USER;
      const P = ENV.ADMIN_PASS;
      /* Constant-time-ish compare. Length is allowed to leak; the bytes are
         not, so a timing oracle cannot walk the password out character by
         character. */
      // Constant-time-ish compare, written out because Workers have no
      // Buffer and no timingSafeEqual. Length is allowed to leak; the bytes
      // are not, so a timing oracle cannot walk the password out.
      const eq = (a, b) => {
        if (a.length !== b.length) return false;
        let d = 0;
        for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
        return d === 0;
      };
      if (!eq(u, U) || !eq(p, P)) {
        await audit(u.slice(0, 40) || "?", "password sign-in failed", "");
        await new Promise(r => setTimeout(r, 400));   // blunt the guessing rate
        return json(401, { error: "wrong username or password" });
      }
      await audit({ user: u, via: "password" }, "signed in", "");
      const t = randomToken();
      await set("adm:" + t, { user: u, issued: Date.now(),
                              expires: Date.now() + 12 * 60 * 60 * 1000 });
      return json(200, { ok: true, token: t, user: u });
    }

    /* ---------- administrators: email sign-in, keys, status ---------- */
    if (method === "POST" && path === "/admin/auth/request") return await adminRequest(req, body);
    if (method === "POST" && path === "/admin/auth/verify") return await adminVerify(req, body);
    if (method === "POST" && path === "/admin/signout") return await adminSignOut(bearer, body);
    if (path.startsWith("/admin/") && ["/admin/whoami", "/admin/status", "/admin/kitcodes",
        "/admin/kitcodes/revoke", "/admin/admins", "/admin/keys", "/admin/audit", "/admin/security"].includes(path)) {
      const needs = {
        "/admin/whoami": "read", "/admin/status": "read", "/admin/audit": "read",
        "/admin/kitcodes": method === "GET" ? "read" : "write", "/admin/kitcodes/revoke": "write",
        "/admin/admins": method === "GET" ? "read" : "owner",
        "/admin/keys": "owner", "/admin/security": method === "GET" ? "read" : "owner"
      };
      if (method !== "GET" && method !== "POST") return json(405, { error: "GET or POST" });
      const who = await gate(bearer, needs[path], method === "GET" ? null : method, path);
      if (who instanceof Response) return who;
      if (path === "/admin/whoami") return json(200, { ok: true, user: who.user, role: who.role, via: who.via, scope: who.scope });
      if (path === "/admin/status") return await adminStatus();
      if (path === "/admin/audit") return await adminAudit(url);
      if (path === "/admin/kitcodes") return method === "GET" ? await adminKitList() : await adminKitCodes(who, body);
      if (path === "/admin/kitcodes/revoke") return await adminKitRevoke(who, body);
      if (path === "/admin/admins") {
        // A key may see that there are administrators, not who they are.
        if (who.via === "key") return json(200, { ok: true, count: (await adminList()).length });
        return await adminAdmins(who, method, body);
      }
      if (path === "/admin/keys") return await adminKeys(who, method, body);
      if (path === "/admin/security") {
        if (method === "POST" && body.retire_password === true) {
          await set("admin:pw_retired", { at: Date.now(), by: who.user });
          await DB.prepare("DELETE FROM kv WHERE k LIKE 'adm:%' AND json_extract(v, '$.email') IS NULL").run();
          await audit(who, "retired password sign-in", "");
        }
        return json(200, { ok: true, password_login_retired: await pwRetired(),
                           password_login_configured: !!(ENV.ADMIN_USER && ENV.ADMIN_PASS) });
      }
    }

    /* Mint a sign-in link without sending mail. ADMIN ONLY.

       Two reasons it exists. It is the fallback when the mail provider is
       down or unconfigured - an administrator can still get somebody in
       rather than the whole product being blocked on a third party. And it
       is what makes the auth flow testable end to end without a mailbox,
       which is how the rest of this file was verified.

       It is exactly as dangerous as it sounds, so it is gated on the admin
       credential and nothing else: with it you can sign in AS anybody. The
       ordinary /auth/request route is the one users touch, and it only ever
       sends the link to the address that asked for it. */
    if (method === "POST" && path === "/admin/signin-link") {
      const adm = await gate(bearer, "write", method, path);
      if (adm instanceof Response) return adm;
      const email = String(body.email || "").trim().toLowerCase();
      const state = String(body.state || "");
      if (!isEmail(email)) return json(400, { error: "invalid email" });
      /* Length, before state. A 60-character local part sailed past
         isEmail() and then tripped the state check, so the caller was told
         "missing state" about a state that was present and correct - and
         went looking for a bug in their own code. RFC 5321 caps the local
         part at 64 and the whole address at 254; say which one it is. */
      if (email.length > 254 || email.split("@")[0].length > 64)
        return json(400, { error: "email address too long" });
      if (!state || state.length < 16) return json(400, { error: "missing state" });

      const now = Date.now();
      const token = randomToken();
      await set("tok:" + token, { email, state, profile: {}, created: now,
                                  used: false, expires: now + INVITE_TTL_MS });
      const existing = await get("acct:" + email);
      if (!existing) {
        await set("acct:" + email, { email, profile: {}, created: now,
                                     updated: now, sign_ins: 0 });
        const idx = (await get("idx:accounts")) || [];
        if (!idx.includes(email)) await set("idx:accounts", [...idx, email]);
      }
      return json(200, { ok: true, email,
        verify: url.origin + "/auth/verify?token=" + encodeURIComponent(token),
        deep: "greenvision://auth?token=" + encodeURIComponent(token) +
              "&state=" + encodeURIComponent(state),
        token, expires_in_days: 7 });
    }

    /* ---------- what the app is told when it starts ----------

       Two things an administrator needs and had no way to do: tell everybody
       an update exists, and stop the app working if something is badly wrong
       with a build that is already on people's machines.

       PUBLIC on purpose. The app asks for this before anybody signs in - a
       broken build has to be stoppable for signed-out users too - and it
       carries nothing secret: a message, a version and a flag.

       FAIL-OPEN is the rule on the app side, not here. This endpoint being
       unreachable must never disable anybody: the app runs offline by
       design, and an aeroplane must not look like a revoked licence. */
    /* ---------- the patch channel --------------------------------------

       WHY A SECOND, SMALLER UPDATE PATH EXISTS.

       The installer is 1.33 GB, and almost none of it is the app. It is a
       CPython build, a 1.5-billion-parameter model and a map index of 3.2
       million buildings - none of which change when a label is wrong, a
       button is dead, or a cost line double-counts. The thing that changes
       is the studio: one HTML file with about 870 KB of JavaScript in it.

       Before this, fixing a typo meant asking every user to download 1.33
       GB again, and asking that often enough that they stop doing it. So
       the studio can now be replaced on its own: the app fetches a patch
       manifest at startup, and if there is a newer studio than the one it
       shipped with, it downloads roughly a megabyte, checks the hash, and
       renders from that instead.

       THE HASH IS THE WHOLE SECURITY MODEL. The patch is a page the app
       executes, so a patch nobody verified is arbitrary code execution
       with extra steps. The Worker stores a SHA-256 recorded by an
       administrator; the app refuses anything that does not match it, byte
       for byte, and keeps running the copy it already trusted.

       What a patch CANNOT do is change Python, the model, the map index or
       Electron's own main process. Those still need the installer, and
       `min_app` is how a patch says which builds it is safe on. */
    if (method === "GET" && path === "/app/patch") {
      const pt = (await get("patch")) || {};
      if (!pt.version || !pt.url || !pt.sha256) return json(200, { ok: true, patch: null });

      /* A patch is written against a particular app. Handing a 1.5.x studio
         to a 1.3.x shell gives the reader a page calling into a bridge that
         does not exist yet, which fails in a way nobody can act on. */
      const running = String(url.searchParams.get("v") || "").slice(0, 20);
      if (pt.min_app && running && cmpVer(running, pt.min_app) < 0)
        return json(200, { ok: true, patch: null, why: "needs app " + pt.min_app });

      return json(200, {
        ok: true,
        patch: {
          version: pt.version,          // the studio's version, not the app's
          url: pt.url,                  // served by GitHub Pages, not by us
          sha256: pt.sha256,
          bytes: pt.bytes || 0,
          notes: pt.notes || "",
          min_app: pt.min_app || "",
          updated: pt.updated || 0
        }
      });
    }

    if (method === "GET" && path === "/app/notice") {
      const n = (await get("app:notice")) || {};
      /* Which build is asking.

         The two editions are separate applications to Windows - different
         appId, different install directory - so offering a managed user the
         open installer does not update them, it installs a second, UNGATED
         copy alongside the gated one. That is the opposite of what the
         managed build exists for.

         The app reports its own edition; anything that does not say is
         treated as the open build, which is what every copy shipped before
         1.1.3 will do. Those older managed copies still get the open link
         and have to be updated by hand once - there is no way to tell them
         apart from here, because they never said. */
      const managed = url.searchParams.get("edition") === "managed";
      /* macOS is built by a separate workflow on a separate cadence, so a
         floor set when Windows ships would lock every Mac out and offer
         them the version they are already running. `min_mac` is its own
         number: leave it empty and Macs are never forced, which is the
         right default for a platform that can fall behind. */
      const platform = String(url.searchParams.get("platform") || "").toLowerCase();
      const isMac = platform === "mac" || platform === "darwin";
      /* A copy that does not SAY what it runs on is not a Windows copy.
         `platform` shipped in 1.3.1, so every Mac still on 1.3.0 - which
         is every Mac, because Mac is deliberately held back - sends
         nothing at all. Treating silence as Windows handed those Macs the
         Windows floor of 1.3.1 and a blocking screen pointing at an .exe
         they cannot run and a version that does not exist for them.
         Unknown means unknown: no floor, and no claim about what the
         newest build is. Only a copy that names its platform gets held to
         that platform's numbers. */
      /* ...but "no floor for anyone who did not say" exempted precisely the
         builds a compulsory update is FOR. A managed 1.3.0 asks with nothing
         but `edition`, so it was handed min:"" and never showed the blocking
         screen, however high the floor was set. The oldest copies - the ones
         most likely to be broken - were the only ones escaping it.

         So silence is read as Windows, but ONLY while no Mac artefact is
         recorded. Nothing in `min_mac`, `latest_mac` or `file_mac` means no
         Mac build has been published, and a copy that did not name its
         platform can only be a Windows one. Record any of those three and
         this reverts on its own: silence goes back to meaning unknown, and
         no Mac is handed a Windows floor it cannot satisfy. The blocking
         screen's link is the download PAGE for the edition, not an .exe, so
         even a wrong guess here points somewhere a reader can act on. */
      const macPublished = !!(n.min_mac || n.latest_mac || n.file_mac);
      const known = isMac || platform === "windows" || platform === "win32" ||
                    !macPublished;
      return json(200, {
        ok: true,
        edition: managed ? "managed" : "open",
        killed: !!n.killed,
        message: n.message || "",
        /* A title naming a Windows-only version is wrong on a Mac and
           wrong on a copy that never said. Both get the neutral one. */
        title: (known && !isMac) ? (n.title || "") : (n.title_other || ""),
        /* The floor, below which the app stops and insists.
           `min_managed` applies it to the managed edition alone, so the
           invited build can be held at a current version without blocking
           the open build, which people run offline and for free and which
           has no account to enforce anything against. */
        min: !known
               ? ""
               : isMac
                 ? (n.min_mac || "")
                 : ((managed && n.min_managed) ? n.min_managed : (n.min || "")),
        /* The newest build FOR THIS PLATFORM. Announcing a Windows version
           number to a Mac makes every Mac look out of date forever. */
        latest: !known ? "" : isMac ? (n.latest_mac || "") : (n.latest || ""),
        download: managed ? (ENV.DOWNLOAD_MANAGED_PAGE || (DOWNLOAD.replace(/\/?$/, "/") + "managed.html"))
                          : DOWNLOAD,    // the friendly page, per edition
        /* Never hand a Mac a .exe. With no Mac artefact recorded, the
           download PAGE is the honest answer - it has both columns on it
           and says which is which. */
        file: managed ? DOWNLOAD_MANAGED
              : isMac ? (n.file_mac || DOWNLOAD)
              : !known ? DOWNLOAD
              : (n.file || DOWNLOAD_FILE),
        sha256_mac: n.sha256_mac || "",
        sha256: n.sha256 || "",
        size: n.size || "",
        // When set, only this signed-in address should act on the notice.
        // It exists so an administrator can rehearse an announcement without
        // interrupting everybody who has the app installed - the alternative
        // being to test on the whole userbase, which nobody sensible will do,
        // so the feature would go untested instead.
        only: n.only || "",
        updated: n.updated || 0
      });
    }

    /* ---------- the shared traffic key ----------------------------------

       ONE key, held here, used by everybody who is signed in.

       Before this, live traffic speeds needed each reader to go and get
       their own TomTom key and paste it into the app. Almost nobody does
       that, so the congestion column said "modelled" for almost everybody
       while the app talked about measured speeds.

       THE KEY IS NEVER SENT TO THE BROWSER. It would be trivially readable
       in devtools by anyone signed in, and a leaked key is somebody else's
       quota and somebody else's bill. So the Worker holds it and proxies
       the call: the page asks this endpoint for a point, this endpoint asks
       TomTom, and only the flow figures come back. That also makes the
       usage attributable and rate-limitable, which a key pasted into a
       thousand browsers never is. */
    /* ---------- reviews -------------------------------------------------

       Public to read, admin to write. The text lives here; the media lives
       in the downloads repository and is served by GitHub Pages, because
       Pages sends a real content-type and honours range requests - so a
       video plays inside the page. A release asset is served as an
       attachment and would download instead, which is the one behaviour
       this feature must not have. */
    if (method === "GET" && path === "/app/reviews") {
      const rows = (await get("app:reviews")) || [];
      // Newest first, and only what the page renders.
      return json(200, { ok: true, reviews: rows.map(r => ({
        id: r.id, name: r.name, role: r.role, stars: r.stars,
        text: r.text, media: r.media, caption: r.caption, at: r.at })) });
    }

    if (method === "POST" && path === "/admin/reviews") {
      const adm = await gate(bearer, "write", method, path);
      if (adm instanceof Response) return adm;
      const rows = (await get("app:reviews")) || [];

      if (body.delete) {
        const left = rows.filter(r => r.id !== String(body.delete));
        await set("app:reviews", left);
        return json(200, { ok: true, removed: rows.length - left.length });
      }

      const rec = {
        id: randomToken().slice(0, 12),
        name: String(body.name || "").slice(0, 120),
        role: String(body.role || "").slice(0, 160),
        // Half stars allowed: 8.5 out of 10 is 4.25, honestly shown as 4.5, not 4 or 5.
        stars: Math.max(0, Math.min(5, Math.round((parseFloat(body.stars) || 0) * 2) / 2)),
        text: String(body.text || "").slice(0, 4000),
        /* A PATH inside the site, never a URL. The page refuses anything
           that is not reviews/media/<name>, and so does this: a reviews
           list that accepts a full URL is a way to have the site embed
           somebody else's content. */
        media: String(body.media || "").replace(/[^A-Za-z0-9._/-]/g, "").slice(0, 200),
        caption: String(body.caption || "").slice(0, 300),
        at: Date.now(), by: adm.user
      };
      if (rec.media && !/^reviews\/media\/[A-Za-z0-9._-]+$/.test(rec.media)) {
        return json(400, { error: "media must be reviews/media/<filename>" });
      }
      if (!rec.text && !rec.media) {
        return json(400, { error: "a review needs words, a picture or a video" });
      }
      rows.unshift(rec);
      await set("app:reviews", rows.slice(0, 200));
      return json(200, { ok: true, review: rec });
    }

    /* Upload a photo or a clip into the downloads repository, so Pages can
       serve it.

       SIZE. GitHub's Contents API takes base64, which inflates a file by a
       third, and a Worker has 128 MB of memory to hold both the bytes and
       the encoding of them. 40 MB of video is about 54 MB encoded and fits
       with room to work in; past that this refuses with a number rather
       than dying halfway through an upload, which is the failure that
       looks like the feature being broken. GitHub Pages itself will not
       serve a file over 100 MB at all.

       It needs a fine-grained token with Contents: write on the downloads
       repository, set with:  npx wrangler secret put GITHUB_TOKEN */
    if (method === "POST" && path === "/admin/reviews/media") {
      const adm = await gate(bearer, "write", method, path);
      if (adm instanceof Response) return adm;
      if (!ENV.GITHUB_TOKEN) {
        return json(503, { error: "no GITHUB_TOKEN is set on this worker, so " +
                                  "media cannot be published" });
      }
      const name = String(req.headers.get("x-gv-filename") || "")
                     .replace(/[^A-Za-z0-9._-]/g, "").slice(0, 80);
      if (!name || !/\.(mp4|webm|mov|png|jpe?g|gif|webp|avif)$/i.test(name)) {
        return json(400, { error: "filename must end in mp4, webm, mov, png, jpg, gif, webp or avif" });
      }

      /* RAW BINARY IN, base64 out.
         
         This used to take the file as base64 inside a JSON body, which is
         the worst shape available: the browser inflates the file by a
         third, then JSON.parse holds a second copy of that. A Worker has
         128 MB, so a 40 MB clip was already near the edge and anything
         larger died mid-upload.

         Taking the bytes raw and encoding them here costs one buffer plus
         one string instead of two strings plus a buffer, which is what
         lets the ceiling go up rather than the failures. */
      const buf = new Uint8Array(await req.arrayBuffer());
      const bytes = buf.byteLength;

      /* 32 MB, and the number is measured rather than reasoned about.

         A Worker has 128 MB of memory and this handler has to hold the
         file, its base64 (a third larger again) and the JSON wrapping that
         - so the real ceiling is well under what GitHub would accept.
         Tested against this deployment: 8, 16, 24, 32 and 36 MB all
         succeed; 40 MB dies with Cloudflare error 1102, "exceeded
         resource limits", after seven seconds and no useful message.

         32 leaves a margin under the lowest observed failure instead of
         sitting on the edge of it, because the failure mode is a timeout
         with an opaque code rather than a clean refusal. */
      const MAX = 32 * 1024 * 1024;
      if (!bytes) return json(400, { error: "no file" });
      if (bytes > MAX) {
        return json(413, { error: "that file is " + Math.round(bytes / 1048576) +
          " MB. The limit is 32 MB: the file has to be encoded on the way " +
          "through and the server runs out of memory above that. " +
          "Compress the clip rather than trimming it - review video at this size " +
          "is usually over-encoded, and 1080p at a sane bitrate is a few MB a minute." });
      }

      // Chunked, because String.fromCharCode over a whole 60 MB array
      // blows the argument limit long before it blows the memory.
      let bin = "";
      for (let i = 0; i < buf.length; i += 0x8000) {
        bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
      }
      const b64 = btoa(bin);

      const repo = ENV.PAGES_REPO || "RKTHEGOAT837/green-vision-releases";
      const stamped = Date.now().toString(36) + "-" + name;
      const apiUrl = "https://api.github.com/repos/" + repo +
                     "/contents/docs/reviews/media/" + encodeURIComponent(stamped);
      const r = await fetch(apiUrl, {
        method: "PUT",
        headers: {
          Authorization: "Bearer " + ENV.GITHUB_TOKEN,
          Accept: "application/vnd.github+json",
          "User-Agent": "green-vision-admin",
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ message: "Reviews: add " + stamped, content: b64 })
      });
      if (!r.ok) {
        const t = await r.text();
        return json(502, { error: "GitHub said " + r.status + ": " + t.slice(0, 200) });
      }
      return json(200, { ok: true, media: "reviews/media/" + stamped, bytes });
    }

    if (method === "POST" && path === "/admin/traffic-key") {
      const adm = await gate(bearer, "write", method, path);
      if (adm instanceof Response) return adm;
      const key = String(body.key || "").trim().slice(0, 200);
      await set("app:traffic_key", { key, by: adm.user, at: Date.now() });
      return json(200, { ok: true, set: !!key });
    }

    /* Whether one is set, and who set it. Never the key itself: an admin
       session is not a reason to put a live credential back on a wire. */
    if (method === "GET" && path === "/admin/traffic-key") {
      const adm = await gate(bearer, "read", method, path);
      if (adm instanceof Response) return adm;
      const rec = (await get("app:traffic_key")) || {};
      return json(200, { ok: true, set: !!(rec.key), by: rec.by || null,
                         at: rec.at || 0,
                         hint: rec.key ? String(rec.key).slice(0, 4) + "…" : "" });
    }

    /* What the app asks so it can decide what to offer.

       Signed in and a shared key is configured -> the app uses the proxy and
       stops asking for a personal key. Signed out, or no shared key -> it
       offers the personal one exactly as before. Anonymous callers are told
       nothing is available, which is also true for them. */
    /* Record a patch. Administrator only, and deliberately just a
       manifest: the Worker never holds the payload, because a megabyte of
       HTML per request out of a 100,000-request daily budget is a bill
       waiting to happen and GitHub Pages serves it for nothing. What is
       stored here is the URL, the hash the app must check it against, and
       the floor it is safe on. */
    if (path === "/admin/patch") {
      const adm = await gate(bearer, method === "GET" ? "read" : "write", method, path);
      if (adm instanceof Response) return adm;
      if (method === "GET") return json(200, { ok: true, patch: (await get("patch")) || {} });
      if (method !== "POST") return json(405, { error: "POST or GET" });
      if (body.clear) { await set("patch", {}); return json(200, { ok: true, cleared: true }); }
      const version = String(body.version || "").slice(0, 20);
      const purl = String(body.url || "").slice(0, 500);
      const sha = String(body.sha256 || "").toLowerCase().trim();
      if (!version) return json(400, { error: "version is required" });
      if (!/^https:\/\//.test(purl)) return json(400, { error: "url must be https" });
      if (!/^[0-9a-f]{64}$/.test(sha)) return json(400, { error: "sha256 must be 64 hex characters" });
      const rec = {
        version, url: purl, sha256: sha,
        bytes: Math.max(0, parseInt(body.bytes, 10) || 0),
        notes: String(body.notes || "").slice(0, 2000),
        min_app: String(body.min_app || "").slice(0, 20),
        updated: Date.now()
      };
      await set("patch", rec);
      return json(200, { ok: true, patch: rec });
    }

    if (method === "GET" && path === "/app/services") {
      const s = bearer ? await getFresh("sess:" + bearer) : null;
      if (!s) return json(200, { ok: true, signed_in: false, traffic: false });
      const a = await get("acct:" + s.email);
      if (a && a.revoked) return json(403, revokedBody(a));
      const rec = (await get("app:traffic_key")) || {};
      return json(200, { ok: true, signed_in: true, traffic: !!rec.key });
    }

    /* The proxy itself. One point per call, same shape TomTom returns, so
       the page's existing reader needs no new parsing. */
    if (method === "GET" && path === "/traffic/flow") {
      const s = bearer ? await getFresh("sess:" + bearer) : null;
      if (!s) return json(401, { error: "sign in to use the shared traffic key" });
      const a = await get("acct:" + s.email);
      if (a && a.revoked) return json(403, revokedBody(a));
      const rec = (await get("app:traffic_key")) || {};
      if (!rec.key) return json(503, { error: "no shared traffic key is configured" });

      const point = String(url.searchParams.get("point") || "").trim();
      /* Validated, not forwarded. This endpoint spends a credential, so what
         it is asked to spend it on has to be a coordinate and nothing else -
         an unchecked parameter on a proxy is an open relay for somebody
         else's requests. */
      if (!/^-?\d{1,3}(\.\d+)?,-?\d{1,3}(\.\d+)?$/.test(point)) {
        return json(400, { error: "point must be lat,lon" });
      }
      const tt = "https://api.tomtom.com/traffic/services/4/flowSegmentData/" +
                 "absolute/10/json?point=" + encodeURIComponent(point) +
                 "&key=" + encodeURIComponent(rec.key);
      try {
        const r = await fetch(tt, { cf: { cacheTtl: 120, cacheEverything: true } });
        if (!r.ok) return json(502, { error: "traffic service said " + r.status });
        const j = await r.json();
        const f = j && j.flowSegmentData;
        if (!f) return json(502, { error: "traffic service returned no flow" });
        // Only the four numbers the page uses. Passing the whole payload
        // through would also pass through whatever else it carries.
        return json(200, { ok: true, flowSegmentData: {
          currentSpeed: f.currentSpeed, freeFlowSpeed: f.freeFlowSpeed,
          currentTravelTime: f.currentTravelTime,
          freeFlowTravelTime: f.freeFlowTravelTime,
          confidence: f.confidence } });
      } catch (e) {
        return json(502, { error: "traffic service unreachable" });
      }
    }

    if (method === "POST" && path === "/admin/notice") {
      const adm = await gate(bearer, "write", method, path);
      if (adm instanceof Response) return adm;
      const rec = {
        killed: !!body.killed,
        title: String(body.title || "").slice(0, 120),
        message: String(body.message || "").slice(0, 2000),
        latest: String(body.latest || "").slice(0, 20),
        min: String(body.min || "").slice(0, 20),
        // The same floor, for the managed edition only.
        min_managed: String(body.min_managed || "").slice(0, 20),
        // macOS, on its own release cadence. Empty means never forced.
        min_mac: String(body.min_mac || "").slice(0, 20),
        latest_mac: String(body.latest_mac || "").slice(0, 20),
        /* A headline and a download that are not Windows-only. Shown to
           Macs, and to any copy old enough not to report its platform -
           which is every Mac still on 1.3.0, because `platform` only
           started being sent in 1.3.1. */
        title_other: String(body.title_other || "").slice(0, 200),
        file_mac: String(body.file_mac || "").slice(0, 500),
        // What the download page shows about the current build. Kept here
        // rather than hard-coded into the page so a new release is one form
        // on the admin screen, not an edit and a redeploy.
        file: String(body.file || "").slice(0, 400),
        sha256: String(body.sha256 || "").replace(/[^0-9a-fA-F]/g, "").slice(0, 64),
        size: String(body.size || "").slice(0, 20),
        only: String(body.only || "").trim().toLowerCase().slice(0, 200),
        updated: Date.now(),
        by: adm.user
      };
      await set("app:notice", rec);
      return json(200, { ok: true, notice: rec });
    }

    /* What Brevo actually said. A send can be accepted and still never
       arrive - an unverified sender is accepted with a 2xx and then dropped -
       so "the API returned ok" is not evidence of delivery. This asks Brevo
       directly and hands back its own words. */
    if (method === "GET" && path === "/admin/mailcheck") {
      const adm = await gate(bearer, "write", method, path);
      if (adm instanceof Response) return adm;
      if (!ENV.BREVO_KEY) return json(200, { ok: false, reason: "BREVO_KEY not set" });

      const acct = await fetch("https://api.brevo.com/v3/account",
        { headers: { "api-key": ENV.BREVO_KEY } });
      const acctBody = await acct.text();

      const send = await fetch("https://api.brevo.com/v3/smtp/email", {
        method: "POST",
        headers: { "api-key": ENV.BREVO_KEY, "content-type": "application/json" },
        body: JSON.stringify({
          sender: { email: SENDER, name: "Green Vision" },
          to: [{ email: String(url.searchParams.get("to") || SENDER) }],
          subject: "Green Vision delivery check",
          textContent: "If you are reading this, Brevo delivered it."
        })
      });
      const sendBody = await send.text();
      return json(200, {
        ok: true,
        sender_used: SENDER,
        account_status: acct.status,
        account: acctBody.slice(0, 300),
        send_status: send.status,
        send_response: sendBody.slice(0, 400)
      });
    }

    /* ---------- how much sending is left ----------

       Asks Brevo, and sends nothing. The only way to check this before was
       /admin/mailcheck, which spends a real message to prove mail works -
       fine once, wrong as a way to answer "how many do I have left".

       Brevo reports the plan's remaining credits; the free tier also has a
       rolling daily cap that the account endpoint does not expose, so that
       number is described rather than invented. */
    /* ---------- why is mail not arriving? ----------

       Sends NOTHING. Asks Brevo three questions whose answers, together,
       say which link of the chain is broken:

         sender      an unverified sender is refused at the API, so nothing
                     leaves at all;
         blocked     Brevo drops mail to an address it has blocked after a
                     hard bounce or a spam complaint, and reports success;
         events      what actually became of the recent messages.

       ?email=<address> narrows the last two to one person, which is the
       form the question is usually asked in ("MY link never came"). */
    if (method === "GET" && path === "/admin/maildiag") {
      const adm = await gate(bearer, "read", method, path);
      if (adm instanceof Response) return adm;
      if (!ENV.BREVO_KEY) return json(503, { error: "no BREVO_KEY configured" });

      const who = String(url.searchParams.get("email") || "").trim().toLowerCase();
      const H = { "api-key": ENV.BREVO_KEY, accept: "application/json" };
      const ask = async (u) => {
        try {
          const r = await fetch(u, { headers: H });
          const t = await r.text();
          let j = null; try { j = JSON.parse(t); } catch (e) {}
          return { status: r.status, body: j, raw: j ? null : t.slice(0, 200) };
        } catch (e) { return { status: 0, error: String(e.message || e).slice(0, 120) }; }
      };

      const senders = await ask("https://api.brevo.com/v3/senders");
      const senderRows = ((senders.body || {}).senders || []).map(x => ({
        email: x.email, active: x.active
      }));
      const mine = senderRows.find(x => (x.email || "").toLowerCase() === SENDER.toLowerCase());

      const blockedUrl = "https://api.brevo.com/v3/smtp/blockedContacts?limit=50" +
                         (who ? "&senders=" + encodeURIComponent(SENDER) : "");
      const blocked = await ask(blockedUrl);
      const blockedRows = ((blocked.body || {}).contacts || []).map(c => ({
        email: c.email, reason: (c.reason && (c.reason.code || c.reason.message)) || null,
        at: c.blockedAt || null
      }));

      /* Is the account itself allowed to send transactional mail?

         A free Brevo account placed under review keeps ACCEPTING API calls
         and quietly stops delivering: the message shows in their dashboard,
         the recipient never gets it, and no bounce is recorded. Nothing in
         the send path can detect that, so it has to be read from the
         account. `relay` is the transactional SMTP state. */
      const acct = await ask("https://api.brevo.com/v3/account");
      const ab = acct.body || {};
      const relay = ab.relay || {};

      /* A wider window, because the question "when did delivery stop?"
         cannot be answered from the last 25 events once a few retries have
         pushed the successful ones off the end. */
      const lim = Math.min(500, Math.max(25, +(url.searchParams.get("limit") || 25)));
      const evUrl = "https://api.brevo.com/v3/smtp/statistics/events?limit=" + lim + "&sort=desc" +
                    (who ? "&email=" + encodeURIComponent(who) : "");
      const events = await ask(evUrl);
      const evRows = ((events.body || {}).events || []).map(e => ({
        at: e.date, event: e.event, to: e.email, reason: e.reason || null
      }));

      /* The one-line answer, so the reader does not have to interpret three
         API payloads to find out whether to look in their spam folder. */
      let verdict;
      if (relay && relay.enabled === false)
        verdict = "Brevo's transactional relay is DISABLED on this account — it accepts messages and does not deliver them. Activate/verify the account in Brevo.";
      else if (!mine) verdict = "The sending address " + SENDER + " is not in this Brevo account's sender list — nothing can be sent.";
      else if (mine.active === false) verdict = "The sending address " + SENDER + " is NOT VERIFIED in Brevo — every send is refused.";
      else if (who && blockedRows.some(b => (b.email || "").toLowerCase() === who))
        verdict = who + " is on Brevo's blocked list, so mail to it is dropped and reported as sent.";
      else if (evRows.length && evRows.every(e => /bounce|blocked|spam|error|invalid/i.test(e.event)))
        verdict = "Recent messages all failed at the recipient's mail server — see events.";
      else if (evRows.some(e => /delivered/i.test(e.event)))
        verdict = "Brevo delivered recent messages. If they are not in the inbox, check Spam/Promotions.";
      else if (!evRows.length)
        verdict = who ? "Brevo has no recent events for that address — the app may not be reaching the Worker at all."
                      : "Brevo has no recent events at all.";
      else verdict = "See events.";

      return json(200, {
        ok: true,
        sender: SENDER,
        sender_verified: mine ? mine.active !== false : false,
        senders_configured: senderRows,
        asked_about: who || null,
        account_email: ab.email || null,
        account_company: ab.companyName || null,
        relay_enabled: relay.enabled === undefined ? null : relay.enabled,
        plan: (ab.plan || []).map(p => ({ type: p.type, credits: p.credits, creditsType: p.creditsType })),
        blocked_count: blockedRows.length,
        blocked: blockedRows.slice(0, 15),
        recent_events: evRows,
        verdict
      });
    }

    if (method === "GET" && path === "/admin/mailquota") {
      const adm = await gate(bearer, "read", method, path);
      if (adm instanceof Response) return adm;
      if (!ENV.BREVO_KEY) return json(503, { error: "no BREVO_KEY configured" });
      const r = await fetch("https://api.brevo.com/v3/account", {
        headers: { "api-key": ENV.BREVO_KEY, accept: "application/json" }
      });
      const body = await r.text();
      if (!r.ok) return json(502, { error: "Brevo " + r.status, detail: body.slice(0, 300) });
      let a = {};
      try { a = JSON.parse(body); } catch (e) {}
      const plans = (a.plan || []).map(p => ({
        type: p.type, credits: p.credits, creditsType: p.creditsType
      }));
      /* How many of today's 300 are gone.
         The account endpoint reports the plan's limit but not the usage
         against it, so "how many are left" cannot be answered from it -
         which is the only question anyone actually asks. The aggregated
         report gives today's sends, and the subtraction is done here rather
         than left to the reader. */
      const today = new Date().toISOString().slice(0, 10);
      let sentToday = null, totalSent = null;
      try {
        const u = "https://api.brevo.com/v3/smtp/statistics/aggregatedReport";
        const rt = await fetch(u + "?startDate=" + today + "&endDate=" + today,
          { headers: { "api-key": ENV.BREVO_KEY, accept: "application/json" } });
        if (rt.ok) { const j = await rt.json(); sentToday = j.requests ?? null; }
        // Everything since the account was opened, for context.
        const ra = await fetch(u + "?startDate=2026-09-01&endDate=" + today,
          { headers: { "api-key": ENV.BREVO_KEY, accept: "application/json" } });
        if (ra.ok) { const j = await ra.json(); totalSent = j.requests ?? null; }
      } catch (e) { /* the plan figures above still stand */ }

      const dailyCap = 300;
      return json(200, {
        ok: true,
        email: a.email || null,
        company: (a.companyName || null),
        plan: plans,
        sent_today: sentToday,
        left_today: sentToday == null ? null : Math.max(0, dailyCap - sentToday),
        sent_since_sept: totalSent,
        daily_cap: dailyCap,
        note: "The free plan is a DAILY cap of 300 that resets every day - not " +
              "a finite pool that runs out. There is no expiry to count down to."
      });
    }

    if (method === "GET" && path === "/admin/users") {
      const adm = await gate(bearer, "read", method, path);
      if (adm instanceof Response) return adm;
      const idx = (await get("idx:accounts")) || [];
      const rows = [];
      for (const email of idx) {
        const a = await get("acct:" + email);
        if (!a) continue;
        const [proj, chats, hist] = await Promise.all([
          get("u:" + email + ":projects"), get("u:" + email + ":chats"),
          get("u:" + email + ":history")
        ]);
        rows.push({
          email, profile: a.profile || {}, created: a.created,
          updated: a.updated, last_seen: a.last_seen, sign_ins: a.sign_ins || 0,
          revoked: !!a.revoked, revoked_at: a.revoked_at || null,
          revoked_reason: a.revoked_reason || null,
          counts: { projects: (proj || []).length, chats: (chats || []).length,
                    history: (hist || []).length }
        });
      }
      rows.sort((x, y) => (y.last_seen || y.created || 0) - (x.last_seen || x.created || 0));
      return json(200, { ok: true, users: rows, total: rows.length });
    }

    /* ---------- admin: turn one person's access off, or back on ----------

       Access, not data. Revoking sets a flag and touches nothing the person
       has made: their projects, chats and history are all still there and
       come back intact when it is lifted. Deleting an account is a different
       operation with a different blast radius, and conflating the two would
       mean every accidental revocation destroyed somebody's work.

       Reversible on purpose. The likeliest use of this route is a mistake -
       the wrong row clicked in a list of similar addresses - and the fix has
       to be one click, not a support conversation. */
    /* ---------- admin: tell everyone something ----------

       One email, to every account on file. The in-app notice reaches people
       who OPEN the app; this reaches the ones who have not, which for an
       update they need to install is precisely the audience that matters.

       Revoked accounts are skipped. `dry_run` renders the message and
       returns the recipient list without sending, so the wording can be
       checked against the real list before anything leaves - a bulk send is
       the one mistake that cannot be withdrawn. */
    if (method === "POST" && path === "/admin/broadcast") {
      const adm = await gate(bearer, "write", method, path);
      if (adm instanceof Response) return adm;

      const subject = String(body.subject || "").trim().slice(0, 200);
      const intro = String(body.intro || "").trim().slice(0, 2000);
      const steps = Array.isArray(body.steps) ? body.steps.slice(0, 12) : [];
      const changes = Array.isArray(body.changes) ? body.changes.slice(0, 40) : [];
      const dry = body.dry_run === true;
      if (!subject) return json(400, { error: "no subject" });
      if (!intro) return json(400, { error: "no intro" });

      /* `only`: send to these accounts and nobody else. An announcement for a
         few people used to be impossible here - the one button mailed every
         account. Only addresses that ARE accounts can be named, so this can
         never be turned into a way to mail strangers from our sender. */
      const only = Array.isArray(body.only)
        ? new Set(body.only.map(e => String(e || "").trim().toLowerCase()).filter(Boolean).slice(0, 200))
        : null;
      if (only && !only.size) return json(400, { error: "only is empty" });

      const idx = (await get("idx:accounts")) || [];
      const targets = [];
      for (const email of idx) {
        if (only && !only.has(String(email).toLowerCase())) continue;
        const a = await get("acct:" + email);
        if (!a) continue;
        if (a.revoked) continue;                 // never chase a revoked account
        targets.push({ email, name: (a.profile || {}).name || null });
      }
      const notAccounts = only
        ? [...only].filter(e => !idx.some(x => String(x).toLowerCase() === e)) : [];
      if (!targets.length) return json(200, { ok: true, sent: 0, note: "no accounts" });

      const results = [];
      for (const t of targets) {
        const m = mailFor("broadcast", {
          name: t.name ? String(t.name).split(" ")[0] : null,
          subject, intro, steps, changes
        });
        if (dry) { results.push({ email: t.email, status: "dry-run" }); continue; }
        try {
          await sendMail({ to: t.email, subject: m.subject, html: m.html, text: m.text });
          results.push({ email: t.email, status: "sent" });
        } catch (e) {
          /* Recorded, not thrown. One bad address must not stop the rest,
             and a caller that gets a 502 cannot tell who did receive it. */
          results.push({ email: t.email, status: "failed", error: String(e.message || e).slice(0, 160) });
        }
      }
      return json(200, {
        ok: true,
        dry_run: dry,
        accounts: idx.length,
        skipped_revoked: only ? undefined : idx.length - targets.length,
        only: only ? only.size : undefined,
        not_accounts: only ? notAccounts : undefined,
        sent: results.filter(r => r.status === "sent").length,
        failed: results.filter(r => r.status === "failed").length,
        results
      });
    }

    if (method === "POST" && path === "/admin/revoke") {
      const adm = await gate(bearer, "write", method, path);
      if (adm instanceof Response) return adm;
      const who = String(body.email || "").trim().toLowerCase();
      if (!isEmail(who)) return json(400, { error: "invalid email" });
      const a = await get("acct:" + who);
      if (!a) return json(404, { error: "no such account" });

      const off = body.revoked !== false;         // default is to revoke
      const now = Date.now();
      const next = { ...a };
      if (off) {
        next.revoked = true;
        next.revoked_at = now;
        const why = String(body.reason || "").trim().slice(0, 400);
        if (why) next.revoked_reason = why; else delete next.revoked_reason;
      } else {
        delete next.revoked;
        delete next.revoked_at;
        delete next.revoked_reason;
        next.restored_at = now;
      }
      await set("acct:" + who, next);
      return json(200, { ok: true, email: who, revoked: !!next.revoked,
                         reason: next.revoked_reason || null });
    }

    /* ---------- "I think this is a mistake" ----------

       Reachable only with the session token of an account that is actually
       revoked, which is the whole access-control story: it is not an open
       form, so it cannot be used to send mail to the support address from
       outside, and there is nothing to guess because the token was already
       issued to this person before the revocation.

       401 is deliberately possible here. Somebody revoked long enough ago
       that their 15-day session has lapsed cannot appeal through the app -
       they have the address in front of them on the same screen and can
       write to it directly, which is the fallback the button's own subtitle
       points at. */
    if (method === "POST" && path === "/appeal") {
      const s = bearer ? await getFresh("sess:" + bearer) : null;
      if (!s) return json(401, { error: "sign in first" });
      const a = await get("acct:" + s.email);
      if (!a || !a.revoked) return json(400, { error: "access is not revoked" });

      // One an hour. An appeal is a considered act; a button that mails on
      // every press is a way to flood the inbox that has to read them.
      const seen = await get("appeal:" + s.email);
      if (seen && Date.now() - seen < 3600000) {
        return json(429, { error: "already sent",
          message: "Your message has been sent. Please wait for a reply." });
      }
      await set("appeal:" + s.email, Date.now());

      const note = String(body.note || "").trim().slice(0, 1500);
      const p = a.profile || {};
      const who = [p.name, p.org, p.role, p.city].filter(Boolean).join(" · ");
      try {
        await sendMail({
          to: replyTo(),
          subject: "Access appeal — " + s.email,
          text: [
            s.email + " says their access was removed by mistake.", "",
            who ? "Profile: " + who : "Profile: (none on file)",
            "Revoked: " + (a.revoked_at ? new Date(a.revoked_at).toUTCString() : "unknown"),
            "Reason given: " + (a.revoked_reason || "(none)"), "",
            "Their message:", note || "(they did not add one)", "",
            "Reply to this email to answer them, or restore access on the admin page."
          ].join("\n"),
          html: SHELL(
            `<tr><td style="padding:0 28px 18px;">
              <p style="margin:0 0 12px;font-size:15px;color:#0f2a22;">
                <b>${esc(s.email)}</b> says their access was removed by mistake.</p>
              <p style="margin:0 0 6px;font-size:13px;color:#5c7168;">
                ${esc(who || "No profile on file")}</p>
              <p style="margin:0 0 14px;font-size:13px;color:#5c7168;">
                Revoked ${esc(a.revoked_at ? new Date(a.revoked_at).toUTCString() : "at an unknown time")} ·
                reason: ${esc(a.revoked_reason || "none given")}</p>
              <p style="margin:0 0 6px;font-size:12px;font-weight:700;color:#0f2a22;">Their message</p>
              <p style="margin:0;font-size:14px;line-height:1.65;color:#33473f;white-space:pre-wrap;">${
                esc(note || "(they did not add one)")}</p></td></tr>`,
            "An access appeal from " + s.email)
        });
      } catch (e) {
        return json(502, { error: "Could not send: " + e.message });
      }
      return json(200, { ok: true, sent_to: replyTo() });
    }

    /* ---------- field-kit shop order (public, no payment) ---------- */
    if (method === "POST" && path === "/shop/order") return shopOrder(req, body);

    /* ---------- the old invite route: retired ----------
       Invitations are sent from the admin page now (POST /admin/invite).
       This answers every caller, key or no key, with where to go. */
    if (method === "POST" && path === "/invite") {
      return json(410, { error: "Invitations have moved to the admin page: " + (ENV.ADMIN_PAGE || ADMIN_PAGE_DEFAULT) + "#invite" });
    }
    if (method === "POST" && path === "/admin/invite") {
      const who = await gate(bearer, "write", method, path);
      if (who instanceof Response) return who;
      if (who.via !== "email") return json(403, { error: "invitations need an administrator signed in by email, not an API key" });
      return await inviteColleague(body, who);
    }

    /* ---------- team feed: live context between teammates' Claude sessions ----------

       Each teammate runs Claude Code on their own account. Their hooks
       (scripts/team/gv-team.js) post a one-line event here whenever Claude
       edits a file or finishes a task, and read everyone else's events
       before every prompt, so each Claude knows what the others are doing
       within a second or two.

       It is NOT the account system: one shared TEAM_KEY (a wrangler secret)
       gates it, sent as X-Team-Key. Without the secret configured the
       routes answer 503 rather than running open. Events live in their own
       table so nothing here can touch kv, and anything older than 14 days
       is pruned on write. The repo is public; this feed is the private
       half, which is why session notes go here and not into git. */
    if (path === "/team/live" && method === "GET") {
      return html(200, TEAM_LIVE_PAGE);
    }
    if (path === "/team/events") {
      const want = ENV.TEAM_KEY || "";
      if (!want) return json(503, { error: "team feed not configured" });
      const got = req.headers.get("x-team-key") || "";
      let d = got.length ^ want.length;
      for (let i = 0; i < Math.min(got.length, want.length); i++) d |= got.charCodeAt(i) ^ want.charCodeAt(i);
      if (d !== 0) { await new Promise(r => setTimeout(r, 300)); return json(401, { error: "wrong team key" }); }
      await DB.prepare("CREATE TABLE IF NOT EXISTS team_events (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, who TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, files TEXT NOT NULL DEFAULT '[]')").run();

      if (method === "POST") {
        const clip = (s, n) => String(s == null ? "" : s).replace(/[\u0000-\u001f]+/g, " ").trim().slice(0, n);
        const who = clip(body.who, 40), kind = clip(body.kind, 20) || "note", text = clip(body.text, 600);
        const files = Array.isArray(body.files) ? body.files.slice(0, 20).map(f => clip(f, 200)).filter(Boolean) : [];
        if (!who || !text) return json(400, { error: "who and text are required" });
        const ts = Date.now();
        const r = await DB.prepare("INSERT INTO team_events (ts, who, kind, text, files) VALUES (?, ?, ?, ?, ?)")
          .bind(ts, who, kind, text, JSON.stringify(files)).run();
        if (Math.random() < 0.05)
          await DB.prepare("DELETE FROM team_events WHERE ts < ?").bind(ts - 14 * 864e5).run();
        return json(200, { ok: true, id: r.meta && r.meta.last_row_id, ts });
      }
      if (method === "GET") {
        const since = Math.max(0, parseInt(url.searchParams.get("since") || "0", 10) || 0);
        const limit = Math.min(200, Math.max(1, parseInt(url.searchParams.get("limit") || "50", 10) || 50));
        // since=0 means "the latest N", newest last; otherwise everything after that id.
        const rows = since
          ? (await DB.prepare("SELECT * FROM team_events WHERE id > ? ORDER BY id ASC LIMIT ?").bind(since, limit).all()).results
          : (await DB.prepare("SELECT * FROM team_events ORDER BY id DESC LIMIT ?").bind(limit).all()).results.reverse();
        return json(200, { events: (rows || []).map(e => ({ ...e, files: JSON.parse(e.files || "[]") })) });
      }
      return json(405, { error: "GET or POST" });
    }

    /* ---------- field kit: a Hub uploading, and a sapling's public page ----------
       Signed by the device, not by a person, so above the session gate.
       See field-kit/README.md and fieldEnsure() for the tables. */
    if (method === "POST" && path === "/field/readings") {
      return await fieldUpload(req, body, rawText);
    }
    if (method === "GET" && /^\/field\/sapling\/[0-9a-f]{12}$/.test(path)) {
      // Kit data is for signed-in accounts only, this view included.
      const s0 = bearer ? await getFresh("sess:" + bearer) : null;
      if (!s0) return json(401, { error: "sign in first" });
      return await fieldSapling(path.slice("/field/sapling/".length));
    }

    /* ---------- everything below needs a user session ----------

       But an unknown path is not an authentication problem, and saying
       "sign in first" to a typo sends whoever is debugging it looking for
       a credential fault that does not exist. Routes are named here so a
       path nobody serves gets the 404 it deserves, signed in or not. */
    const AUTHED = new Set(["/me", "/projects", "/projects/delete", "/library",
      "/library/delete", "/chats", "/chats/clear", "/history",
      "/field/devices", "/field/latest", "/field/activate", "/field/status", "/field/relay", "/field/state",
      "/field/push", "/field/push/remove", "/field/push/test", "/field/alerts", "/assistant/ask"]);
    if (!AUTHED.has(path)) return json(404, { error: "not found", path });

    const sess = bearer ? await getFresh("sess:" + bearer) : null;
    if (!sess) return json(401, { error: "sign in first" });
    const email = sess.email;
    const key = suffix => "u:" + email + ":" + suffix;
    const acct = (await get("acct:" + email)) || { email, profile: {} };

    /* Access revoked.
       Checked here rather than by deleting sessions, because a session is
       keyed by its own random token: revoking would mean scanning every row
       to find the ones belonging to this address, and any session issued in
       the seconds after that scan would survive it. Reading the account on
       the way past is O(1), already happening, and cannot be raced.

       403 and not 401. They are two different facts and the app must not
       confuse them: 401 means "your session ended, sign in again", and the
       app responds by signing out and offering the sign-in screen - which,
       for a revoked account, would send them round a loop that quietly fails
       at the mail step and never explains why. 403 means "we know who you
       are and the answer is no". */
    if (acct.revoked) return json(403, revokedBody(acct));

    /* When this account last used the app, for "active users" on the admin
       status page. Written at most once an hour per account, and onto the
       same object the routes below save, so they cannot undo it. */
    if (acct.created && (!acct.active_at || Date.now() - acct.active_at > 3600e3)) {
      acct.active_at = Date.now();
      await set("acct:" + email, acct);
    }

    /* ---------- profile ---------- */
    if (path === "/me") {
      if (method === "GET") {
        const [projects, chats, history] = await Promise.all([
          get(key("projects")), get(key("chats")), get(key("history"))
        ]);
        return json(200, { ok: true, email, profile: acct.profile || {},
          created: acct.created, sign_ins: acct.sign_ins || 0,
          counts: { projects: (projects || []).length, chats: (chats || []).length,
                    history: (history || []).length } });
      }
      if (method === "PUT") {
        const p = { ...(acct.profile || {}) };
        /* 2,000 characters is right for a name, an organisation, a line about
           your work - and far too short for `photo`, which is a data: URI.
           Truncating one does not shorten a picture, it produces a JPEG that
           ends mid-scan and will not decode, so the studio kept photos local
           rather than store something broken here. The picture gets its own
           ceiling: 192x192 JPEG is ~10 KB, 300 KB leaves generous headroom
           and still sits far under the 900 KB body cap. */
        const LIMIT = k => (k === "photo" ? 300000 : 2000);
        for (const [k, v] of Object.entries(body.profile || {})) {
          if (v === null) delete p[k];
          else if (v !== "") p[k] = typeof v === "string" ? v.slice(0, LIMIT(k)) : v;
        }
        await set("acct:" + email, { ...acct, profile: p, updated: Date.now() });
        return json(200, { ok: true, profile: p });
      }
    }

    /* ---------- field kit: register a Hub, read its readings ---------- */
    if (method === "POST" && path === "/field/activate") {
      return await fieldActivate(email, body);
    }
    if (method === "GET" && path === "/field/status") {
      const k = await fieldKitOf(email);
      return json(200, { ok: true, activated: !!k, kit: k ? k.kit : null, since: k ? k.redeemed_at : null });
    }
    // The kit's own routes need an activated account, here and not only in
    // the app: the app's lock is a convenience, this is the control.
    if (method === "POST" && path === "/field/devices") {
      if (!(await fieldKitOf(email))) return NEEDS_ACTIVATION();
      return await fieldRegister(email, body);
    }
    if (method === "GET" && path === "/field/latest") {
      if (!(await fieldKitOf(email))) return NEEDS_ACTIVATION();
      return await fieldLatest(email, url);
    }
    if (method === "POST" && path === "/field/relay") {
      if (!(await fieldKitOf(email))) return NEEDS_ACTIVATION();
      if (await hitLimit("relay:" + email, 60e3, 60)) return json(429, { error: "too many relays; try again in a minute" });
      return await fieldRelay(email, body);
    }
    if (path === "/field/state") {
      if (!(await fieldKitOf(email))) return NEEDS_ACTIVATION();
      if (method === "GET") return json(200, { ok: true, state: await fieldStateGet(email) });
      if (method === "PUT") {
        if (await hitLimit("state:" + email, 60e3, 30)) return json(429, { error: "too many changes; try again in a minute" });
        return await fieldStatePut(email, body);
      }
      return json(405, { error: "GET or PUT" });
    }
    // The phone app's planning assistant (worker/src/assistant.js): kit owners only.
    if (path === "/assistant/ask") {
      return await assistantRoute({ DB, AI: ENV.AI, method, body, email, kitOk: !!(await fieldKitOf(email)), json, hitLimit });
    }
    // The phone app's push alerts (worker/src/push.js).
    if (path === "/field/push" || path.startsWith("/field/push/") || path === "/field/alerts") {
      return await pushRoute({ DB, method, path, body, email, kitOk: !!(await fieldKitOf(email)), json, hitLimit,
                               accessToken: ENV.EXPO_ACCESS_TOKEN });
    }

    /* ---------- projects ---------- */
    if (path === "/projects") {
      const list = (await get(key("projects"))) || [];
      if (method === "GET") return json(200, { ok: true, projects: list });
      if (method === "PUT") {
        const d = body.design;
        if (!d || !d.id) return json(400, { error: "no design" });
        const row = { id: d.id, name: d.name || "Untitled", place: d.place || "",
                      city: d.city || "", goal: d.goal || "park",
                      n_items: (d.items || []).length,
                      n_trees: (d.items || []).filter(i => i.k === "tree").length,
                      area_m2: d.plot ? Math.round(d.plot.area_m2 || 0) : 0,
                      description: String(d.description || "").slice(0, 600),
                      updated: Date.now(), design: d };
        const next = [row, ...list.filter(x => x.id !== d.id)].slice(0, LIMITS.projects);
        await set(key("projects"), next);
        return json(200, { ok: true, saved: row.id, count: next.length });
      }
    }
    if (method === "POST" && path === "/projects/delete") {
      const list = (await get(key("projects"))) || [];
      const next = list.filter(x => x.id !== body.id);
      await set(key("projects"), next);
      return json(200, { ok: true, count: next.length });
    }

    /* ---------- publishing to the shared Library ---------- */
    if (method === "POST" && path === "/library") {
      const d = body.design;
      if (!d || !d.id) return json(400, { error: "no design" });
      const p = acct.profile || {};
      const entry = { id: d.id, name: d.name || "Untitled",
        // The author's own line about the design, kept on the row so the
        // Library can show it without unpacking the whole design.
        description: String(d.description || "").slice(0, 600),
        by: p.name || email.split("@")[0], org: p.org || "", role: p.role || "",
        city: d.city || p.city || "", place: d.place || "", goal: d.goal || "park",
        n_trees: (d.items || []).filter(i => i.k === "tree").length,
        area_m2: d.plot ? Math.round(d.plot.area_m2 || 0) : 0,
        published: Date.now(), design: d };
      const index = (await get("lib:index")) || [];
      const next = [entry, ...index.filter(x => x.id !== d.id)].slice(0, LIMITS.library);
      await set("lib:index", next);
      return json(200, { ok: true, published: entry.id, count: next.length });
    }
    if (method === "POST" && path === "/library/delete") {
      const index = (await get("lib:index")) || [];
      const mine = index.find(x => x.id === body.id);
      // Only the person who published it, or an admin, may withdraw it.
      const admin = bearer && bearer.startsWith(KEY_PREFIX) ? null : await gate(bearer, "write", method, path).then(g => g instanceof Response ? null : g);
      if (mine && !admin && mine.by !== ((acct.profile || {}).name || email.split("@")[0])) {
        return json(403, { error: "not yours to remove" });
      }
      await set("lib:index", index.filter(x => x.id !== body.id));
      return json(200, { ok: true });
    }

    /* ---------- the assistant's memory ---------- */
    if (path === "/chats") {
      const log = (await get(key("chats"))) || [];
      if (method === "GET") return json(200, { ok: true, chats: log });
      if (method === "POST") {
        const turn = { role: body.role === "bot" ? "bot" : "me",
                       text: String(body.text || "").slice(0, 4000),
                       place: body.place || "", intent: body.intent || "",
                       at: Date.now() };
        const next = [...log, turn].slice(-LIMITS.chats);
        await set(key("chats"), next);
        return json(200, { ok: true, count: next.length });
      }
    }
    if (method === "POST" && path === "/chats/clear") {
      await set(key("chats"), []);
      return json(200, { ok: true, count: 0 });
    }

    /* ---------- search history ---------- */
    if (path === "/history") {
      const list = (await get(key("history"))) || [];
      if (method === "GET") return json(200, { ok: true, history: list });
      if (method === "POST") {
        /* Two kinds of row share this list, and only one of them used to
           survive.

           A SEARCH is a place someone looked at; repeats are noise, so the
           newest wins and the older duplicate is dropped by place name.

           A DESIGN - saved or published - carries `kind` and `design_id`,
           and every field except `place` was being discarded here, because
           the row was rebuilt from three named properties. Worse, the
           de-duplication was by place, so saving two designs in the same
           city silently deleted the first. Design rows now de-duplicate by
           their design id, which is what identifies them. */
        const isDesign = !!body.kind && !!body.design_id;
        const row = isDesign
          ? { kind: String(body.kind).slice(0, 20),
              design_id: String(body.design_id).slice(0, 80),
              place: String(body.place || "Untitled design").slice(0, 200),
              trees: Number(body.trees) || 0,
              area_m2: Number(body.area_m2) || 0,
              cost: body.cost == null ? null : Number(body.cost),
              at: Date.now() }
          : { place: String(body.place || "").slice(0, 200),
              lat: body.lat, lon: body.lon, at: Date.now() };
        if (!row.place) return json(400, { error: "no place" });
        const dropped = isDesign
          ? list.filter(x => x.design_id !== row.design_id)
          : list.filter(x => x.kind || x.place !== row.place);
        const next = [row, ...dropped].slice(0, LIMITS.history);
        await set(key("history"), next);
        return json(200, { ok: true, count: next.length });
      }
    }

    return json(404, { error: "not found", path });
  } catch (e) {
    // Never return Netlify's own error page: the client reads JSON, and an
    // HTML body at any status is the failure mode that made Pipedream's
    // outage invisible.
    return json(500, { error: String((e && e.message) || e) });
  }
}

export default {
  /* Every 5 minutes (wrangler.toml [triggers]): push alerts to the phone app. */
  async scheduled(event, env, ctx) {
    readEnv(env);
    ctx.waitUntil(alertsTick(DB, { accessToken: ENV.EXPO_ACCESS_TOKEN }).catch(() => {}));
  },
  async fetch(req, env) {
    readEnv(env);
    try {
      const res = await handle(req);
      if (res.status >= 500) {
        let msg = "";
        try { msg = (await res.clone().json()).error || ""; } catch {}
        await logError(req.method, new URL(req.url).pathname, res.status, msg);
      }
      return res;
    } catch (e) {
      await logError(req.method, new URL(req.url).pathname, 500, (e && e.message) || e);
      /* Never return Cloudflare's own error page. The client reads JSON, and
         an HTML body at any status is the failure mode that made Pipedream's
         outage invisible - a 200 with a page of markup that nothing parsed. */
      return new Response(JSON.stringify({ error: String((e && e.message) || e) }),
        { status: 500, headers: { ...CORS, "content-type": "application/json" } });
    }
  }
};
