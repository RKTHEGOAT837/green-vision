// The phone assistant (src/assistant.js), run through the real Worker with an
// in-memory SQLite for D1 (as push.test.mjs does). Workers AI and Open-Meteo
// are stubbed: nothing leaves this machine, and the stub model can be made
// to invent a figure so the number check can be seen to catch it.
// Run from worker/:  node test/assistant.test.mjs
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import worker from "../src/index.js";
import { ungrounded, cpcbAQI, LIMITS, shortlist, geocode } from "../src/assistant.js";
import { SPECIES } from "../src/assistant-data.js";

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

// Stub model: answers with whatever `nextReplies` holds, and records prompts.
const nextReplies = [];
const prompts = [];
const AI = { run: async (model, input) => { prompts.push({ model, input }); return { response: nextReplies.length ? nextReplies.shift() : "" }; } };
const env = { DB, AI };

// Stub Open-Meteo.
const realFetch = globalThis.fetch;
const asked = [];
globalThis.fetch = async (url, init) => {
  const u = String(url);
  if (u.includes("open-meteo.com")) {
    asked.push(u);
    if (u.includes("geocoding-api")) return new Response(JSON.stringify({ results: [{ name: "Ahmedabad", admin1: "Gujarat", latitude: 23.026, longitude: 72.587 }] }));
    if (u.includes("air-quality-api")) return new Response(JSON.stringify({ current: { time: "2026-12-11T20:00", pm2_5: 72.4, pm10: 140.2, nitrogen_dioxide: 30, ozone: 40 } }));
    return new Response(JSON.stringify({
      current: { time: "2026-12-11T20:45", temperature_2m: 25.9, relative_humidity_2m: 58, apparent_temperature: 27.5, wind_speed_10m: 5.5, soil_temperature_0cm: 25.5, soil_moisture_3_to_9cm: 0.095 },
      daily: { temperature_2m_max: [29.1, 30.4, 31.2, 30, 29.5, 28.9, 29.8], temperature_2m_min: [15, 15.5, 16, 14.8, 15.2, 16.1, 15.9],
               precipitation_sum: [0, 0, 0, 0.2, 0, 0, 0], et0_fao_evapotranspiration: [3.1, 3.2, 3.3, 3, 3.1, 3, 3.2] } }));
  }
  return realFetch(url, init);
};

const BASE = "https://api.test";
const call = (path, { method = "GET", body, headers = {} } = {}) =>
  worker.fetch(new Request(BASE + path, { method, headers, body }), env).then(async r => ({ status: r.status, j: await r.json() }));
let fails = 0;
const check = (name, ok, extra) => { console.log((ok ? "PASS " : "FAIL ") + name + (ok ? "" : "  " + JSON.stringify(extra).slice(0, 600))); if (!ok) fails++; };
const auth = t => ({ "Content-Type": "application/json", Authorization: "Bearer " + t });
const ask = (b, tok = "tok-a") => call("/assistant/ask", { method: "POST", body: JSON.stringify(b), headers: auth(tok) });

sql.prepare("INSERT INTO kv (k, v) VALUES (?, ?)").run("sess:tok-a", JSON.stringify({ email: "owner@example.com", expires: Date.now() + 1e9 }));
sql.prepare("INSERT INTO kv (k, v) VALUES (?, ?)").run("sess:tok-c", JSON.stringify({ email: "busy@example.com", expires: Date.now() + 1e9 }));

// 0. Pure pieces.
check("data: 30 species, every one with a planting cost", SPECIES.length === 30 && SPECIES.every(s => s.sapling_inr > 0), SPECIES.length);
check("CPCB: PM2.5 72 drives a Moderate AQI of 140", (q => q.band === "Moderate" && q.driver === "PM2.5" && q.aqi === 140)(cpcbAQI({ pm25: 72.4, pm10: 140.2, no2: 30, o3: 40 })), cpcbAQI({ pm25: 72.4, pm10: 140.2 }));
check("number check: figures from the facts pass", ungrounded("Neem costs about 180 INR and needs 5,200 litres.", "Neem 180 INR; 5200 litres", "").length === 0);
check("number check: an invented figure is caught", ungrounded("Plant 667 trees.", "Neem 180 INR", "2 km median").join() === "667");
check("number check: list markers and question figures are fine", ungrounded("1. For the 2 km median, Neem.", "Neem", "2 km median").length === 0);

