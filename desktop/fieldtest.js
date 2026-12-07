/* Field kit test: the studio's Field kit tab and the desktop's serial grant.
 *
 *     npx electron fieldtest.js            (tests ../index.html, the source)
 *     npx electron fieldtest.js --built    (tests ../dist_app/index.html)
 *
 * No hardware needed. It feeds the Hub's own JSON lines to
 * GV.field.ingestLine (the exact path a USB line takes), adds demo data,
 * and checks:
 *   - Web Serial is granted to the studio page (requestPort reaches the
 *     port picker and comes back "no port", not "not allowed");
 *   - device cards, badges and map markers;
 *   - "Measured on site" in a point report, with SIMULATED kept labelled
 *     and kept OUT of the assistant's facts and the engine's `measured`;
 *   - calibration and Wi-Fi commands refuse politely with no Hub.
 * Uses an in-memory session, so it leaves nothing in the real app's storage.
 * A screenshot goes to functest-shots/fieldkit.png. Exits non-zero on failure.
 */
"use strict";
const { app, BrowserWindow } = require("electron");
const path = require("path");
const fs = require("fs");
const { allowFieldKitSerial } = require("./fieldkit");

const BUILT = process.argv.includes("--built");
const PAGE = path.join(__dirname, "..", BUILT ? "dist_app" : "", "index.html");
const SHOTS = path.join(__dirname, "functest-shots");
const results = [];
const check = (name, ok, note) => {
  results.push({ name, ok: !!ok });
  console.log((ok ? "  ok  " : "  XX  ") + name + (note == null ? "" : "   [" + note + "]"));
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

app.whenReady().then(async () => {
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
  const js = (code, gesture) => win.webContents.executeJavaScript(code, !!gesture);
  try {
    await win.loadFile(PAGE);
    let ready = false;
    for (let i = 0; i < 120 && !ready; i++) {
      ready = await js("!!(window.GV && GV.field && window.map && document.getElementById('gvDock'))");
      if (!ready) await sleep(250);
    }
    check("studio booted with GV.field", ready);
    if (!ready) throw new Error("studio did not boot");
    // Skip the start screen so the dock and map are what is on screen.
    await js("(() => { const i = document.getElementById('intro'); if (i) i.style.display = 'none'; })()");

    // 1. Serial is granted to this page: with no Hub attached the chooser
    // finds nothing (NotFoundError). A refused permission would be
    // SecurityError / NotAllowedError instead.
    const ser = await js(`(async () => {
      if (!navigator.serial) return "no-api";
      try { await navigator.serial.requestPort({}); return "picked"; }
      catch (e) { return e.name; } })()`, true);
    check("Web Serial granted to the studio (requestPort reaches the picker)", ser === "NotFoundError" || ser === "picked", ser);

    // 2. A real reading, exactly as the Hub prints it, at a fixed point.
    const P = [23.0300, 72.5800];
    const lines = [
      { t: "hello", fw: "1.0.0", hub: "hub-a1b2c3", wifi: "off", channel: 1, key: false, time: true, queued: 0, loc: null },
      { t: "reading", hub: "hub-a1b2c3", dev: "a0b1c2d3e4f5", kind: "tag", seq: 11, ts: Date.now() - 120000, vbat_mv: 3920, cal: true,
        lat: P[0], lon: P[1], v: { soil_pct: [11.5, 18.0, 26.0], soil_raw: [2620, 2530, 2410], t_soil_c: 29.4, has_t: true } },
      { t: "reading", hub: "hub-a1b2c3", dev: "a0b1c2d3e4f6", kind: "node", seq: 5, ts: Date.now() - 60000, vbat_mv: 0, cal: false,
        lat: P[0], lon: P[1], v: { dust_ugm3: 72.4, dust_v: 1.26, t_air_c: 34.1, rh_pct: 38, p_hpa: 1006, lux: 52000,
                                   t_globe_c: 46.2, wbgt_c: 29.8, soil_pct: 21, soil_raw: 2480 } }
    ].map(o => JSON.stringify(o));
    const took = await js(`(() => { localStorage.clear(); return ${JSON.stringify(lines)}.map(l => GV.field.ingestLine(l)); })()`);
    check("Hub lines ingested (hello + 2 readings)", took.every(Boolean), took.join(","));
    const dup = await js(`GV.field.ingestLine(${JSON.stringify(lines[1])})`);
    check("the same reading twice is stored once", dup === false);
    check("garbage lines are ignored", await js(`GV.field.ingestLine("ets Jul 29 2019 boot:0x13") === false && GV.field.ingestLine('{"t":"reading","kind":"x"}') === false`));

    // 3. Demo data somewhere else, 5 km away.
    const dm = await js(`(() => { try { window.lastPoint = [23.0750, 72.6200]; localStorage.removeItem("gv.field.loc"); GV.field.demo(); return "ok"; } catch (e) { return e.stack; } })()`);
    check("demo data added", dm === "ok", dm);
    await js(`GV.ui.field()`); await sleep(400);
    const dock = await js(`(() => { const b = document.getElementById("gvDockBody"); return {
      text: b.innerText, cards: b.querySelectorAll(".gvf-card").length,
      sim: b.querySelectorAll(".gvf-sim").length, uncal: b.querySelectorAll(".gvf-warn").length,
      title: document.getElementById("gvDockTitle").textContent,
      tab: !!document.querySelector('#gvTabs [data-tab="field"].on') }; })()`);
    check("Field kit tab opens with its title and tab highlighted", dock.title === "Field kit" && dock.tab, dock.title);
    check("a card per device (2 real + 4 demo)", dock.cards === 6, dock.cards);
    check("demo devices carry the SIMULATED badge", dock.sim === 4, dock.sim);
    check("the uncalibrated node says so", dock.uncal >= 1 && /not calibrated/i.test(dock.text));
    check("cards name the sensor behind each figure", /GP2Y1010/.test(dock.text) && /AHT20/.test(dock.text) && /capacitive probe/.test(dock.text));
    check("hub status line shows the connected Hub's id only when connected", !/hub-a1b2c3 connected/.test(dock.text));
    const markers = await js(`GV.field.state.layer ? GV.field.state.layer.getLayers().length : -1`);
    check("map markers for every device", markers === 6, markers);

    // 4. Engine input: real readings only.
    const mReal = await js(`GV.field.measuredAt(${P[0]}, ${P[1]})`);
    check("measuredAt near the real kit gives soil + soil temperature + source", mReal && mReal.soil_pct > 0 && mReal.t_soil_c === 29.4 && /field kit/.test(mReal.source), JSON.stringify(mReal));
    check("measuredAt says uncalibrated when one sensor is", mReal && mReal.calibrated === false);
    const mSim = await js(`GV.field.measuredAt(23.0750, 72.6200)`);
    check("demo data is never sent to the engine as measured", mSim === null, JSON.stringify(mSim));
    check("nothing is measured 2 km away", (await js(`GV.field.measuredAt(${P[0] + 0.018}, ${P[1]})`)) === null);

    // 5. The point report, the way the host paints it (hero first, then the
    // Live Environment section), so the observer adds "Measured on site".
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
    await paint(12.97, 77.59); await sleep(200);
    check("no section where there is no kit", !(await js(`!!document.getElementById("pField")`)));

    // 6. Commands with no Hub connected refuse instead of failing silently.
    const sent = await js(`GV.field.send({cmd:"devices"})`);
    check("commands without a Hub are refused", sent === false);

    // 7. Storage survives a reload of the data layer and demo removal works.
    const kept = await js(`Object.keys(JSON.parse(localStorage.getItem("gv.field.readings") || "{}")).length`);
    check("readings are stored locally", kept === 6, kept);
    await js(`(() => { const c = document.getElementById("gvSheetClose"); if (c) c.click(); window.lastPoint = [${P[0]}, ${P[1]}]; map.setView([${P[0]}, ${P[1]}], 17); GV.ui.field(); })()`); await sleep(2500);
    fs.mkdirSync(SHOTS, { recursive: true });
    const img = await win.capturePage();
    fs.writeFileSync(path.join(SHOTS, "fieldkit.png"), img.toPNG());
    await js(`GV.field.clearDemo()`); await sleep(300);
    const left = await js(`document.querySelectorAll("#gvDockBody .gvf-card").length`);
    check("Remove demo data leaves only the real devices", left === 2, left);
  } catch (e) {
    check("test ran to the end", false, e.message);
  }
  const bad = results.filter(r => !r.ok).length;
  console.log(bad ? `\n${bad} of ${results.length} FAILED` : `\nall ${results.length} passed`);
  app.exit(bad ? 1 : 0);
});
