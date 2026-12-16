/* Field kit test: the studio's Field kit tab and the desktop's serial grant.
 *
 *     npx electron fieldtest.js            (tests ../index.html, the source)
 *     npx electron fieldtest.js --built    (tests ../dist_app/index.html)
 *
 * No hardware and no internet needed. Two small local servers stand in for
 * the Green Vision API (/field/status, /field/activate, /field/latest) and
 * for a Hub on the same Wi-Fi (/api/readings with its LAN token). It feeds
 * the Hub's own JSON lines to GV.field.ingestLine (the exact path a USB
 * line takes), and checks:
 *   - signed out, and signed in without activation, every kit feature is
 *     locked: the tab shows sign-in / the code form, readings are refused,
 *     nothing reaches reports, the engine, the map or the flash page;
 *   - activation from the tab: a wrong code is refused with a reason, the
 *     right one unlocks;
 *   - Web Serial is granted to the studio page;
 *   - device cards, badges, map markers, value layers with a legend, the
 *     Area panel block, the compaction cost line;
 *   - "Measured on site" in a point report, with SIMULATED kept labelled
 *     and kept OUT of the assistant's facts and the engine's `measured`;
 *   - readings over Wi-Fi from the Hub, and from the account;
 *   - the Flash firmware page lists all six firmware options, checks every file's
 *     SHA-256, loads esptool, and asks for a board (none attached here);
 *   - another account on the same computer sees none of it.
 * Uses an in-memory session, so it leaves nothing in the real app's storage.
 * A screenshot goes to functest-shots/fieldkit.png. Exits non-zero on failure.
 */
"use strict";
const { app, BrowserWindow, ipcMain } = require("electron");
const path = require("path");
const fs = require("fs");

/* Run with its output piped (`| tail`, a timeout, a session that stopped
   reading) and the pipe can close mid-run. Electron then reports the EPIPE
   from console.log as an uncaught exception in a modal box on the desktop,
   which reads like the app itself crashed. A closed pipe only means nobody
   is reading any more: ignore it. */
for (const s of [process.stdout, process.stderr]) {
  s.on("error", e => { if (!e || e.code !== "EPIPE") throw e; });
}
const os = require("os");
const http = require("http");
const { allowFieldKitSerial, registerFirmwareIpc } = require("./fieldkit");

const BUILT = process.argv.includes("--built");
const ROOT = path.join(__dirname, "..");
const PAGE = path.join(ROOT, BUILT ? "dist_app" : "", "index.html");
const SHOTS = path.join(__dirname, "functest-shots");
const results = [];
const check = (name, ok, note) => {
  results.push({ name, ok: !!ok });
  console.log((ok ? "  ok  " : "  XX  ") + name + (note == null ? "" : "   [" + note + "]"));
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

const CODE = "ABCD2345EFGH6789", LAN_TOKEN = "0123456789abcdef0123456789abcdef";
const P = [23.0300, 72.5800];

/* The API, as far as the kit uses it. */
const api = { activated: false, oldServer: false };
function cors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-GV-Token");
  res.setHeader("Access-Control-Allow-Private-Network", "true");
}
const sendJ = (res, code, o) => { cors(res); res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)); };
const apiServer = http.createServer((req, res) => {
  if (req.method === "OPTIONS") { cors(res); res.writeHead(204); return res.end(); }
  let body = "";
  req.on("data", c => (body += c));
  req.on("end", () => {
    const u = new URL(req.url, "http://x"), who = req.headers.authorization || "";
    if (!/^Bearer tok-/.test(who)) return sendJ(res, 401, { error: "sign in first" });
    const mine = who === "Bearer tok-a";
    if (u.pathname === "/field/status") return sendJ(res, 200, { ok: true, activated: mine && api.activated, kit: mine && api.activated ? "kit-007" : null, since: Date.now() });
    if (api.oldServer && u.pathname.startsWith("/field/")) return sendJ(res, 404, { error: "not found", path: u.pathname });
    if (u.pathname === "/field/activate" && req.method === "POST") {
      const c = String((JSON.parse(body || "{}").code) || "");
      if (c !== CODE) return sendJ(res, 404, { error: "that code is not valid" });
      if (!mine) return sendJ(res, 409, { error: "that code is already used by another account" });
      api.activated = true;
      return sendJ(res, 200, { ok: true, activated: true, kit: "kit-007" });
    }
    if (u.pathname === "/field/latest") {
      if (!(mine && api.activated)) return sendJ(res, 403, { error: "activate first", needs_activation: true });
      return sendJ(res, 200, { ok: true,
        hubs: [{ id: "gvk-1", hub: "hub-a1b2c3", fw: "1.1.0", lan_ip: "192.168.1.42", lan_token: LAN_TOKEN },
               ...(api.far ? [{ id: "gvk-2", hub: "hub-d4e5f6", fw: "1.2.3", last_seen: Date.now() - 60000 }] : [])],   // far away: only through the account
        readings: [...(api.far ? [{ device: "gvk-2", dev: "dd00000000d1", kind: "node", seq: 9, ts: Date.now() - 120000, ts_src: "hub",
                     lat: P[0] + 0.02, lon: P[1], cal: false, vbat_mv: 3700, v: { t_air_c: 31 } }] : []),
                   { device: "gvk-1", dev: "cc00000000c1", kind: "tag", seq: 3, ts: Date.now() - 300000, ts_src: "hub",
                     lat: P[0] + 0.001, lon: P[1], cal: true, vbat_mv: 3800, v: { soil_pct: [30, 31, 33], soil_raw: [0, 0, 0], has_t: false } }] });
    }
    sendJ(res, 404, { error: "not found" });
  });
});