check("shortlist: a median gets only species whose row names medians", JSON.stringify(shortlist("Which trees for a 2 km road median?").names) === JSON.stringify(["Pongamia (Karanj)", "Amaltas", "Kachnar"]), shortlist("road median"));
check("shortlist: no aggressive roots on a street", !shortlist("trees along the road").names.some(n => /Peepal|Banyan/.test(n)), shortlist("trees along the road"));
check("shortlist: none for a question with no setting", shortlist("Is it too hot to plant now?") === null);
{ const seen = []; const g = await geocode(async u => { seen.push(decodeURIComponent(String(u).split("name=")[1])); return new Response(JSON.stringify(seen.length < 2 ? {} : { results: [{ name: "Vastrapur", admin1: "Gujarat", latitude: 23.04, longitude: 72.53 }] })); }, "Vastrapur, Ahmedabad");
  check("place search retries the parts of 'Vastrapur, Ahmedabad'", g && g.name === "Vastrapur, Gujarat" && seen[1] === "Vastrapur", { g, seen }); }

// 1. Gate.
let r = await call("/assistant/ask", { method: "POST", body: JSON.stringify({ question: "Which trees?" }) });
check("needs sign-in", r.status === 401, r);
r = await ask({ question: "Which trees?" });
check("needs an activated kit", r.status === 403 && r.j.needs_activation, r);
await call("/field/status", { headers: auth("tok-a") });   // creates the field tables
const code = (s, kit) => sql.prepare("INSERT INTO field_codes (hash, kit, created) VALUES (?, ?, ?)").run(createHash("sha256").update("gvkit:" + s).digest("hex"), kit, Date.now());
code("ABCD2345EFGH6789", "kit-001"); code("WXYZ2345EFGH6789", "kit-002");
check("kit activated", (await call("/field/activate", { method: "POST", body: JSON.stringify({ code: "ABCD2345EFGH6789" }), headers: auth("tok-a") })).status === 200);
check("second kit activated", (await call("/field/activate", { method: "POST", body: JSON.stringify({ code: "WXYZ2345EFGH6789" }), headers: auth("tok-c") })).status === 200);

// A real kit reading for the account.
sql.prepare("INSERT INTO field_devices (id, owner, hub, secret, created, last_seen) VALUES (?, ?, ?, ?, ?, ?)").run("d1", "owner@example.com", "hub-4f92a0", "s", Date.now(), Date.now());
const cols = sql.prepare("PRAGMA table_info(field_readings)").all().map(c => c.name);
const row = { device: "d1", dev: "tag-00a1b2", kind: "tag", seq: 1, measured_at: Date.now() - 3600e3, ts_src: "ntp", lat: 23.03, lon: 72.58, cal: 1, vbat_mv: 3900,
  raw_json: JSON.stringify({ soil_pct: [17, 24, 31], t_soil_c: 22.5 }), received_at: Date.now(), received: Date.now() };
const use = cols.filter(c => c in row);
sql.prepare("INSERT INTO field_readings (" + use.join(",") + ") VALUES (" + use.map(() => "?").join(",") + ")").run(...use.map(c => row[c]));

// 2. Bad input.
r = await ask({ question: "" });
check("empty question refused", r.status === 400, r);
r = await ask({ question: "x".repeat(700) });
check("over-long question refused", r.status === 400, r);

