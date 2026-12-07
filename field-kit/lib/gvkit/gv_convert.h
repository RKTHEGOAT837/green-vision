// Green Vision field kit: sensor maths. Pure functions, no Arduino, so every
// formula here is unit-tested on the PC (test/test_convert) before it ever
// runs on a board. Each formula names where it comes from.
#pragma once
#include <stdint.h>

namespace gv {

// Capacitive soil probe (v1.2 / v2.0): the raw ADC value FALLS as the soil
// gets wetter. Two-point calibration: `dry` = probe in air, `wet` = probe in
// water up to the line. Returns 0..100 %. This is a relative wetness index,
// not volumetric water content; the app labels it that way.
float soil_pct(uint16_t raw, uint16_t dry, uint16_t wet);

// Default dry/wet for an uncalibrated probe on the C3's 12-bit ADC at 3.3 V
// (typical bench values for v2.0 boards; flagged "default calibration").
static const uint16_t SOIL_DRY_DEFAULT = 2800;
static const uint16_t SOIL_WET_DEFAULT = 1300;

// Sharp GP2Y1010AU0F datasheet: sensitivity 0.5 V per 0.1 mg/m3, i.e.
// 1 V = 200 ug/m3 above the no-dust output voltage `v_zero` (typ. 0.9 V,
// 0-1.5 V spread between units). Clamped at 0. An estimate: the sensor sees
// all dust, not only PM2.5, and is not traceable to a reference monitor.
float dust_ugm3(float v_out, float v_zero);
static const float DUST_VZERO_DEFAULT = 0.9f;

// Wet-bulb temperature from air temperature (C) and relative humidity (%).
// Stull (2011), J. Appl. Meteor. Climatol. 50, 2267-2269. Valid for
// RH 5-99 %, T -20..50 C, within about 1 C.
float wet_bulb_stull(float t_c, float rh_pct);

// Outdoor WBGT (ISO 7243): 0.7 Tw + 0.2 Tg + 0.1 Ta. The kit's globe is a
// 40 mm black ball, not the standard 150 mm globe, so it reacts faster and
// reads a little low in full sun: the app labels the result an estimate.
float wbgt_outdoor(float t_air_c, float rh_pct, float t_globe_c);

// ASAE S313.3 cone penetrometer: cone index = force / cone base area.
// Base diameter 12.83 mm (the small cone used on 8 mm rod) -> 1.2928e-4 m2.
static const float CONE_AREA_M2 = 1.2928e-4f;
float cone_index_kpa(float force_n);

// HX711 counts -> newtons with a tare offset and a scale in counts per gram.
float load_newtons(int32_t counts, int32_t offset, float counts_per_gram);

// Battery voltage from an ADC millivolt reading behind a divider of `ratio`
// (2.0 for the 100k/100k divider on the Sapling Tags).
uint16_t battery_mv(uint32_t adc_mv, float ratio);

}  // namespace gv
