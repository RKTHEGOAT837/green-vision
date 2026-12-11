/* ---------- the phone app's planning assistant ----------

   POST /assistant/ask  { question, place?, lat?, lon?, lang? }
   for a signed-in account with an activated field kit.

   The desktop assistant runs a small model on the user's own computer
   (greenplan/reasoning/llm_assistant.py); a phone cannot, so this one runs
   on Cloudflare Workers AI through the Worker's `AI` binding. No API key
   exists anywhere: the binding is the credential, and it lives on the
   server.

   The rules are the desktop's, because they are what makes a language model
   acceptable in a planning tool at all:
     1. FACTS are assembled HERE, from sources we can name: Open-Meteo
        weather, soil and air quality for the place (air converted to the
        CPCB National AQI with CPCB's breakpoints, as the studio does), the
        account's own field-kit readings, and Green Vision's species and
        planting-cost tables (the engine's species table and the studio's
        TREE_ECON, generated into assistant-data.js).
     2. The model may state only figures that are in FACTS or the question.
        That is checked mechanically after it answers (numbersGrounded, a
        port of numbers_are_grounded): an answer with an invented figure is
        sent back once with the offending numbers named, and if it still
        invents, it is thrown away and the facts are shown instead.
     3. Species may only come from the table.
     4. Every reply carries its sources and the model that wrote it.

   Rate limited per account (hitLimit, the shop's KV limiter), because every
   question costs Workers AI allowance. */

import { SPECIES } from "./assistant-data.js";

export const MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
export const MODEL_NAME = "Llama 3.3 70B (Meta), on Cloudflare Workers AI";
export const LIMITS = { perMinute: 5, perDay: 30 };
const MAX_Q = 600;
const TIMEOUT_MS = 7000;

const LANGS = { en: "English", hi: "Hindi", gu: "Gujarati", mr: "Marathi", bn: "Bengali", ta: "Tamil", te: "Telugu", kn: "Kannada" };

/* ---------- CPCB National AQI (index.html cpcbAQI, CPCB Table 3.11) ---------- */
const CPCB_BANDS = [[0, 50, "Good"], [51, 100, "Satisfactory"], [101, 200, "Moderate"], [201, 300, "Poor"], [301, 400, "Very Poor"], [401, 500, "Severe"]];
const CPCB_BREAKS = {
  pm25: [[0, 30], [31, 60], [61, 90], [91, 120], [121, 250], [250, 500]],
  pm10: [[0, 50], [51, 100], [101, 250], [251, 350], [351, 430], [430, 1000]],
  no2:  [[0, 40], [41, 80], [81, 180], [181, 280], [281, 400], [400, 1000]],
  o3:   [[0, 50], [51, 100], [101, 168], [169, 208], [209, 748], [748, 1500]]
};
function cpcbSub(kind, c) {
  if (c == null || !isFinite(c) || c < 0) return null;
  const br = CPCB_BREAKS[kind];
  for (let i = 0; i < br.length; i++) {
    const [lo, hi] = br[i], [ilo, ihi] = CPCB_BANDS[i];
    if (c <= hi || i === br.length - 1) return Math.round(ilo + (hi > lo ? (c - lo) / (hi - lo) : 0) * (ihi - ilo));
  }
  return null;
}
export function cpcbAQI(r) {
  const subs = { "PM2.5": cpcbSub("pm25", r.pm25), "PM10": cpcbSub("pm10", r.pm10), "NO2": cpcbSub("no2", r.no2), "O3": cpcbSub("o3", r.o3) };
  let best = null, who = null;
  for (const k in subs) if (subs[k] != null && (best == null || subs[k] > best)) { best = subs[k]; who = k; }
  if (best == null) return null;
  const band = CPCB_BANDS.find(b => best >= b[0] && best <= b[1]) || CPCB_BANDS[5];
  return { aqi: best, band: band[2], driver: who };
}

/* ---------- the number check (llm_assistant.py numbers_are_grounded) ---------- */
const NUM = /\d[\d,]*(?:\.\d+)?/g;
function nums(text) {
  const out = new Set();
  for (const m of String(text || "").matchAll(NUM)) {
    const f = Number(m[0].replace(/,/g, ""));
    if (isFinite(f)) out.add(String(f));
  }
  return out;
}
/** The numbers in `reply` that are NOT in the facts or the question (empty = grounded).
    List markers ("1. ", "2) ") are not figures and are ignored. */
