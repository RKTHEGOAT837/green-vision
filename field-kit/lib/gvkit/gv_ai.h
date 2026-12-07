// On-Hub analytics: classification, short-term prediction, anomaly and
// sensor-fault detection, run on the Hub's ESP32 for every reading.
//
// Pure C++ (no Arduino), so it can be unit-tested on a PC. Nothing here is a
// pre-trained model: every method learns from this site's own readings as
// they arrive (online statistics), or applies a published scale. Each output
// says which, so the app can label it honestly:
//   - air band      CPCB PM2.5 breakpoints applied to the dust ESTIMATE
//   - dust unusual  this site's own learned baseline (EWMA mean/variance, z > 3)
//   - WBGT +1 h     Holt linear exponential smoothing (level + trend)
//   - water in X h  least-squares line through the last hours of soil wetness
//   - battery days  least-squares line through the battery voltage
//   - push quality  stone/root strike and hard-layer position from the force profile
//   - faults        stuck, disconnected or physically impossible sensor values
#pragma once
#include <math.h>
#include <stdint.h>

namespace gvai {

// ---------------------------------------------------------------- building blocks
// Exponentially weighted mean and variance (West's incremental form).
struct Ewma {
  float m = NAN, v = 0; uint16_t n = 0;
  void add(float x, float alpha);
  // z-score of x against what has been seen; NAN until there is a baseline.
  float z(float x, uint16_t warmup) const;
};

// Holt's linear exponential smoothing on an irregular time axis (hours).
struct Holt {
  float level = NAN, trend = 0, lastT = NAN; uint16_t n = 0;
  void add(float t_h, float x, float a = 0.5f, float b = 0.3f);
  float forecast(float ahead_h) const;   // NAN until 3 points
};

// Least-squares line through the last N points, sampled no closer than
// minGap_h apart so a 5-minute sensor and a 15-minute one cover similar time.
struct Trend {
  static const int N = 20;
  float t[N], y[N]; uint8_t n = 0, head = 0;
  void reset() { n = 0; head = 0; }
  bool add(float t_h, float v, float minGap_h);   // false if skipped (too soon)
  // slope per hour, R^2 of the fit, newest value, time span covered (h)
  bool fit(float& slope, float& r2, float& last, float& span_h) const;
};

// The same value again and again: a frozen or disconnected sensor.
struct Stuck {
  float last = NAN; uint8_t same = 0;
  void add(float x) { if (!isnan(x) && !isnan(last) && fabsf(x - last) < 1e-4f) { if (same < 255) same++; } else same = 0; last = x; }
  bool stuck(uint8_t limit = 12) const { return same >= limit; }
};

// ---------------------------------------------------------------- faults (bitmask)
enum : uint16_t {
  F_DUST_STUCK = 1 << 0, F_TEMP_STUCK = 1 << 1, F_SOIL_OPEN = 1 << 2, F_SOIL_STUCK = 1 << 3,
  F_IMPOSSIBLE = 1 << 4, F_GLOBE_ODD = 1 << 5, F_BATT_FALLING_FAST = 1 << 6
};

// ---------------------------------------------------------------- Field Node
struct NodeState { Ewma dust; Holt wbgt; Trend soil, vbat; Stuck sDust, sTemp, sSoil; float prevSoil = NAN; };
struct NodeOut {
  const char* air_band;      // CPCB PM2.5 band name, from the dust estimate
  float dust_z;              // vs this site's baseline; NAN while learning
  bool dust_unusual;
  float wbgt_1h;             // forecast; NAN while learning
  const char* heat_now;      // low | caution | high | extreme
  const char* heat_1h;
  float soil_rate_h;         // % per hour; NAN if no clear trend
  float water_in_h;          // hours until soil < 20 %; NAN if not drying
  float batt_days;           // NAN if not measurable
  uint16_t faults;
};
NodeOut node(NodeState& s, float t_h, float dust, float tAir, float rh, float tGlobe, float wbgt,
             float soil, uint16_t vbat_mv);

// ---------------------------------------------------------------- Sapling Tag
struct TagState { Trend soil[3], vbat; Stuck st[3]; float prev[3] = {NAN, NAN, NAN}; };
struct TagOut {
  float rate_h[3];           // % per hour per probe
  float water_in_h;          // soonest probe to reach 20 %; NAN if none drying
  int8_t driest;             // probe index, -1 if none
  const char* need;          // ok | soon (<12 h) | now (< 20 % already)
  float batt_days;
  uint16_t faults;
};
TagOut tag(TagState& s, float t_h, const float soil[3], const uint16_t raw[3], float tSoil, uint16_t vbat_mv);

// ---------------------------------------------------------------- Penetrometer
struct PenOut {
  const char* compaction;    // loose | firm | root-limiting | severe
  bool stone;                // a sudden spike and drop: stone or root, push again nearby
  float layer_frac;          // where the force rose fastest, 0 = surface .. 1 = deepest; NAN if none
  bool valid;                // enough samples for a real push
};
PenOut pen(const int16_t* force_dn, int n, float peak_kpa);

// ---------------------------------------------------------------- scales used
const char* airBand(float pm);        // CPCB National AQI PM2.5 (24 h) breakpoints
const char* heatBand(float wbgt);     // WBGT work/rest guidance bands

}  // namespace gvai