/* A Hub on the same Wi-Fi. */
const hubServer = http.createServer((req, res) => {
  cors(res);
  if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }
  const u = new URL(req.url, "http://x");
  if (u.pathname !== "/api/readings" && u.pathname !== "/api/devices") { res.writeHead(404); return res.end("{}"); }
  if (req.headers["x-gv-token"] !== LAN_TOKEN) { res.writeHead(401, { "Content-Type": "application/json" }); return res.end('{"error":"token"}'); }
  if (u.pathname === "/api/devices") {   // Hub firmware 1.2.2: the Hub and its modules
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ hub: "hub-a1b2c3", fw: "1.2.2", ip: "127.0.0.1", rssi: -58, up_s: 5000, key: false, queued: 0, time: true, max_dev: 48, devices: 4,
      list: [{ dev: "a0b1c2d3e4f5", kind: "tag", age_s: 120, vbat_mv: 3920, pending: false },
             { dev: "a0b1c2d3e4f6", kind: "node", age_s: 60, vbat_mv: 0, pending: false },
             { dev: "a0b1c2d3e4f9", kind: "pen", age_s: 60, vbat_mv: 0, pending: false },
             { dev: "a0b1c2d3e4fa", kind: "node", age_s: 4000, vbat_mv: 3300, pending: false }] }));
  }
  const since = +u.searchParams.get("since") || 0;
  const all = [{ id: 1, r: { t: "reading", hub: "hub-a1b2c3", dev: "a0b1c2d3e4f9", kind: "pen", seq: 41, ts: Date.now() - 90000, vbat_mv: 0, cal: true,
                             lat: P[0], lon: P[1] + 0.0005, v: { dt_ms: 100, n: 4, peak_ci_kpa: 2650, force_n: [120, 260, 330, 341] } } },
               { id: 2, r: { t: "reading", hub: "hub-a1b2c3", dev: "a0b1c2d3e4f9", kind: "pen", seq: 42, ts: Date.now() - 60000, vbat_mv: 0, cal: true,
                             lat: P[0], lon: P[1] + 0.0005, v: { dt_ms: 100, n: 4, peak_ci_kpa: 2410, force_n: [110, 240, 300, 310] } } }];
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ hub: "hub-a1b2c3", next: 3, readings: all.filter(x => x.id > since) }));
});
const listen = s => new Promise(r => s.listen(0, "127.0.0.1", () => r(s.address().port)));