export function ungrounded(reply, facts, question) {
  const body = String(reply || "").replace(/^\s*\d+[.)]\s+/gm, "");
  const known = new Set([...nums(facts), ...nums(question)]);
  const loose = new Set(known);
  for (const k of known) {
    const f = Number(k);
    loose.add(String(Math.round(f)));
    loose.add(String(Math.round(f * 10) / 10));
    if (f >= 1000) { loose.add(String(f / 1000)); loose.add(String(Math.round(f / 100) / 10)); loose.add(String(f / 100000)); loose.add(String(Math.round(f / 10000) / 10)); }
  }
  return [...nums(body)].filter(n => !loose.has(n));
}

/* ---------- facts ---------- */
const r1 = x => (x == null || !isFinite(x) ? null : Math.round(x * 10) / 10);

async function getJSON(fetchFn, url) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), TIMEOUT_MS);
  try {
    const r = await fetchFn(url, { signal: ac.signal, headers: { "User-Agent": "GreenVision-Assistant" } });
    return r.ok ? await r.json() : null;
  } catch { return null; } finally { clearTimeout(t); }
}

/* Open-Meteo's place search takes one name, not "Vastrapur, Ahmedabad":
   try the whole text, then each comma-separated part, most specific first. */
export async function geocode(fetchFn, name) {
  const q = String(name || "").trim().slice(0, 80);
  if (!q) return null;
  const tries = [q, ...q.split(",").map(x => x.trim()).filter(Boolean)].filter((x, i, a) => a.indexOf(x) === i);
  for (const t of tries.slice(0, 4)) {
    const j = await getJSON(fetchFn, "https://geocoding-api.open-meteo.com/v1/search?count=1&language=en&format=json&countryCode=IN&name=" + encodeURIComponent(t));
    const g = j && j.results && j.results[0];
    if (g) return { name: [g.name, g.admin1].filter(Boolean).join(", "), lat: g.latitude, lon: g.longitude };
  }
  return null;
}

/** Open-Meteo weather, soil and air for a point: { lines, sources }. */
export async function placeFacts(fetchFn, lat, lon) {
  const ll = "latitude=" + lat.toFixed(4) + "&longitude=" + lon.toFixed(4);
  const [w, a] = await Promise.all([
    getJSON(fetchFn, "https://api.open-meteo.com/v1/forecast?" + ll +
      "&current=temperature_2m,relative_humidity_2m,apparent_temperature,wind_speed_10m,soil_temperature_0cm,soil_moisture_3_to_9cm" +
      "&daily=temperature_2m_max,temperature_2m_min,precipitation_sum,et0_fao_evapotranspiration&forecast_days=7&timezone=auto"),
    getJSON(fetchFn, "https://air-quality-api.open-meteo.com/v1/air-quality?" + ll + "&current=pm2_5,pm10,nitrogen_dioxide,ozone&timezone=auto")
  ]);
  const lines = [], sources = [];
  if (w && w.current) {
    const c = w.current, d = w.daily || {};
    lines.push("Weather now (" + String(c.time).replace("T", " ") + " local): temperature " + r1(c.temperature_2m) + " C, feels like " +
      r1(c.apparent_temperature) + " C, humidity " + Math.round(c.relative_humidity_2m) + "%, wind " + r1(c.wind_speed_10m) + " km/h");
    const mx = (d.temperature_2m_max || []).filter(isFinite), mn = (d.temperature_2m_min || []).filter(isFinite);
    const rain = (d.precipitation_sum || []).filter(isFinite), et0 = (d.et0_fao_evapotranspiration || []).filter(isFinite);
    if (mx.length) lines.push("Next 7 days: highest daytime temperature " + r1(Math.max(...mx)) + " C, lowest night temperature " + r1(Math.min(...mn)) +
      " C, total rain " + r1(rain.reduce((s, x) => s + x, 0)) + " mm, total evaporation demand (reference ET0) " + r1(et0.reduce((s, x) => s + x, 0)) + " mm");
    if (c.soil_moisture_3_to_9cm != null) lines.push("Soil water at 3-9 cm (model): " + Math.round(c.soil_moisture_3_to_9cm * 100) + "% by volume; soil surface temperature " + r1(c.soil_temperature_0cm) + " C");
    sources.push({ kind: "Modelled", name: "Open-Meteo weather and soil forecast (weather model, not a local measurement)", url: "https://open-meteo.com" });
  }
  if (a && a.current) {
    const c = a.current;
    const q = cpcbAQI({ pm25: c.pm2_5, pm10: c.pm10, no2: c.nitrogen_dioxide, o3: c.ozone });
    lines.push("Air now (model): PM2.5 " + r1(c.pm2_5) + " ug/m3, PM10 " + r1(c.pm10) + " ug/m3" +
      (q ? "; CPCB National AQI " + q.aqi + " (" + q.band + "), driven by " + q.driver + ". CPCB bands are defined on 24-hour averages; this is the current hourly value" : ""));
    sources.push({ kind: "Modelled", name: "Open-Meteo air quality (CAMS model), converted to the CPCB National AQI with CPCB's breakpoints", url: "https://open-meteo.com/en/docs/air-quality-api" });
  }
  return { lines, sources };
}

