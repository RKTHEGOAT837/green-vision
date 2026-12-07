#include "gv_convert.h"
#include <math.h>

namespace gv {

float soil_pct(uint16_t raw, uint16_t dry, uint16_t wet) {
  if (dry <= wet) return NAN;  // calibration is backwards or missing
  float p = 100.0f * ((float)dry - (float)raw) / ((float)dry - (float)wet);
  if (p < 0) p = 0;
  if (p > 100) p = 100;
  return p;
}

float dust_ugm3(float v_out, float v_zero) {
  if (isnan(v_out)) return NAN;
  float d = (v_out - v_zero) * 200.0f;
  return d < 0 ? 0 : d;
}

float wet_bulb_stull(float t, float rh) {
  if (isnan(t) || isnan(rh)) return NAN;
  return t * atanf(0.151977f * sqrtf(rh + 8.313659f)) + atanf(t + rh) - atanf(rh - 1.676331f) +
         0.00391838f * powf(rh, 1.5f) * atanf(0.023101f * rh) - 4.686035f;
}

float wbgt_outdoor(float ta, float rh, float tg) {
  float tw = wet_bulb_stull(ta, rh);
  if (isnan(tw) || isnan(tg)) return NAN;
  return 0.7f * tw + 0.2f * tg + 0.1f * ta;
}

float cone_index_kpa(float force_n) {
  if (isnan(force_n)) return NAN;
  float f = force_n < 0 ? 0 : force_n;
  return f / CONE_AREA_M2 / 1000.0f;
}

float load_newtons(int32_t counts, int32_t offset, float counts_per_gram) {
  if (counts_per_gram == 0 || isnan(counts_per_gram)) return NAN;
  float grams = (float)(counts - offset) / counts_per_gram;
  return grams / 1000.0f * 9.80665f;
}

uint16_t battery_mv(uint32_t adc_mv, float ratio) {
  float v = (float)adc_mv * ratio;
  if (v < 0) v = 0;
  if (v > 65535) v = 65535;
  return (uint16_t)(v + 0.5f);
}

}  // namespace gv
