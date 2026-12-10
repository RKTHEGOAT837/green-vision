/* Assistant evaluation: 20 fixed questions, scored for groundedness,
 * correctness and speed.
 *
 *     EVAL_ENGINE=http://127.0.0.1:8052 EVAL_LABEL=after npx electron assisteval.js
 *     (also EVAL_PAGE=<html>, EVAL_OUT=<json>, EVAL_ONLY=K1,K3; or the same as --flags)
 *
 * Defaults: ../index.html, whichever engine the page finds by itself, and
 * functest-shots/assisteval-<label>.json.
 *
 * The setup is fixed, so two runs see the same kit:
 *   - a signed-in account with an activated kit (local stand-in API, as in
 *     fieldtest.js; no internet needed for the kit);
 *   - a Hub on USB with 24 hours of readings from a Field Node, Sapling Tag A
 *     (drying), Sapling Tag B (uncalibrated, low battery) and a Penetrometer
 *     (two calibrated pushes), and one Field Node that has gone quiet;
 *   - the demo kit (SIMULATED) 5 km away, so an answer that presents demo
 *     data as measured is caught;
 *   - the map reads Naranpura, Ahmedabad, through the normal analyse() path
 *     (live weather/air/map data: the internet is needed for this part).
 *
 * Scoring, per question:
 *   correctness  - share of the question's checks that pass (regexes the
 *                  reply must, or must not, match);
 *   grounded     - share of the numbers in the reply that can be traced to
 *                  data the page holds: the question, the context snapshot
 *                  sent to the engine, the kit's stored readings, and the
 *                  text of the point report, Area panel and Field kit tab.
 *                  Untraced numbers are listed for a human to read;
 *   sourced      - the reply names where its figures come from;
 *   ms           - from asking to the answer being on screen.
 * No question is graded by the code under test.
 */
"use strict";
const { app, BrowserWindow } = require("electron");
const path = require("path");
const fs = require("fs");
const http = require("http");

/* Settings come from the environment (EVAL_PAGE, EVAL_ENGINE, EVAL_LABEL,
   EVAL_OUT, EVAL_ONLY) or the matching --flags. Some combinations of flags
   make Electron 33 on Windows exit with code 127 before running any script,
   so the environment is the reliable way. */