const short = dev => String(dev || "").slice(-4).toUpperCase();
const num = x => (x == null || x === "" || !isFinite(Number(x)) ? null : Number(x));
const KIND = { node: "Field Node", tag: "Sapling Tag", pen: "Penetrometer" };

/** The account's newest real reading per module from the last 48 h: { lines, sources, where }. */
export async function kitFacts(DB, email, now) {
  let rows = [];
  try {
    rows = (await DB.prepare(
      "SELECT r.dev, r.kind, r.measured_at, r.cal, r.lat, r.lon, r.raw_json FROM field_readings r JOIN field_devices d ON r.device = d.id " +
      "WHERE d.owner = ? AND r.measured_at > ? ORDER BY r.measured_at DESC LIMIT 400").bind(email, now - 48 * 3600e3).all()).results || [];
  } catch { rows = []; }
  const seen = new Set(), lines = [];
  let where = null;
  for (const r of rows) {
    if (seen.has(r.dev) || lines.length >= 8) continue;
    seen.add(r.dev);
    let v = {}; try { v = JSON.parse(r.raw_json) || {}; } catch {}
    if (!where && num(r.lat) && num(r.lon)) where = { lat: Number(r.lat), lon: Number(r.lon) };
    const parts = [];
    const add = (label, x, unit) => { if (x != null) parts.push(label + " " + r1(x) + unit); };
    if (r.kind === "node") {
      add("dust (estimate, all dust not only PM2.5)", num(v.dust_ugm3), " ug/m3");
      add("air temperature", num(v.t_air_c), " C");
      add("humidity", num(v.rh_pct), "%");
      add("WBGT heat stress (estimate)", num(v.wbgt_c), " C");
      add("soil wetness (capacitive probe, 0 = dry air, 100 = water)", num(v.soil_pct), "%");
    } else if (r.kind === "tag") {
      (Array.isArray(v.soil_pct) ? v.soil_pct : []).forEach((x, i) => add("soil wetness probe " + (i + 1), num(x), "%"));
      add("soil temperature", num(v.t_soil_c), " C");
    } else if (r.kind === "pen") {
      add("peak cone index (soil compaction)", num(v.peak_ci_kpa), " kPa");
    }
    if (!parts.length) continue;
    const when = new Date(r.measured_at).toISOString().slice(0, 16).replace("T", " ") + " UTC";
    lines.push("Your field kit, " + (KIND[r.kind] || "module") + " " + short(r.dev) + " at " + when + " (" + (r.cal ? "calibrated" : "uncalibrated") + "): " + parts.join(", "));
  }
  return { lines, where, sources: lines.length ? [{ kind: "Measured", name: "Your Green Vision field kit (" + lines.length + " module" + (lines.length === 1 ? "" : "s") + ", newest reading per module, last 48 hours)" }] : [] };
}

/* The species shortlist is chosen HERE, by rules, not by the model (the
   desktop's rule: the matcher picks, the model only explains). The setting
   comes from the question's words; a species qualifies when its table
   `context` names that setting, and anything whose row warns about
   aggressive roots is dropped for streets, medians and pavements. Ranked:
   high pollution tolerance, then low water need, then native. */
