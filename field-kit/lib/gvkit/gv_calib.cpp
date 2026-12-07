#ifdef ARDUINO
#include "gv_calib.h"
#include "gv_convert.h"
#include <Preferences.h>

namespace gv {

void calib_load(Calib& c) {
  Preferences p;
  p.begin("gvcal", true);
  for (int i = 0; i < 3; i++) {
    char k[8];
    snprintf(k, sizeof k, "d%d", i); c.soil_dry[i] = p.getUShort(k, SOIL_DRY_DEFAULT);
    snprintf(k, sizeof k, "w%d", i); c.soil_wet[i] = p.getUShort(k, SOIL_WET_DEFAULT);
    snprintf(k, sizeof k, "s%d", i); c.soil_set[i] = p.getUChar(k, 0) == 3;  // bit0 dry, bit1 wet
  }
  c.dust_vzero = p.getFloat("dz", DUST_VZERO_DEFAULT);
  c.dust_set = p.getBool("dzs", false);
  c.pen_offset = p.getInt("po", 0);
  c.pen_counts_per_g = p.getFloat("ps", 0.0f);
  c.pen_set = p.getBool("pss", false);
  p.end();
}

void calib_save(const Calib& c) {
  Preferences p;
  p.begin("gvcal", false);
  for (int i = 0; i < 3; i++) {
    char k[8];
    snprintf(k, sizeof k, "d%d", i); p.putUShort(k, c.soil_dry[i]);
    snprintf(k, sizeof k, "w%d", i); p.putUShort(k, c.soil_wet[i]);
  }
  p.putFloat("dz", c.dust_vzero); p.putBool("dzs", c.dust_set);
  p.putInt("po", c.pen_offset); p.putFloat("ps", c.pen_counts_per_g); p.putBool("pss", c.pen_set);
  p.end();
}

// Marks which half (dry = bit 0, wet = bit 1) of a probe's calibration exists.
void calib_mark_soil(int probe, int bit) {
  Preferences p; p.begin("gvcal", false);
  char k[8]; snprintf(k, sizeof k, "s%d", probe);
  p.putUChar(k, p.getUChar(k, 0) | (1 << bit));
  p.end();
}

void calib_reset() {
  Preferences p; p.begin("gvcal", false); p.clear(); p.end();
}

}  // namespace gv
#endif
