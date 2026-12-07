#include "gv_ai.h"

namespace gvai {

// ---------------------------------------------------------------- building blocks
void Ewma::add(float x, float alpha) {
  if (isnan(x)) return;
  if (isnan(m)) { m = x; v = 0; n = 1; return; }
  float d = x - m;
  m += alpha * d;
  v = (1 - alpha) * (v + alpha * d * d);
  if (n < 65535) n++;
}
float Ewma::z(float x, uint16_t warmup) const {
  if (isnan(x) || isnan(m) || n < warmup) return NAN;
  float sd = sqrtf(v);
  if (sd < 1e-3f) sd = 1e-3f;
  return (x - m) / sd;
}

void Holt::add(float t_h, float x, float a, float b) {
  if (isnan(x)) return;
  if (isnan(level) || isnan(lastT) || t_h <= lastT) { level = x; trend = 0; lastT = t_h; n = 1; return; }
  float dt = t_h - lastT;
  if (dt > 6) { level = x; trend = 0; lastT = t_h; n = 1; return; }   // long gap: start again
  float pred = level + trend * dt;
  float nl = a * x + (1 - a) * pred;
  float nt = b * (nl - level) / dt + (1 - b) * trend;                  // trend per hour
  level = nl; trend = nt; lastT = t_h;
  if (n < 65535) n++;
}
float Holt::forecast(float ahead_h) const {
  if (n < 3 || isnan(level)) return NAN;
  return level + trend * ahead_h;
}

bool Trend::add(float t_h, float v, float minGap_h) {
  if (isnan(v)) return false;
  if (n) {
    int lastI = (head + N - 1) % N;
    if (t_h < t[lastI]) reset();                      // clock went backwards (reboot)
    else if (t_h - t[lastI] < minGap_h) { y[lastI] = v; return false; }   // keep the newest value
  }
  t[head] = t_h; y[head] = v;
  head = (head + 1) % N;
  if (n < N) n++;
  return true;
}
bool Trend::fit(float& slope, float& r2, float& last, float& span_h) const {
  if (n < 4) return false;
  double st = 0, sy = 0;
  int first = (head + N - n) % N;
  for (int k = 0; k < n; k++) { int i = (first + k) % N; st += t[i]; sy += y[i]; }
  double mt = st / n, my = sy / n, stt = 0, sty = 0, syy = 0;
  for (int k = 0; k < n; k++) {
    int i = (first + k) % N;
    double dt = t[i] - mt, dy = y[i] - my;
    stt += dt * dt; sty += dt * dy; syy += dy * dy;
  }
  if (stt < 1e-6) return false;
  slope = (float)(sty / stt);
  r2 = syy < 1e-9 ? 0.0f : (float)((sty * sty) / (stt * syy));
  last = y[(head + N - 1) % N];
  span_h = t[(head + N - 1) % N] - t[first];
  return true;
}

// ---------------------------------------------------------------- scales
const char* airBand(float pm) {
  if (isnan(pm)) return "unknown";
  if (pm <= 30) return "good";
  if (pm <= 60) return "satisfactory";
  if (pm <= 90) return "moderate";
  if (pm <= 120) return "poor";
  if (pm <= 250) return "very poor";
  return "severe";
}
const char* heatBand(float w) {
  if (isnan(w)) return "unknown";
  if (w < 28) return "low";
  if (w < 31) return "caution";
  if (w < 33) return "high";
  return "extreme";
}

// Hours until a falling series reaches `floor`, if the fall is real.
static float hoursTo(const Trend& tr, float floor, float* rateOut) {
  float slope, r2, last, span;
  if (rateOut) *rateOut = NAN;
  if (!tr.fit(slope, r2, last, span) || span < 1.0f) return NAN;
  if (rateOut && r2 >= 0.4f) *rateOut = slope;
  if (slope >= -0.05f || r2 < 0.5f) return NAN;
  if (last <= floor) return 0;
  float h = (last - floor) / -slope;
  return h > 240 ? NAN : h;      // more than 10 days ahead is not a forecast worth showing
}
static float battDays(Trend& tr, float t_h, uint16_t mv, uint16_t* faults) {
  if (!mv) return NAN;
  tr.add(t_h, (float)mv, 1.0f);   // one point an hour: about a day of history
  float slope, r2, last, span;
  if (!tr.fit(slope, r2, last, span) || span < 6 || slope >= -0.5f || r2 < 0.3f) return NAN;
  if (slope < -15 && faults) *faults |= F_BATT_FALLING_FAST;   // > 15 mV/h: solar or cell problem
  float d = (last - 3400.0f) / -slope / 24.0f;
  return d < 0 ? 0 : (d > 60 ? NAN : d);
}

// ---------------------------------------------------------------- Field Node
NodeOut node(NodeState& s, float t_h, float dust, float tAir, float rh, float tGlobe, float wbgt,
             float soil, uint16_t vbat) {
  NodeOut o{};
  o.faults = 0;
  // Faults first: a stuck or impossible value must not train the baselines.
  s.sDust.add(dust); s.sTemp.add(tAir); s.sSoil.add(soil);
  if (s.sDust.stuck(24)) o.faults |= F_DUST_STUCK;         // 2 h of an identical dust figure
  if (s.sTemp.stuck(24)) o.faults |= F_TEMP_STUCK;
  if (s.sSoil.stuck(36)) o.faults |= F_SOIL_STUCK;
  bool bad = (!isnan(rh) && (rh < 0 || rh > 100.5f)) || (!isnan(tAir) && (tAir < -20 || tAir > 60)) ||
             (!isnan(dust) && dust < 0);
  if (bad) o.faults |= F_IMPOSSIBLE;
  // A black globe in daylight is never far below the air: a probe out of the globe.
  if (!isnan(tGlobe) && !isnan(tAir) && tGlobe < tAir - 4) o.faults |= F_GLOBE_ODD;

  // Classification: the CPCB band of the dust estimate.
  o.air_band = airBand(dust);
  // Anomaly: against this site's own learned level (about a day's memory at 5 min).
  o.dust_z = s.dust.z(dust, 24);
  o.dust_unusual = !isnan(o.dust_z) && o.dust_z > 3 && dust > 30;
  if (!bad && !(o.faults & F_DUST_STUCK)) s.dust.add(dust, 0.01f);

  // Prediction: heat stress an hour ahead.
  if (!bad) s.wbgt.add(t_h, wbgt);
  o.wbgt_1h = s.wbgt.forecast(1.0f);
  o.heat_now = heatBand(wbgt);
  o.heat_1h = heatBand(o.wbgt_1h);

  // Prediction: when the soil at the Node reaches 20 %. A jump up is watering
  // or rain: the old trend no longer applies.
  if (!isnan(soil) && !isnan(s.prevSoil) && soil - s.prevSoil > 8) s.soil.reset();
  if (!isnan(soil)) s.prevSoil = soil;
  s.soil.add(t_h, soil, 0.25f);
  o.water_in_h = hoursTo(s.soil, 20.0f, &o.soil_rate_h);
  o.batt_days = battDays(s.vbat, t_h, vbat, &o.faults);
  return o;
}

// ---------------------------------------------------------------- Sapling Tag
TagOut tag(TagState& s, float t_h, const float soil[3], const uint16_t raw[3], float tSoil, uint16_t vbat) {
  TagOut o{};
  o.faults = 0; o.driest = -1; o.water_in_h = NAN;
  float minNow = NAN; int minIdx = -1;
  for (int i = 0; i < 3; i++) {
    o.rate_h[i] = NAN;
    float v = soil[i];
    // A probe reading the ADC rail is unplugged or shorted.
    if (raw[i] == 0 || raw[i] >= 4090) { o.faults |= F_SOIL_OPEN; continue; }
    s.st[i].add(v);
    if (s.st[i].stuck(24)) o.faults |= F_SOIL_STUCK;     // 6 h without the slightest change
    if (isnan(v)) continue;
    if (!isnan(s.prev[i]) && v - s.prev[i] > 8) s.soil[i].reset();   // watered or rained
    s.prev[i] = v;
    s.soil[i].add(t_h, v, 0.25f);
    float h = hoursTo(s.soil[i], 20.0f, &o.rate_h[i]);
    if (!isnan(h) && (isnan(o.water_in_h) || h < o.water_in_h)) { o.water_in_h = h; o.driest = i; }
    if (isnan(minNow) || v < minNow) { minNow = v; minIdx = i; }
  }
  if (o.driest < 0) o.driest = (int8_t)minIdx;
  if (!isnan(tSoil) && (tSoil < -10 || tSoil > 70)) o.faults |= F_IMPOSSIBLE;
  o.need = (!isnan(minNow) && minNow < 20) ? "now" : (!isnan(o.water_in_h) && o.water_in_h < 12) ? "soon" : "ok";
  o.batt_days = battDays(s.vbat, t_h, vbat, &o.faults);
  return o;
}

// ---------------------------------------------------------------- Penetrometer
PenOut pen(const int16_t* f, int n, float peak) {
  PenOut o{};
  o.layer_frac = NAN;
  o.valid = n >= 8;
  o.compaction = isnan(peak) ? "unknown" : peak < 1000 ? "loose" : peak < 2000 ? "firm"
               : peak < 3000 ? "root-limiting" : "severe";
  if (!o.valid) return o;
  // Stone or root: force at least 2.5x the recent median and over 200 N,
  // then falling by 40 % within three samples. Soil layers rise and stay up.
  for (int i = 5; i < n - 1 && !o.stone; i++) {
    int16_t w[5];
    for (int k = 0; k < 5; k++) w[k] = f[i - 5 + k];
    for (int a = 0; a < 5; a++) for (int b = a + 1; b < 5; b++) if (w[b] < w[a]) { int16_t t = w[a]; w[a] = w[b]; w[b] = t; }
    float med = w[2], x = f[i];
    if (x > 2000 && x > 2.5f * (med < 40 ? 40 : med)) {
      for (int j = i + 1; j <= i + 3 && j < n; j++) if (f[j] < 0.6f * x) { o.stone = true; break; }
    }
  }
  // Hard layer: where a 5-sample running mean rises fastest, if it then stays up.
  float best = 0; int at = -1;
  for (int i = 5; i + 5 <= n; i++) {
    float a = 0, b = 0;
    for (int k = 0; k < 5; k++) { a += f[i - 5 + k]; b += f[i + k]; }
    float rise = (b - a) / 5.0f;
    if (rise > best) { best = rise; at = i; }
  }
  if (at > 0 && best > 300) {      // > 30 N step between neighbouring windows
    float after = 0; int m = 0;
    for (int k = at; k < n; k++) { after += f[k]; m++; }
    float before = 0;
    for (int k = 0; k < at; k++) before += f[k];
    if (m && at && after / m > 1.3f * (before / at)) o.layer_frac = (float)at / (float)(n - 1);
  }
  return o;
}

}  // namespace gvai