const SETTINGS = [
  { name: "road median", ask: /\bmedian|divider|central verge/i, ctx: /median/i, street: true },
  { name: "narrow verge or pavement", ask: /\bnarrow|pavement|footpath|sidewalk|verge/i, ctx: /narrow|compact|verge/i, street: true },
  { name: "avenue or roadside", ask: /\bavenue|road ?side|street|road\b|highway/i, ctx: /avenue|street/i, street: true },
  { name: "park", ask: /\bpark|garden|open ground/i, ctx: /park|open ground/i },
  { name: "school, hospital or office campus", ask: /\bcampus|school|college|hospital|office|institution/i, ctx: /campus|institution/i },
  { name: "lake or river edge", ask: /\blake|river|pond|water ?front|bank/i, ctx: /lake|river/i },
  { name: "boundary screen", ask: /\bboundary|screen|wall|fence/i, ctx: /boundary|screen/i, street: true }
];
const RANK = { high: 0, medium: 1, low: 2 };        // pollution tolerance: high first
const WATER = { low: 0, medium: 1, high: 2 };       // water need: low first
export function shortlist(question) {
  const set = SETTINGS.find(s => s.ask.test(question));
  if (!set) return null;
  const rows = SPECIES.filter(s => set.ctx.test(s.context) && !(set.street && /aggressive/i.test(s.context)))
    .sort((a, b) => (RANK[a.pollution_tolerance] - RANK[b.pollution_tolerance]) || (WATER[a.water_need] - WATER[b.water_need]) ||
      ((a.native_status === "native" ? 0 : 1) - (b.native_status === "native" ? 0 : 1)));
  return rows.length ? { setting: set.name, names: rows.slice(0, 6).map(s => s.common) } : null;
}

function speciesLines() {
  return SPECIES.map(s => s.common + " (" + s.botanical + "): " + s.native_status + "; canopy " + s.canopy + "; pollution tolerance " + s.pollution_tolerance +
    "; water need " + s.water_need + "; suits " + s.context + "; soil pH " + s.soil_ph + ", texture " + s.soil_texture.replace(/\|/g, " or ") +
    "; salt tolerance " + s.salinity_tolerance +
    (s.sapling_inr != null ? "; 6-8 ft nursery sapling about " + s.sapling_inr + " INR; establishment water about " + s.water_l_yr + " litres a year for the first 3 years; about " + s.years_to_canopy + " years to most of its canopy" : ""));
}

const SYSTEM = (language, facts) =>
  "You are the planning assistant in the Green Vision phone app, helping city planners in India decide where and what to plant. " +
  "Answer the planner's question using the FACTS below.\n" +
  "RULES, all of them absolute:\n" +
  "1. Use ONLY figures that appear in FACTS or in the question. Never state any other number: no counts, totals, spacings, percentages, dates or costs you worked out or remember. " +
  "Do no arithmetic. If a count, spacing or total would help, say that the Green Vision desktop app's design tools work it out.\n" +
  "2. When FACTS has a SHORTLIST, recommend ONLY the species on it, best first. Otherwise recommend only from the SPECIES list. Use the name as written, and give the reason from its row (water need, pollution tolerance, canopy); quote where it suits exactly as its row says, never claim a setting its row does not name.\n" +
  "3. Never judge the air yourself. Quote the CPCB band in FACTS and add nothing to it.\n" +
  "4. Model figures (weather, soil, air) are estimates for the area, not measurements on the site. Say so when you use them. Field-kit readings are measurements; say which module and whether it is calibrated.\n" +
  "5. If FACTS cannot answer the question, say so in one sentence and say what the planner could measure or open in the Green Vision desktop app instead.\n" +
  "6. Species traits and costs are Green Vision's indicative planning figures, not verified for this site: tell the planner to confirm with the local Forest Department nursery before buying.\n" +
  "7. At most 130 words. Plain text, short paragraphs or lines starting with '- '. No headings, no bold, no numbered lists.\n" +
  "8. Reply in " + language + ".\n\nFACTS\n" + facts;

function aiText(out) {
  if (!out) return "";
  if (typeof out === "string") return out;
  return String(out.response ?? out.result?.response ?? "").trim();
}