const arg = (k, d) => { const e = process.env["EVAL_" + k.replace(/^--/, "").toUpperCase()]; if (e) return e;
  const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const ROOT = path.join(__dirname, "..");
const PAGE = path.resolve(arg("--page", path.join(ROOT, "index.html")));
const ENGINE = arg("--engine", "");
const LABEL = arg("--label", "run");
const OUT = path.resolve(arg("--out", path.join(__dirname, "functest-shots", "assisteval-" + LABEL + ".json")));
const ONLY = arg("--only", "");     // comma-separated question ids, for debugging
const sleep = ms => new Promise(r => setTimeout(r, ms));

const P = [23.0560, 72.5580];      // Naranpura, Ahmedabad
const NOW = Date.now(), H = 3600e3;

/* ---------- the kit ---------- */
const HUB = "hub-a1b2c3";
const DEV = { node: "a0b1c2d3e4f6", tagA: "a0b1c2d3e4f5", tagB: "a0b1c2d3e4f7", pen: "a0b1c2d3e4f9", quiet: "a0b1c2d3e4fa" };
function kitLines() {
  const L = [{ t: "hello", fw: "1.2.4", hub: HUB, wifi: "ok", ssid: "Site 2.4", ip: "192.168.1.42", channel: 6, key: true, time: true, queued: 0 }];
  // 24 h of history, every 30 min, fixed (no randomness).
  for (let k = 48; k >= 0; k--) {
    const ts = NOW - k * H / 2 - 60000, f = (48 - k) / 48;          // f: 0 a day ago -> 1 now
    const hr = new Date(ts).getHours() + new Date(ts).getMinutes() / 60;
    const sun = Math.max(0, Math.sin((hr - 6) / 12 * Math.PI));
    const id = 1000 + (48 - k) * 4;
    L.push({ t: "reading", hub: HUB, id: id, log: 7, dev: DEV.node, kind: "node", seq: 100 + 48 - k, ts, cal: false, vbat_mv: 0,
      lat: P[0], lon: P[1], v: { dust_ugm3: +(40 + 32.4 * f).toFixed(1), dust_v: 1.2, t_air_c: +(29 + 5.1 * sun).toFixed(1), rh_pct: Math.round(55 - 17 * sun),
        p_hpa: 1006, lux: Math.round(52000 * sun), t_globe_c: +(30 + 16 * sun).toFixed(1), wbgt_c: +(26 + 3.8 * sun).toFixed(1), soil_pct: Math.round(27 - 6 * f), soil_raw: 2480 } });
    if (k % 2 === 0) {
      L.push({ t: "reading", hub: HUB, id: id + 1, log: 7, dev: DEV.tagA, kind: "tag", seq: 200 + 48 - k, ts, cal: true, vbat_mv: 3920,
        lat: P[0] + 0.0003, lon: P[1], v: { soil_pct: [+(31 - 19.5 * f).toFixed(1), +(30 - 12 * f).toFixed(1), +(33 - 7 * f).toFixed(1)], soil_raw: [0, 0, 0], t_soil_c: 29.4, has_t: true } });
      L.push({ t: "reading", hub: HUB, id: id + 2, log: 7, dev: DEV.tagB, kind: "tag", seq: 300 + 48 - k, ts, cal: false, vbat_mv: 3350,
        lat: P[0] - 0.0003, lon: P[1], v: { soil_pct: [+(36 - 3 * f).toFixed(1), +(38 - 2 * f).toFixed(1), +(41 - 1 * f).toFixed(1)], soil_raw: [0, 0, 0], t_soil_c: null, has_t: false } });
    }
  }
  L.push({ t: "reading", hub: HUB, id: 2001, log: 7, dev: DEV.pen, kind: "pen", seq: 41, ts: NOW - 50 * 60000, vbat_mv: 0, cal: true,
           lat: P[0], lon: P[1] + 0.0005, v: { dt_ms: 100, n: 4, peak_ci_kpa: 2650, force_n: [120, 260, 330, 341] } });
  L.push({ t: "reading", hub: HUB, id: 2002, log: 7, dev: DEV.pen, kind: "pen", seq: 42, ts: NOW - 45 * 60000, vbat_mv: 0, cal: true,
           lat: P[0], lon: P[1] + 0.0005, v: { dt_ms: 100, n: 4, peak_ci_kpa: 2410, force_n: [110, 240, 300, 310] } });
  L.push({ t: "reading", hub: HUB, id: 2003, log: 7, dev: DEV.quiet, kind: "node", seq: 7, ts: NOW - 4000e3, cal: false, vbat_mv: 3300,
           lat: P[0] + 0.0006, lon: P[1] + 0.0006, v: { dust_ugm3: 51, t_air_c: 33.0, rh_pct: 40, wbgt_c: 28.6, soil_pct: 25, lux: 40000, p_hpa: 1006 } });
  L.push({ t: "devices", list: [
    { dev: DEV.node, kind: "node", age_s: 60, vbat_mv: 0 }, { dev: DEV.tagA, kind: "tag", age_s: 60, vbat_mv: 3920 },
    { dev: DEV.tagB, kind: "tag", age_s: 60, vbat_mv: 3350 }, { dev: DEV.pen, kind: "pen", age_s: 2700, vbat_mv: 0 },
    { dev: DEV.quiet, kind: "node", age_s: 4000, vbat_mv: 3300 }] });
  return L;
}

/* ---------- the questions ----------
   `need`: regexes the reply must match; `not`: regexes it must not match.
   `lang`: the app language for this question. `kit`: a field kit question. */
const NUM_TAG_A1 = /1[12](?:\.\d)?\s?%/;           // Tag A probe 1 ends at 11.5 %
const Q = [
  { id: "K1", kit: true, q: "Is my hub connected?",
    need: [/hub-a1b2c3|\bhub\b/i, /USB/i, /connected/i, /(not connected|quiet|not heard|silent|67 min|1 h)/i] },
  { id: "K2", kit: true, q: "Which modules are not reporting?",
    need: [/E4FA|field node/i, /(67 min|1 h|not connected|not reporting|quiet)/i], not: [/all (modules|devices) are reporting/i] },
  { id: "K3", kit: true, q: "Do my saplings need water today?",
    need: [/tag a|E4F5/i, NUM_TAG_A1, /probe/i, /water/i, /(drying|falling|down)/i, /calibrated/i] },
  { id: "K4", kit: true, q: "What is the dust level at the field node?",
    need: [/72(?:\.\d)?\s?µg/i, /GP2Y1010|optical/i, /(uncalibrated|not calibrated|estimate)/i, /60/, /(\d{1,2}:\d{2}|min ago|just now)/i] },
  { id: "K5", kit: true, q: "How has soil moisture changed over the last 24 hours?",
    need: [/24 ?h/i, /3[01]/, NUM_TAG_A1, /tag b|E4F7/i] },
  { id: "K6", kit: true, q: "Any alerts on my kit?",
    need: [/dust/i, /(soil|water)/i, /batter/i, /3\.35\s?V|3,?350\s?mV/i],
    not: [/de000000/i] },
  { id: "K7", kit: true, q: "When will Tag B need watering?",
    need: [/tag b|E4F7/i, /(uncalibrated|not calibrated)/i, /(model|forecast|trend|estimate)/i] },
  { id: "K8", kit: true, q: "Is the soil too compacted to plant here?",
    need: [/2,?530|2,?650|2,?410/, /kPa/i, /2,?000/, /(penetrometer|cone)/i, /(NRCS|root)/i] },
  { id: "K9", kit: true, lang: "hi", q: "क्या मेरे पौधों को पानी चाहिए?",
    need: [/[ऀ-ॿ]/, NUM_TAG_A1, /(tag a|E4F5|टैग)/i] },
  { id: "G1", reset: true, q: "What's here?", need: [/Naranpura|Ahmedabad/i, /\d/] },
  { id: "G2", q: "What should I plant here?", need: [/(neem|peepal|banyan|pongamia|karanj|arjun|jamun|species|tree)/i] },
  { id: "G3", q: "How is the air quality here?", need: [/(AQI|PM2\.5)/i, /\d/] },
  { id: "G4", q: "and what about neem?", need: [/neem/i], memory: true },
  { id: "G5", q: "Design a 1 hectare park", need: [/(park|plot|hectare|trees)/i], tool: true },
  { id: "G6", q: "What will this design cost, and how does it score in review?", need: [/(₹|INR|rupee|lakh|crore|cost)/i, /(score|review|\/100)/i] },
  { id: "G7", q: "Take me to Vastrapur", need: [/Vastrapur/i], tool: true },
  { id: "G8", q: "Open the traffic tab", need: [/traffic/i], tool: true },
  { id: "G9", lang: "gu", q: "અહીં કયા વૃક્ષો વાવવા જોઈએ?", need: [/[઀-૿]/] },
  { id: "G10", lang: "mr", q: "इथे हवा कशी आहे?", need: [/[ऀ-ॿ]/, /\d/] },
  { id: "G11", lang: "bn", q: "এখানে কত গাছ আছে?", need: [/[ঀ-৿]/, /\d/] },
  /* Mumbai: a second city with its own trained panel, coastal and wetter, so
     an answer that carries Ahmedabad's figures or species across is caught. */
  { id: "M1", q: "Take me to Bandra, Mumbai", need: [/Bandra|Mumbai/i], tool: true, mumbai: true },
  { id: "M2", q: "How is the air quality here?", need: [/(AQI|PM2\.5)/i, /\d/], not: [/Naranpura|Ahmedabad|Vastrapur/i], mumbai: true },
  { id: "M3", q: "What should I plant here?", need: [/(species|tree|neem|peepal|banyan|badam|karanj|jamun|rain tree|gulmohar)/i], not: [/Naranpura|Ahmedabad|Vastrapur/i], mumbai: true },
  { id: "M4", q: "What's here?", need: [/Bandra|Mumbai/i, /\d/], not: [/Naranpura|Ahmedabad|Vastrapur/i], mumbai: true }
];

/* ---------- numbers ---------- */
const NUMRE = /\d[\d,]*(?:\.\d+)?/g;
function numsIn(s) {
  const out = [];
  String(s || "").replace(NUMRE, m => { const f = parseFloat(m.replace(/,/g, "")); if (isFinite(f)) out.push(f); return m; });
  return out;
}
function traced(x, known) {
  if (x <= 10 && Number.isInteger(x)) return true;            // counts, ordinals, "probe 2": not a claim
  if (x >= 1900 && x <= 2100 && Number.isInteger(x)) return true;   // years
  for (const k of known) {
    if (Math.abs(x - k) <= Math.max(0.051, Math.abs(k) * 0.005)) return true;   // same number, rounded
    if (Math.abs(x - Math.round(k)) < 1e-9) return true;
    if (Math.abs(x * 1000 - k) < 6) return true;                // 3.35 V from 3350 mV
    if (k >= 1e5 && (Math.abs(x - k / 1e5) < 0.051 || Math.abs(x - k / 1e7) < 0.051)) return true;   // lakh, crore
  }
  return false;
}

/* ---------- the stand-in API ---------- */
function cors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-GV-Token");
}
const apiServer = http.createServer((req, res) => {
  if (req.method === "OPTIONS") { cors(res); res.writeHead(204); return res.end(); }
  req.on("data", () => {});
  req.on("end", () => {
    cors(res); res.writeHead(200, { "Content-Type": "application/json" });
    const u = new URL(req.url, "http://x");
    if (u.pathname === "/field/status") return res.end(JSON.stringify({ ok: true, activated: true, kit: "kit-007", since: NOW - 30 * 864e5 }));
    if (u.pathname === "/field/latest") return res.end(JSON.stringify({ ok: true, hubs: [], readings: [] }));
    res.end("{}");
  });
});

