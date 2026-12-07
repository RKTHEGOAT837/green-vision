// Green Vision field kit: per-device calibration kept in NVS (flash), so it
// survives deep sleep, power loss and firmware updates. Values are set from
// the app's calibration wizard; the Hub relays each step inside an ACK.
#pragma once
#ifdef ARDUINO
#include <Arduino.h>

namespace gv {

struct Calib {
  uint16_t soil_dry[3];
  uint16_t soil_wet[3];
  bool soil_set[3];       // true once both dry and wet were stored for that probe
  float dust_vzero;
  bool dust_set;
  int32_t pen_offset;
  float pen_counts_per_g;
  bool pen_set;
};

void calib_load(Calib& c);
void calib_save(const Calib& c);
void calib_reset();
void calib_mark_soil(int probe, int bit);   // bit 0 = dry stored, bit 1 = wet stored

}  // namespace gv
#endif