/** The route. Returns a Response (via json). */
export async function assistantRoute({ DB, AI, method, body, email, kitOk, json, hitLimit, fetchFn = fetch, now = Date.now() }) {
  if (method !== "POST") return json(405, { error: "POST a question" });
  if (!kitOk) return json(403, { error: "activate the field kit on this account first", needs_activation: true });
  const question = String((body && body.question) || "").replace(/\s+/g, " ").trim();
  if (question.length < 3) return json(400, { error: "ask a question" });
  if (question.length > MAX_Q) return json(400, { error: "that question is too long (" + MAX_Q + " characters at most)" });
  if (!AI || typeof AI.run !== "function") return json(503, { error: "the assistant is not switched on on this server yet" });

  if (await hitLimit("ai-min:" + email, 60e3, LIMITS.perMinute)) return json(429, { error: "a few seconds between questions, please" });
  if (await hitLimit("ai-day:" + email, 86400e3, LIMITS.perDay)) return json(429, { error: "that is today's " + LIMITS.perDay + " questions for this account; the assistant is back tomorrow" });

  const lang = LANGS[body.lang] ? body.lang : "en";
  const kit = await kitFacts(DB, email, now);

  // Where: a typed place first, then coordinates from the phone, then the kit.
  let place = null;
  if (body.place) place = await geocode(fetchFn, body.place);
  if (!place && num(body.lat) != null && num(body.lon) != null && Math.abs(body.lat) <= 90 && Math.abs(body.lon) <= 180)
    place = { name: String(body.place_label || "the phone's location").slice(0, 80), lat: Number(body.lat), lon: Number(body.lon) };
  if (!place && kit.where) place = { name: "your field kit's location", ...kit.where };

  const pf = place ? await placeFacts(fetchFn, place.lat, place.lon) : { lines: [], sources: [] };
  const today = new Date(now).toISOString().slice(0, 10);
  const pick = shortlist(question);
  const facts = [
    "Today: " + today,
    place ? "Place: " + place.name + " (" + place.lat.toFixed(3) + ", " + place.lon.toFixed(3) + ")" : "Place: not given",
    ...pf.lines,
    ...kit.lines,
    "Planning cost assumption: Green Vision's default all-in cost per tree (sapling, pit, guard and establishment) is 250 INR; it is an assumption, not a tender rate",
    ...(pick ? ["SHORTLIST for a " + pick.setting + " (chosen by Green Vision's rules from the table, not by the AI; best first): " + pick.names.join(", ")] : []),
    "SPECIES (Green Vision's species table; indicative, to be confirmed with the local Forest Department nursery):",
    ...speciesLines()
  ].join("\n");

  const sources = [...pf.sources, ...kit.sources,
    { kind: "Assumed", name: "Green Vision species table (engine) and planting costs (studio TREE_ECON, 250 INR all-in per tree): indicative planning figures, not site-verified" }];

  const system = SYSTEM(LANGS[lang], facts);
  let reply = "", bad = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    const messages = [{ role: "system", content: system }, { role: "user", content: question }];
    if (attempt === 1) messages.push({ role: "assistant", content: reply },
      { role: "user", content: "Your answer used figures that are not in FACTS: " + bad.join(", ") + ". Rewrite it without them, keeping only figures from FACTS or my question." });
    let out = null;
    try { out = await AI.run(MODEL, { messages, max_tokens: 450, temperature: 0.2 }); } catch (e) { out = null; }
    reply = aiText(out).replace(/\*\*/g, "").replace(/^#+\s*/gm, "").trim();
    if (!reply) break;
    bad = ungrounded(reply, facts, question);
    if (!bad.length) {
      return json(200, { ok: true, reply, written_by: MODEL_NAME, model: MODEL, sources, place,
        ai_note: "AI-written by " + MODEL_NAME + ": the wording is the model's, the figures are from the sources below; not a measured answer.",
        checked: "Every figure in this answer was checked against the facts it was given." });
    }
  }
  // No grounded answer: say so, and show what is known instead.
  const known = [...pf.lines, ...kit.lines];
  return json(200, { ok: true, grounded: false, written_by: "Green Vision (facts only, no AI wording)", model: null, sources, place,
    reply: (reply ? "The AI answer used figures I could not check, so it is not shown. " : "The AI model did not answer just now. ") +
      (known.length ? "What I know for " + (place ? place.name : "this place") + ":\n- " + known.join("\n- ")
                    : "Add a place to your question (or allow location) so I can look up the weather, soil and air there.") });
}