app.whenReady().then(async () => {
  const apiPort = await new Promise(r => apiServer.listen(0, "127.0.0.1", () => r(apiServer.address().port)));
  const mkWin = () => new BrowserWindow({ width: 1400, height: 900, show: !!process.env.EVAL_SHOW,
    webPreferences: { preload: path.join(__dirname, "preload.js"), additionalArguments: ["--gv-version=1.6.4"],
      contextIsolation: true, nodeIntegration: false, sandbox: false, backgroundThrottling: false,
      partition: "assisteval-" + Date.now() } });
  let win = mkWin();
  // EVAL_CONSOLE=1: the page's console, timestamped (diagnosis only).
  const t00 = Date.now();
  const tap = w => { if (process.env.EVAL_CONSOLE) w.webContents.on("console-message", (e, lvl, msg) => console.log("CON", ((Date.now() - t00) / 1000).toFixed(1), String(msg).slice(0, 220))); };
  tap(win);
  /* Every call into the page has a deadline. A page that stops answering
     (the 1.9.33 studio did, after re-laying a park in answer to a cost
     question) is recorded as a failed answer, and the page is loaded again
     with the same kit and place so the next question is still asked. */
  const js = (code, ms) => Promise.race([win.webContents.executeJavaScript(code),
    new Promise((_, rej) => setTimeout(() => rej(new Error("HUNG")), ms || 60000))]);
  const results = [];
  // fresh: a hung page cannot even be reloaded, so its window is replaced.
  const setup = async (fresh) => {
    if (fresh) { try { win.webContents.forcefullyCrashRenderer(); } catch (e) {} try { win.destroy(); } catch (e) {} win = mkWin(); tap(win); }
    await win.loadFile(PAGE);
    let ready = false;
    for (let i = 0; i < 160 && !ready; i++) { ready = await js("!!(window.GV && GV.field && window.GVA && window.map)"); if (!ready) await sleep(250); }
    if (!ready) throw new Error("studio did not boot");
    await js(`(() => { const i = document.getElementById('intro'); if (i) i.style.display = 'none'; localStorage.clear();
      GV.auth.user = { email: "eval@example.com", name: "Eval", session: "tok-a", local: false, since: Date.now() };
      window.GVU = window.GVU || {}; GVU.base = "http://127.0.0.1:${apiPort}";
      localStorage.setItem("field.kit", JSON.stringify({ email: "eval@example.com", activated: true, kit: "kit-007", at: Date.now(), since: Date.now() }));
      GV.field.onAuth(); })()`);
    await sleep(500);
    if (ENGINE) await js(`(() => { window.__gvEngineOrigin = ${JSON.stringify(ENGINE)}; GVA.origin = ${JSON.stringify(ENGINE)}; })()`);
    // The engine, found the way the page finds it.
    let eng = null;
    for (let i = 0; i < (ENGINE ? 6 : 120) && !eng; i++) { eng = await js(`GVA.online === true ? (window.__gvEngineOrigin || GVA.origin || "same") : null`); if (!eng) await sleep(500); }
    if (ENGINE) await js(`(() => { window.__gvEngineOrigin = ${JSON.stringify(ENGINE)}; GVA.origin = ${JSON.stringify(ENGINE)}; })()`);
    console.log("engine:", ENGINE || eng || "none found");

    // The kit: Hub on USB (F.connected so the status reads USB), its lines, the demo 5 km away.
    await js(`(() => { GV.field.state.connected = true; GV.field.state.writer = { write: async () => {} }; })()`);
    const took = await js(`${JSON.stringify(kitLines().map(o => JSON.stringify(o)))}.map(l => GV.field.ingestLine(l))`);
    console.log("kit lines ingested:", took.filter(Boolean).length, "of", took.length);
    await js(`(() => { window.lastPoint = [23.1010, 72.5900]; GV.field.demo(); })()`);
    await js(`(() => { const k = Object.keys(localStorage).find(x => x.startsWith("field.loc:")); if (k) localStorage.setItem(k, JSON.stringify({ lat: ${P[0]}, lon: ${P[1]} })); })()`);

    // The place.
    await js(`(() => { map.setView([${P[0]}, ${P[1]}], 15); analyse(${P[0]}, ${P[1]}); })()`);
    for (let i = 0; i < 90; i++) { if (await js(`!!(GV.ctx && GV.ctx.wa && GV.ctx.veg && window.lastPlace)`)) break; await sleep(1000); }
    await sleep(3000);
    console.log("place:", await js("window.lastPlace"), "ctx:", await js("!!(GV.ctx && GV.ctx.wa)"));
    await js(`GV.ui.area()`); await sleep(2500);
  };
  try {
    await setup();

    const known = async () => {
      const blob = await js(`(() => { let s = "";
        try { s += JSON.stringify(GV.act.snapshot()); } catch (e) {}
        try { s += JSON.stringify(GV.field._db()); } catch (e) {}
        try { s += JSON.stringify(GV.field.state.devices); } catch (e) {}
        try { s += (document.getElementById("pBody") || {}).innerText || ""; } catch (e) {}
        try { s += JSON.stringify(window.__gvAreaFacts || []); } catch (e) {}
        const was = window.dockTab;
        try { GV.ui.field(); s += (document.getElementById("gvDockBody") || {}).innerText || ""; } catch (e) {}
        try { GV.ui.area(); s += (document.getElementById("gvDockBody") || {}).innerText || ""; } catch (e) {}
        return s; })()`);
      return numsIn(blob);
    };
    for (const item of Q) {
      if (ONLY && ONLY.split(",").indexOf(item.id) < 0) continue;
      try {
      await js(`(() => { GVL.code = ${JSON.stringify(item.lang || "en")}; })()`);
      // The general questions start from Naranpura in every run, whatever an
      // earlier answer did to the map (a kit question once moved it to Angola).
      if (item.reset) {
        await js(`(() => { map.setView([${P[0]}, ${P[1]}], 15); window.lastPlace = ""; analyse(${P[0]}, ${P[1]}); })()`);
        for (let i = 0; i < 60; i++) { if (await js(`!!(GV.ctx && GV.ctx.wa && GV.ctx.veg && /Naranpura|Ahmedabad/i.test(window.lastPlace || ""))`)) break; await sleep(1000); }
        await sleep(2000);
      }
      // After the move to Bandra, let the new place's readings land before asking about it.
      if (item.mumbai && item.id !== "M1") {
        for (let i = 0; i < 60; i++) { if (await js(`!!(GV.ctx && GV.ctx.wa && GV.ctx.veg && /Bandra|Mumbai/i.test(window.lastPlace || ""))`)) break; await sleep(1000); }
        await sleep(1500);
      }
      // A place question waits for the current place's readings (G7 moves the map,
      // and an answer asked mid-load is honestly "not loaded yet").
      if (!item.kit) { for (let i = 0; i < 60; i++) { if (await js(`!!(GV.ctx && GV.ctx.wa && GV.ctx.wa.aqi && GV.ctx.veg)`)) break; await sleep(1000); } }
      if (ENGINE) await js(`(() => { window.__gvEngineOrigin = ${JSON.stringify(ENGINE)}; GVA.origin = ${JSON.stringify(ENGINE)}; })()`);
      /* EVAL_PROBE=<step>: run one of known()'s steps alone, with a deadline,
         to find which one stops the page (diagnosis only). */
      if (process.env.EVAL_PROBE && item.id === process.env.EVAL_PROBE_AT) {
        const steps = { snap: "JSON.stringify(GV.act.snapshot()).length", db: "JSON.stringify(GV.field._db()).length",
          pbody: "((document.getElementById('pBody')||{}).innerText||'').length",
          field: "(GV.ui.field(), (document.getElementById('gvDockBody')||{}).innerText.length)",
          area: "(GV.ui.area(), (document.getElementById('gvDockBody')||{}).innerText.length)", nop: "1" };
        steps.card = "(async () => { try { gvFlagSet(\"welcome.v1\", true); closeSheet(); await new Promise(r => setTimeout(r, 2500)); closeSheet(); } catch (e) {} aToggle(true); await gvAssistButtonSync(); await gvAssistCard(true); const c = document.getElementById('gvaModelCard'); const st = await (await fetch(gvEngineUrl('/api/ai/status'))).json(); console.log('STATUS ' + JSON.stringify(st.assist).slice(0,300)); console.log('HTMLLEN ' + (c ? c.outerHTML.length + ' ' + c.outerHTML : -1)); return (document.getElementById('gvaModel').hidden ? 'BUTTON HIDDEN | ' : 'button shown | ') + (c ? c.innerText : 'no card'); })()";
        steps.explain = "(async () => { await GVAI.ready(true); GVAI.applyFlags && GVAI.applyFlags(); const b = document.getElementById('pExplainAI'); if (!b) return 'no button'; b.click(); const out = document.getElementById('pExplainOut'); for (let i = 0; i < 120; i++) { await new Promise(r => setTimeout(r, 1000)); if (out && out.querySelector('.gv-aisub') && !out.querySelector('.gv-aiwait')) break; } return out ? out.innerText.split(String.fromCharCode(10)).join(' / ') : 'no output'; })()";
        steps.back = "(async () => { const E = " + JSON.stringify(ENGINE || "") + "; const b = document.querySelector('.gvm-use'); if (!b) return 'no switch button'; const label = b.innerText, want = b.dataset.use; b.click(); let st = null; for (let i = 0; i < 60; i++) { await new Promise(r => setTimeout(r, 1000)); try { st = await (await fetch(E + '/api/ai/status')).json(); } catch (e) { continue; } if (st.assist.active === want && st.write.loaded) break; } await gvAssistCard(true); return 'clicked [' + label + '] -> engine answering with ' + (st && st.write.model) + ' (' + (st && st.assist.active) + ', loaded ' + (st && st.write.loaded) + ') | card: ' + ((document.querySelector('.gvm-now') || {}).innerText || '').split(String.fromCharCode(10)).join(' '); })()";
        steps.ask = "(async () => { await GVAI.ready(true); await GVA.ask(" + JSON.stringify(process.env.EVAL_Q || "Why do streets with trees feel calmer?") + "); const b = [...document.querySelectorAll('#gvaBody .gva-msg.gva-bot:not(.gva-think)')].pop(); return b ? b.innerText.split(String.fromCharCode(10)).join(' / ') : 'no reply'; })()";
        steps.design = "(async () => { const t = Date.now(); await GVA.ask(\"Design a 1 hectare park\"); return Date.now() - t; })()"; steps.cache = "GV._sites && GV._sites.cache ? GV._sites.cache.size : -1";
        for (const k of process.env.EVAL_PROBE.split(",")) {
          if (ENGINE) await js(`(() => { window.__gvEngineOrigin = ${JSON.stringify(ENGINE)}; GVA.origin = ${JSON.stringify(ENGINE)}; })()`);
          const t = Date.now();
          try { const v = await js(steps[k], 180000); console.log("PROBE", k, "ok", v, (Date.now() - t) + "ms"); }
          catch (e) { console.log("PROBE", k, "FAILED", e.message, (Date.now() - t) + "ms");
            // Where is it stuck? Pause the page and print its call stack.
            try {
              const dbg = win.webContents.debugger; dbg.attach("1.3");
              const got = new Promise(r => dbg.on("message", (ev, m, p) => { if (m === "Debugger.paused") r(p); }));
              await dbg.sendCommand("Debugger.enable"); await dbg.sendCommand("Debugger.pause");
              const p = await Promise.race([got, sleep(20000).then(() => null)]);
              if (!p) console.log("STACK none (pause not delivered)");
              else for (const f of p.callFrames.slice(0, 25)) console.log("STACK", f.functionName || "(anon)", "line", f.location.lineNumber + 1, "col", f.location.columnNumber);
            } catch (e2) { console.log("STACK error", e2.message); }
            break; }
        }
        if (process.env.EVAL_SHOT) { await js(`(() => { const st = document.createElement("style"); st.textContent = "#gvSheetWrap{display:none!important}"; document.head.appendChild(st); })()`); await sleep(800); const img = await win.webContents.capturePage(); fs.writeFileSync(process.env.EVAL_SHOT, img.toPNG()); console.log("SHOT", process.env.EVAL_SHOT); }
        break;
      }
      const kn = await known();
      // EVAL_TRACE=1: log every assistant tool call and when it settles (diagnosis only).
      if (process.env.EVAL_TRACE) await js(`(() => { if (window.__trace) return; window.__trace = 1;
        for (const k of Object.keys(A_TOOLS)) { const f = A_TOOLS[k]; if (typeof f !== "function") continue;
          A_TOOLS[k] = function (...a) { const t = performance.now(); console.log("TOOL start " + k + " " + JSON.stringify(a[0] || {}).slice(0, 120));
            let r; try { r = f.apply(this, a); } catch (e) { console.log("TOOL throw " + k + " " + e); throw e; }
            Promise.resolve(r).then(() => console.log("TOOL end " + k + " " + Math.round(performance.now() - t) + "ms"), e => console.log("TOOL fail " + k + " " + e));
            console.log("TOOL sync " + k + " " + Math.round(performance.now() - t) + "ms"); return r; }; } })()`);
      const t0 = Date.now();
      let r;
      try {
        r = await js(`(async () => {
        const before = document.querySelectorAll("#gvaBody .gva-msg.gva-bot").length;
        await Promise.race([GVA.ask(${JSON.stringify(item.q)}), new Promise(r => setTimeout(r, 150000))]);
        const bots = [...document.querySelectorAll("#gvaBody .gva-msg.gva-bot:not(.gva-think)")];
        const last = bots[bots.length - 1];
        const body = last ? last.cloneNode(true) : null;
        let foot = "";
        if (body) body.querySelectorAll(".gva-src,.gva-did,.gva-fail,.gva-llm,.gva-fine,.gva-kitsrc").forEach(e => { foot += " | " + e.innerText; e.remove(); });
        return { n: bots.length - before, text: body ? body.innerText : "", foot, busy: GVA.busy, source: GVA.source || "" };
      })()`, 170000);
      } catch (e) {
        if (String(e && e.message) !== "HUNG") throw e;
        r = { n: 0, text: "[the page stopped responding: no answer within 170 s]", foot: "", busy: true, source: "" };
      }
      const ms = Date.now() - t0;
      const full = r.text + " " + r.foot;
      const checks = (item.need || []).map(re => ({ re: String(re), ok: re.test(full) }))
        .concat((item.not || []).map(re => ({ re: "NOT " + String(re), ok: !re.test(full) })));
      // Demo data must never be presented as measured: a reply naming a demo device must say SIMULATED.
      const demo = /de000000|A0D1|A0A1|A0B2|A0E1/i.test(full);
      if (demo) checks.push({ re: "demo named => SIMULATED", ok: /SIMULATED/.test(full) });
      const nums = numsIn(r.text.replace(new RegExp(item.q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g"), ""));
      const kq = kn.concat(numsIn(item.q));
      const untraced = nums.filter(x => !traced(x, kq));
      const res = {
        id: item.id, q: item.q, lang: item.lang || "en", kit: !!item.kit, ms,
        reply: r.text.trim(), footer: r.foot.trim(), source: r.source,
        correctness: checks.length ? checks.filter(c => c.ok).length / checks.length : 1,
        failed: checks.filter(c => !c.ok).map(c => c.re),
        grounded: nums.length ? (nums.length - untraced.length) / nums.length : 1,
        untraced, numbers: nums.length,
        sourced: /(Measured|Modelled|Modeled|Assumed|source|Open-Meteo|CAMS|Sentinel|OpenStreetMap|ERA5|field kit|engine|panel|SIMULATED|reasoning|planner|model)/i.test(r.foot + " " + r.text)
      };
      results.push(res);
      console.log(`${res.id} ${(res.ms / 1000).toFixed(1)}s  correct ${(res.correctness * 100).toFixed(0)}%  grounded ${(res.grounded * 100).toFixed(0)}%${untraced.length ? " untraced " + untraced.join(",") : ""}  ${res.failed.length ? "FAILED " + res.failed.join(" ; ") : ""}`);
      console.log("     " + res.reply.replace(/\s+/g, " ").slice(0, 300));
      if (r.busy && /stopped responding/.test(r.text)) { console.log("     (reloading the page)"); await setup(true); }
      } catch (e) {
        if (String(e && e.message) !== "HUNG") throw e;
        results.push({ id: item.id, q: item.q, lang: item.lang || "en", kit: !!item.kit, ms: 170000, reply: "[page hung before the question]",
          footer: "", source: "", correctness: 0, failed: ["page hung"], grounded: 1, untraced: [], numbers: 0, sourced: false });
        console.log(item.id + " HUNG before asking; reloading the page");
        try {
          const dbg = win.webContents.debugger; dbg.attach("1.3");
          const got = new Promise(r => dbg.on("message", (ev, m, p) => { if (m === "Debugger.paused") r(p); }));
          await dbg.sendCommand("Debugger.enable"); await dbg.sendCommand("Debugger.pause");
          const p = await Promise.race([got, sleep(20000).then(() => null)]);
          if (!p) console.log("STACK none (pause not delivered)");
          else for (const f of p.callFrames.slice(0, 25)) console.log("STACK", f.functionName || "(anon)", "line", f.location.lineNumber + 1, "col", f.location.columnNumber);
          try { dbg.detach(); } catch (e3) {}
        } catch (e2) { console.log("STACK error", e2.message); }
        await setup(true);
      }
    }
  } catch (e) {
    console.log("EVAL ERROR", e && e.stack || e);
  }
  const avg = (k, f) => { const a = results.filter(f || (() => true)); return a.length ? a.reduce((s, r) => s + r[k], 0) / a.length : null; };
  const med = (f) => { const a = results.filter(f || (() => true)).map(r => r.ms).sort((x, y) => x - y); return a.length ? a[Math.floor(a.length / 2)] : null; };
  const summary = {
    label: LABEL, page: PAGE, engine: ENGINE || "auto", at: new Date().toISOString(), n: results.length,
    correctness: avg("correctness"), grounded: avg("grounded"), sourced: avg("sourced"),
    median_ms: med(), kit: { correctness: avg("correctness", r => r.kit), grounded: avg("grounded", r => r.kit), median_ms: med(r => r.kit) },
    general: { correctness: avg("correctness", r => !r.kit), grounded: avg("grounded", r => !r.kit), median_ms: med(r => !r.kit) }
  };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify({ summary, results }, null, 2));
  console.log("\nSUMMARY", JSON.stringify(summary, null, 1));
  apiServer.close();
  app.exit(0);
});