// 3. A grounded answer, with a typed place.
nextReplies.push("For a road median in Ahmedabad, Pongamia (Karanj) suits: the table lists it for avenue and road median, with low water need and high pollution tolerance. Amaltas also suits medians. The air now is CPCB Moderate. Confirm with the local Forest Department nursery.");
r = await ask({ question: "Which trees for a 2 km road median in Ahmedabad?", place: "Ahmedabad" });
check("answers", r.status === 200 && r.j.ok && /Pongamia/.test(r.j.reply), r);
check("names the model", r.j.written_by && /Llama 3.3 70B/.test(r.j.written_by), r.j.written_by);
check("names its sources", Array.isArray(r.j.sources) && r.j.sources.some(s => /Open-Meteo weather/.test(s.name)) && r.j.sources.some(s => /CPCB/.test(s.name)) && r.j.sources.some(s => /field kit/.test(s.name)) && r.j.sources.some(s => /species table/.test(s.name)), r.j.sources);
check("labels sources Measured / Modelled / Assumed", ["Measured", "Modelled", "Assumed"].every(k => r.j.sources.some(s => s.kind === k)), r.j.sources);
check("says the wording is AI-written", /AI-written by Llama/.test(r.j.ai_note || ""), r.j.ai_note);
check("geocoded the place", r.j.place && /Ahmedabad/.test(r.j.place.name), r.j.place);
const sys = prompts.at(-1).input.messages[0].content;
check("the median question carries the rules' shortlist", /SHORTLIST for a road median .*: Pongamia \(Karanj\), Amaltas, Kachnar/.test(prompts.at(-1).input.messages[0].content));
check("facts carry weather, CPCB air, the kit and species", /Weather now/.test(sys) && /CPCB National AQI \d+ \(Moderate\)/.test(sys) && /Sapling Tag A1B2 .*calibrated.*probe 1 17%/.test(sys) && /Neem \(Azadirachta indica\)/.test(sys), sys.slice(0, 900));
check("uses the named model", prompts.at(-1).model === "@cf/meta/llama-3.3-70b-instruct-fp8-fast", prompts.at(-1).model);

// 4. No place: falls back to the kit's location.
nextReplies.push("The next 7 days peak at 31.2 C, so planting is fine; probe 1 of your Sapling Tag reads 17%, so water it.");
r = await ask({ question: "Is this site too hot for planting now?" });
check("uses the kit's location when no place is given", r.status === 200 && r.j.place && /field kit/.test(r.j.place.name), r.j);
check("grounded reply passes", !r.j.grounded === true && /31.2/.test(r.j.reply), r.j);

// 5. An invented figure: retried once, then replaced by the facts.
nextReplies.push("Plant 667 Neem trees at 3 m spacing.", "Plant 667 trees.");
r = await ask({ question: "How many trees for a 2 km median?", place: "Ahmedabad" });
check("an invented figure is never shown", r.status === 200 && r.j.grounded === false && !/667/.test(r.j.reply) && /could not check/.test(r.j.reply) && /Weather now/.test(r.j.reply), r.j);
check("the retry named the bad figures", /not in FACTS: 667\./.test(prompts.at(-1).input.messages.at(-1).content), prompts.at(-1).input.messages.at(-1));
nextReplies.push("Plant 667 trees.", "Plant Neem along the median; the desktop design tools give the count.");
r = await ask({ question: "How many trees for a 2 km median?", place: "Ahmedabad" });
check("a corrected retry is shown", r.status === 200 && r.j.grounded !== false && /Neem/.test(r.j.reply), r.j);

// 6. Rate limit per account.
let last = null;
for (let i = 0; i < LIMITS.perMinute + 1; i++) { nextReplies.push("Neem suits."); last = await ask({ question: "Which tree?" }, "tok-c"); }
check("per-minute limit", last.status === 429, last);

// 7. No AI binding: a clear 503, not a crash.
const noAi = await worker.fetch(new Request(BASE + "/assistant/ask", { method: "POST", headers: auth("tok-a"), body: JSON.stringify({ question: "Which tree?" }) }), { DB });
check("without the AI binding: 503", noAi.status === 503, noAi.status);

console.log(fails ? fails + " FAILED" : "all passed");
process.exit(fails ? 1 : 0);