app.whenReady().then(async () => {
  const apiPort = await listen(apiServer), hubPort = await listen(hubServer);
  // The firmware the Flash page reads, the way the installed app serves it.
  const fwRoot = BUILT ? path.join(ROOT, "dist_app") : fs.mkdtempSync(path.join(os.tmpdir(), "gvfw-"));
  if (!BUILT) fs.cpSync(path.join(ROOT, "field-kit", "release"), path.join(fwRoot, "firmware"), { recursive: true });
  registerFirmwareIpc(ipcMain, () => [fwRoot]);

  const win = new BrowserWindow({
    width: 1400, height: 900, show: false,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      additionalArguments: ["--gv-version=1.6.3"],
      contextIsolation: true, nodeIntegration: false, sandbox: false,
      backgroundThrottling: false, partition: "fieldtest-" + Date.now()
    }
  });
  allowFieldKitSerial(win);
  // A test never gets a real board: a Hub plugged into this computer would
  // otherwise be picked and written to by the flash step. The picker is still
  // reached (the grant is tested); every choice is cancelled.
  win.webContents.session.removeAllListeners("select-serial-port");
  win.webContents.session.on("select-serial-port", (event, _list, _wc, callback) => { event.preventDefault(); callback(""); });
  const js = (code, gesture) => win.webContents.executeJavaScript(code, !!gesture);
  const dockText = () => js(`(document.getElementById("gvDockBody") || {}).innerText || ""`);
  const signIn = (email, tok) => js(`(() => { GV.auth.user = { email: ${JSON.stringify(email)}, name: "Test", session: ${JSON.stringify(tok)}, local: false, since: Date.now() };
      window.GVU = window.GVU || {}; GVU.base = "http://127.0.0.1:${apiPort}"; GV.field.onAuth(); })()`);
  try {
    await win.loadFile(PAGE);
    let ready = false;
    for (let i = 0; i < 120 && !ready; i++) {
      ready = await js("!!(window.GV && GV.field && window.map && document.getElementById('gvDock'))");
      if (!ready) await sleep(250);
    }
    check("studio booted with GV.field", ready);
    if (!ready) throw new Error("studio did not boot");
    await js("(() => { const i = document.getElementById('intro'); if (i) i.style.display = 'none'; localStorage.clear(); GV.auth.user = null; GV.field.onAuth(); })()");

    const lines = [
      { t: "hello", fw: "1.1.0", hub: "hub-a1b2c3", wifi: "ok", ip: "192.168.1.42", lan_token: LAN_TOKEN, channel: 6, key: false, time: true, queued: 0, loc: null },
      { t: "reading", hub: "hub-a1b2c3", dev: "a0b1c2d3e4f5", kind: "tag", seq: 11, ts: Date.now() - 120000, vbat_mv: 3920, cal: true,
        lat: P[0], lon: P[1], v: { soil_pct: [11.5, 18.0, 26.0], soil_raw: [2620, 2530, 2410], t_soil_c: 29.4, has_t: true },
        ai: { rate_h: [-0.8, -0.4, null], water_in_h: 0, driest: 0, need: "now", batt_days: 41, faults: 4 } },
      { t: "reading", hub: "hub-a1b2c3", dev: "a0b1c2d3e4f6", kind: "node", seq: 5, ts: Date.now() - 60000, vbat_mv: 0, cal: false,
        lat: P[0], lon: P[1], v: { dust_ugm3: 72.4, dust_v: 1.26, t_air_c: 34.1, rh_pct: 38, p_hpa: 1006, lux: 52000,
                                   t_globe_c: 46.2, wbgt_c: 29.8, soil_pct: 21, soil_raw: 2480 } }
    ].map(o => JSON.stringify(o));

    // 0. Locked: signed out.
    await js(`GV.ui.field()`); await sleep(400);
    let t = await dockText();
    check("signed out, the Field kit tab asks to sign in", /Sign in to use the field kit/i.test(t) && !/Connect the Hub/i.test(t), t.slice(0, 60));
    check("signed out, Hub readings are refused", (await js(`GV.field.ingestLine(${JSON.stringify(lines[1])})`)) === false);
    check("signed out, nothing goes to the engine", (await js(`GV.field.measuredAt(${P[0]}, ${P[1]})`)) === null);
    await js(`GV.field.openFlasher()`); await sleep(200);
    check("signed out, the flash page does not open", !(await js(`!!document.getElementById("gvfFlash")`)));

    // 0b. Signed in, not activated: the code form; a wrong code is refused.
    await signIn("tester@example.com", "tok-a"); await sleep(600);
    await js(`GV.ui.field()`); await sleep(400);
    t = await dockText();
    check("signed in without a kit, the tab asks for the kit's code", /Activate your field kit/i.test(t) && /tester@example.com/.test(t), t.slice(0, 60));
    check("not activated: readings still refused", (await js(`GV.field.ingestLine(${JSON.stringify(lines[1])})`)) === false);
    await js(`(() => { document.getElementById("gvfCode").value = "GV-ABCD-2345-EFGH-0000"; document.querySelector('[data-f="activate"]').click(); })()`); await sleep(700);
    let msg = await js(`(document.getElementById("gvfCodeMsg") || {}).textContent || ""`);
    check("a wrong code is refused with a reason", /not valid/i.test(msg), msg);
    // A Worker that predates the kit answers every /field route with a bare "not found":
    // the code must not be called invalid then.
    api.oldServer = true;
    await js(`(() => { const i = document.getElementById("gvfCode"); if (i) i.value = "gv-abcd-2345-efgh-6789"; const b = document.querySelector('[data-f="activate"]'); if (b) b.click(); })()`); await sleep(700);
    msg = await js(`(document.getElementById("gvfCodeMsg") || {}).textContent || ""`);
    check("a server without the kit routes is not reported as a bad code", /not been updated/i.test(msg) && !/not valid/i.test(msg), msg);
    api.oldServer = false;
    await js(`(() => { document.getElementById("gvfCode").value = "gv-abcd-2345-efgh-6789"; document.querySelector('[data-f="activate"]').click(); })()`); await sleep(900);
    check("the kit's code activates it (lower case and dashes are fine)", await js(`GV.field.unlocked()`));
    await sleep(300);
    t = await dockText();
    check("activated, the tab shows Connect and Flash firmware", /Connect the Hub/i.test(t) && /Flash firmware/i.test(t), t.slice(0, 80));

    // 1. Serial is granted to this page.
    const ser = await js(`(async () => {
      if (!navigator.serial) return "no-api";
      try { await navigator.serial.requestPort({}); return "picked"; }
      catch (e) { return e.name; } })()`, true);
    check("Web Serial granted to the studio (requestPort reaches the picker)", ser === "NotFoundError" || ser === "picked", ser);

    // 2. Real Hub lines.
    const took = await js(`${JSON.stringify(lines)}.map(l => GV.field.ingestLine(l))`);
    check("Hub lines ingested (hello + 2 readings)", took.every(Boolean), took.join(","));
    check("the Hub's LAN token is kept out of the page state", !(await js(`JSON.stringify(GV.field.state.hub || {}).includes("${LAN_TOKEN}")`)));
    const dup = await js(`GV.field.ingestLine(${JSON.stringify(lines[1])})`);
    check("the same reading twice is stored once", dup === false);
    check("garbage lines are ignored", await js(`GV.field.ingestLine("ets Jul 29 2019 boot:0x13") === false && GV.field.ingestLine('{"t":"reading","kind":"x"}') === false`));

    // 3. Demo data 5 km away.
    const dm = await js(`(() => { try { window.lastPoint = [23.0750, 72.6200]; GV.field.demo(); return "ok"; } catch (e) { return e.stack; } })()`);
    check("demo data added", dm === "ok", dm);
    await js(`GV.ui.field()`); await sleep(400);
    const dock = await js(`(() => { const b = document.getElementById("gvDockBody"); return {
      text: b.innerText, cards: b.querySelectorAll(".gvf-card").length,
      sim: b.querySelectorAll(".gvf-sim").length, uncal: b.querySelectorAll(".gvf-warn").length,
      title: document.getElementById("gvDockTitle").textContent,
      tab: !!document.querySelector('#gvTabs [data-tab="field"].on') }; })()`);
    check("Field kit tab opens with its title and tab highlighted", dock.title === "Field kit" && dock.tab, dock.title);
    check("a card per device (2 USB + 1 from the account + 4 demo)", dock.cards === 7, dock.cards);
    check("demo devices carry the SIMULATED badge", dock.sim === 4, dock.sim);
    check("no Not calibrated tag on the cards (removed 2026-12-16)", !/not calibrated/i.test(dock.text), dock.uncal);
    check("the Hub's own analysis shows on the card, labelled an estimate", /Hub analysis \(estimate, learned on site\)/.test(dock.text) && /water now/.test(dock.text) && /soil probe unplugged/.test(dock.text));
    check("cards name the sensor behind each figure", /GP2Y1010/.test(dock.text) && /AHT20/.test(dock.text) && /capacitive probe/.test(dock.text));
    await sleep(300);
    const markers = await js(`GV.field.state.layer ? GV.field.state.layer.getLayers().length : -1`);
    check("map markers for every device", markers === 7, markers);

    // 4. Engine input: real readings only.
    const mReal = await js(`GV.field.measuredAt(${P[0]}, ${P[1]})`);
    check("measuredAt near the real kit gives soil + soil temperature + source", mReal && mReal.soil_pct > 0 && mReal.t_soil_c === 29.4 && /field kit/.test(mReal.source), JSON.stringify(mReal));
    check("measuredAt says uncalibrated when one sensor is", mReal && mReal.calibrated === false);
    check("demo data is never sent to the engine as measured", (await js(`GV.field.measuredAt(23.0750, 72.6200)`)) === null);
    check("nothing is measured 2 km away", (await js(`GV.field.measuredAt(${P[0] + 0.018}, ${P[1]})`)) === null);

    // 5. The point report.
    const paint = (lat, lon) => js(`(() => {
      window.lastPoint = [${lat}, ${lon}];
      window.__gvAreaFacts = ["Place: test"];
      document.getElementById("pBody").innerHTML =
        '<div class="hero">x</div><div class="section"><h3>Live Environment</h3></div><div class="section"><h3>What\\'s nearby</h3></div>';
    })()`);
    await paint(P[0], P[1]); await sleep(200);
    const rep = await js(`(() => { const f = document.getElementById("pField"); return f ? {
      text: f.innerText, after: f.previousElementSibling && f.previousElementSibling.textContent,
      facts: window.__gvAreaFacts } : null; })()`);
    check("point report gains 'Measured on site' after Live Environment", rep && /Measured on site/i.test(rep.text) && /Live Environment/i.test(rep.after || ""), rep && (rep.after + " / " + rep.text.slice(0, 40)));
    check("report figures name device, sensor and time", rep && /Sapling Tag/.test(rep.text) && /DS18B20|capacitive/.test(rep.text));
    check("real readings go into the assistant's facts", rep && rep.facts.some(f => /Measured on site by the Green Vision field kit/.test(f)), rep && rep.facts.length);
    await paint(23.0750, 72.6200); await sleep(200);
    const rep2 = await js(`(() => { const f = document.getElementById("pField"); return f ? { text: f.innerText, facts: window.__gvAreaFacts } : null; })()`);
    check("demo readings in a report are labelled SIMULATED", rep2 && /SIMULATED/.test(rep2.text));
    check("demo readings are kept out of the assistant's facts", rep2 && !rep2.facts.some(f => /field kit/.test(f)), rep2 && JSON.stringify(rep2.facts));

    // 6. Wi-Fi: the Hub at the address typed in Setup (here, the local stand-in).
    await js(`GV.ui.field()`); await sleep(300);
    const lanUi = await js(`(() => { const i = document.querySelector('[data-lanfor="hub-a1b2c3"]'); if (!i) return false;
      i.value = "127.0.0.1:${hubPort}"; document.querySelector('[data-f="lanset"][data-hub="hub-a1b2c3"]').click(); return true; })()`);
    check("the Hub reported over USB appears under Wi-Fi with an address box", lanUi);
    await sleep(4500);   // a poll of the old address may still be timing out
    await sleep(1500);
    const pen = await js(`(() => { const e = GV.field._db()["a0b1c2d3e4f9"]; return e ? { n: e.rows.length, src: e.rows[e.rows.length - 1].src } : null; })()`);
    check("readings arrive over Wi-Fi from the Hub (2 penetrometer pushes)", pen && pen.n === 2 && pen.src === "wifi", JSON.stringify(pen));
    await js(`GV.field.pollLan()`); await sleep(800);
    check("polling again does not duplicate them", (await js(`GV.field._db()["a0b1c2d3e4f9"].rows.length`)) === 2);
    await js(`GV.ui.field()`); await sleep(300);
    t = await dockText();
    check("the tab says it is reading the Hub over Wi-Fi", /reading over Wi-Fi at 127\.0\.0\.1/.test(t) && /via Wi-Fi/.test(t));
    const ks = await js(`(() => { const h = [...document.querySelectorAll("#gvDockBody .gvf-stat-hub")].find(x => /hub-a1b2c3/.test(x.innerText)); if (!h) return null;
      const m = [...h.querySelectorAll(".gvf-m")]; return { on: !h.classList.contains("off"), text: h.innerText, mods: m.length,
      onMods: m.filter(x => x.querySelector(".gvf-dot.on")).length, offText: m.filter(x => !x.querySelector(".gvf-dot.on")).map(x => x.innerText).join("|") }; })()`);
    check("kit status: the Hub is emphasised and shown connected over Wi-Fi", ks && ks.on && /Wi-Fi/.test(ks.text) && /firmware 1\.2\.2/.test(ks.text) && /4 of 48 modules/.test(ks.text), ks && ks.text.slice(0, 120));
    check("kit status: one light per module, a silent Field Node shows not connected", ks && ks.mods === 5 && ks.onMods === 4 && /Not connected/.test(ks.offText) && /67 min ago/.test(ks.offText), ks && ks.mods + "/" + ks.onMods + " " + ks.offText);

    // 7. From the account.
    await js(`GV.field.pullCloud(true)`); await sleep(600);
    check("readings the Hub uploaded arrive from the account", await js(`!!GV.field._db()["cc00000000c1"] && GV.field._db()["cc00000000c1"].rows[0].src === "cloud"`));
    api.far = true; await js(`GV.field.pullCloud(true)`); await sleep(500);
    await js(`GV.ui.field()`); await sleep(400);
    const far = await js(`(() => { const h = [...document.querySelectorAll("#gvDockBody .gvf-stat-hub")].find(x => /hub-d4e5f6/.test(x.innerText)); if (!h) return null;
      const m = [...h.querySelectorAll(".gvf-m")]; return { on: !h.classList.contains("off"), text: h.innerText, mods: m.map(x => x.innerText).join("|"), lit: m.filter(x => x.querySelector(".gvf-dot.on")).length }; })()`);
    check("kit status: a Hub away from this computer shows online via the account, with its module lit", far && far.on && /via your account/.test(far.text) && /Last check-in/.test(far.text) && far.lit === 1 && /from your account/.test(far.mods), far && far.text.slice(0, 160));
    const lost = await js(`(() => { const L = l => GV.field.ingestLine(JSON.stringify(l));
      L({ t: "hello", fw: "1.2.4", hub: "hub-0f0f0f", wifi: "ok", ssid: "Farm 2.4", ip: "192.168.4.9" });
      const a = GV.field.state.lostWifi;
      L({ t: "hello", fw: "1.2.4", hub: "hub-0f0f0f", wifi: "off" });
      return { before: a, after: GV.field.state.lostWifi, kept: JSON.stringify(localStorage).includes("Farm 2.4") }; })()`);
    check("a Hub that comes back without Wi-Fi is flagged with its old network name (name only)", lost && !lost.before && lost.after === "Farm 2.4" && lost.kept, JSON.stringify(lost));
    check("networks the Hub hears are taken in (Find networks)", await js(`GV.field.ingestLine('{"t":"networks","list":[{"ssid":"Home 2.4","rssi":-50,"ch":6,"open":false},{"ssid":"Cafe","rssi":-80,"ch":1,"open":true}]}') && GV.field.state.nets.length === 2`));

    // 8. Map layer, Area block, cost.
    await js(`GV.field.setLayer("ci")`); await sleep(400);
    const lay = await js(`({ n: GV.field.state.valLayer ? GV.field.state.valLayer.getLayers().length : -1, legend: (document.querySelector(".gvf-legend") || {}).innerText || "" })`);
    check("compaction layer: real and (dashed) demo pens with a legend", lay.n === 2 && /Dashed = SIMULATED/.test(lay.legend) && /Soil compaction/.test(lay.legend) && /USDA NRCS/.test(lay.legend), JSON.stringify(lay));
    await js(`GV.field.setLayer("soil")`); await sleep(400);
    check("soil wetness layer marks the tags and the node", (await js(`GV.field.state.valLayer.getLayers().length`)) >= 3);
    await js(`GV.field.setLayer(null)`);
    const area = await js(`(() => { try { GV.aoi = GV.makeAOI(${P[0]}, ${P[1]}); return GV.field.areaBlock(); } catch (e) { return "ERR " + e.stack; } })()`);
    check("Area panel block lists soil, dust, heat and compaction with 24 h ranges", /Measured by your field kit/.test(area) && /Soil wetness/.test(area) && /Dust/.test(area) && /WBGT/.test(area) && /Soil compaction/.test(area) && /24 h/.test(area));
    const cmp = await js(`GV.field.compactionAt(${P[0]}, ${P[1]})`);
    check("compaction under the plot = median of the calibrated pushes", cmp && Math.round(cmp.kpa) === 2530 && cmp.n === 2, JSON.stringify(cmp));
    const cost = await js(`(() => { try {
      const d = { plot: { ring: [[${P[0]}, ${P[1]}], [${P[0] + 0.0005}, ${P[1]}], [${P[0]}, ${P[1] + 0.0005}]], area_m2: 2000 },
                  items: [{ k: "tree", ref: "Neem", x: 0, y: 0 }, { k: "tree", ref: "Neem", x: 1, y: 1 }] };
      const c = GV.engines.computeCost(d, GV.ctx || {});
      const l = (c.lines || []).find(x => /compacted soil/.test(x.item));
      return l ? { qty: l.qty, rate: l.rate, note: l.note } : "no line";
    } catch (e) { return "error " + e.message; } })()`);
    check("cost adds larger pits for compacted soil, with its source and the allowance stated", cost && cost.qty === 2 && cost.rate === 170 && /USDA NRCS/.test(cost.note) && /planning allowance/.test(cost.note), JSON.stringify(cost).slice(0, 120));

    // 9. Flash firmware page.
    await js(`GV.field.openFlasher()`); await sleep(1200);
    const fl = await js(`(() => { const w = document.getElementById("gvfFlash"); return w ? { mods: w.querySelectorAll(".gvf-mod").length, text: w.innerText } : null; })()`);
    check("the flash page shows both Tag A boards and all six firmware options", fl && fl.mods === 6 && /Sapling Tag A[^\n]*ESP32-C3/.test(fl.text) && /Sapling Tag A \(ESP32 Dev Module/.test(fl.text) && /Penetrometer/.test(fl.text), fl && fl.mods);
    await js(`document.querySelector('.gvf-mod[data-mod="hub"]').click()`); await sleep(200);
    const how = await js(`document.getElementById("gvfHow").innerText`);
    check("choosing the Hub shows how to connect it", /BOOT/.test(how) && /data/.test(how));
    await js(`document.querySelector('#gvfFlash [data-x="go"]').click()`, true); await sleep(2500);
    const fstat = await js(`({ stat: document.getElementById("gvfStat").textContent, log: document.getElementById("gvfLog").textContent, esp: !!window.esptoolJs })`);
    check("every Hub file matched its SHA-256 before anything was written", (fstat.log.match(/^checked /gm) || []).length === 4, fstat.log.split("\n").slice(0, 4).join(" | "));
    check("esptool-js loaded", fstat.esp);
    check("with no board attached it stops and says so", /Not flashed: No ESP32 board found/i.test(fstat.stat), fstat.stat);
    fs.mkdirSync(SHOTS, { recursive: true });
    fs.writeFileSync(path.join(SHOTS, "fieldkit-flash.png"), (await win.capturePage()).toPNG());
    await js(`(() => { const w = document.getElementById("gvfFlash"); w.querySelector('[data-x="close"]').click(); })()`);

    // 10. Screenshot of the tab, then demo removal.
    await js(`(() => { const c = document.getElementById("gvSheetClose"); if (c) c.click(); window.lastPoint = [${P[0]}, ${P[1]}]; map.setView([${P[0]}, ${P[1]}], 17); GV.field.setLayer("soil"); GV.ui.field(); })()`); await sleep(2500);
    fs.writeFileSync(path.join(SHOTS, "fieldkit.png"), (await win.capturePage()).toPNG());
    await js(`GV.field.setLayer(null); GV.field.clearDemo()`); await sleep(400);
    const left = await js(`document.querySelectorAll("#gvDockBody .gvf-card").length`);
    check("Remove demo data leaves only the real devices", left === 5, left);

    // 11. Another account on this computer, then signed out.
    await signIn("other@example.com", "tok-b"); await sleep(800);
    check("another account is locked until it activates its own kit", !(await js(`GV.field.unlocked()`)));
    check("and sees none of the first account's readings", (await js(`Object.keys(GV.field._db()).length`)) === 0);
    await js(`GV.ui.field()`); await sleep(300);
    await js(`(() => { const i = document.getElementById("gvfCode"); if (i) i.value = "${CODE}"; const b = document.querySelector('[data-f="activate"]'); if (b) b.click(); })()`); await sleep(800);
    msg = await js(`(document.getElementById("gvfCodeMsg") || {}).textContent || ""`);
    check("the first kit's code is refused on a second account", /another Green Vision account/i.test(msg), msg);
    await js(`(() => { GV.auth.user = null; GV.field.onAuth(); })()`); await sleep(400);
    check("signed out: no kit markers on the map", (await js(`GV.field.state.layer ? GV.field.state.layer.getLayers().length : 0`)) === 0);
    await signIn("tester@example.com", "tok-a"); await sleep(800);
    check("signing back in brings the first account's kit back", (await js(`GV.field.unlocked() && Object.keys(GV.field._db()).length`)) === 5);

    // 12. Delete a device, delete the plan, reset the tab.
    await js(`(() => { window.confirm = () => true; GV.ui.field(); })()`); await sleep(800);
    const del = await js(`(async () => { const b = document.querySelector('#gvDockBody [data-f="deldev"]'); const dev = b.dataset.dev; await b.onclick(); await new Promise(r => setTimeout(r, 400)); return dev; })()`);
    check("Delete removes that device", !(del in (await js(`GV.field._db()`))) && (await js(`Object.keys(GV.field._db()).length`)) === 4);
    const re = await js(`(() => { const all = GV.field._db(); const dev = ${JSON.stringify(del)}; return GV.field.ingestLine(JSON.stringify({ t: "reading", dev, kind: all[dev] ? all[dev].kind : "node", seq: 9, ts: Date.now() - 3600000, v: { t_air_c: 30 } })); })()`);
    check("an older reading for a deleted device does not bring it back", re === false && !(del in (await js(`GV.field._db()`))));
    const fresh = await js(`GV.field.ingestLine(JSON.stringify({ t: "reading", dev: ${JSON.stringify(del)}, kind: "node", seq: 10, ts: Date.now() + 1000, v: { t_air_c: 30 } }))`);
    check("a new reading after deleting shows the device again", fresh !== false && (del in (await js(`GV.field._db()`))));
    await js(`(async () => { document.getElementById("gvfPlanHa").value = "2"; await document.querySelector('#gvDockBody [data-f="planha"]').onclick(); })()`); await sleep(600);
    check("a plan can be made", await js(`!!document.querySelector('#gvDockBody [data-f="plandel"]')`));
    await js(`document.querySelector('#gvDockBody [data-f="plandel"]').onclick()`); await sleep(600);
    check("Delete this plan removes it", await js(`!document.querySelector('#gvDockBody [data-f="plandel"]') && !!document.querySelector('#gvDockBody [data-f="planha"]')`));
    check("before a reset the Hub list shows a Hub", await js(`/Hub hub-[0-9a-f]{6}/.test(document.getElementById("gvDockBody").innerText)`));
    await js(`document.querySelector('#gvDockBody [data-f="resettab"]').onclick()`); await sleep(800);
    check("Reset this tab clears the Hub list too", await js(`!/Hub hub-[0-9a-f]{6}/.test(document.getElementById("gvDockBody").innerText)`));
    check("Reset this tab leaves no devices or cards", (await js(`Object.keys(GV.field._db()).length + document.querySelectorAll("#gvDockBody .gvf-card").length`)) === 0);
    check("after a reset, old readings arriving again stay out", (await js(`(() => { GV.field.ingestLine(JSON.stringify({ t: "reading", dev: "a1b2c3d4e5f6", kind: "node", seq: 11, ts: Date.now() - 60000, v: { t_air_c: 31 } })); return Object.keys(GV.field._db()).length; })()`)) === 0);
    check("after a reset the kit is still activated", await js(`GV.field.unlocked()`));
  } catch (e) {
    check("test ran to the end", false, e.message);
  }
  apiServer.close(); hubServer.close();
  const bad = results.filter(r => !r.ok).length;
  console.log(bad ? `\n${bad} of ${results.length} FAILED` : `\nall ${results.length} passed`);
  app.exit(bad ? 1 : 0);
});
