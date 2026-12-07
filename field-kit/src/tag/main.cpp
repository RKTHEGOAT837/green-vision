// Green Vision field kit, Modules 3 and 4: Sapling Tag A / B (ESP32-C3 Super Mini).
//
// Pins (make_circuits.py):
//   GPIO0 / GPIO1 / GPIO3  soil probes 1-3 (glands 1-3), all on ADC1
//   GPIO4  battery through 100k / 100k (x2)
//   GPIO5  DS18B20 soil-temperature probe, Tag A only (build flag GV_TAG_A)
//   GPIO7  indicator LED (lid hole)
// Power: 18650 -> TP4056 OUT+ -> C3 5V pin (its LDO makes 3.3 V).
// Each wake: read, send, apply calibration from the ACK, sleep INTERVAL_S.
#include <Arduino.h>
#include "gv_packet.h"
#include "gv_convert.h"
#include "gv_link.h"
#include "gv_calib.h"
#ifdef GV_TAG_A
#include <OneWire.h>
#include <DallasTemperature.h>
#endif

static const int PIN_SOIL[3] = {0, 1, 3};
static const int PIN_VBAT = 4, PIN_1WIRE = 5, PIN_LED = 7;
static const uint32_t INTERVAL_S = 900;
static const uint16_t LOW_BATT_MV = 3400;

RTC_DATA_ATTR static uint32_t seq = 0;

static uint16_t read_soil_raw(int pin) {
  uint16_t v[15];
  for (int i = 0; i < 15; i++) { v[i] = analogRead(pin); delay(2); }
  for (int i = 1; i < 15; i++) for (int j = i; j > 0 && v[j - 1] > v[j]; j--) { uint16_t t = v[j]; v[j] = v[j - 1]; v[j - 1] = t; }
  return v[7];
}

void setup() {
  pinMode(PIN_LED, OUTPUT);
  analogReadResolution(12);
  analogSetAttenuation(ADC_11db);

  gv::Calib cal; gv::calib_load(cal);
  gv::TagPayload p;
  bool all_cal = true;
  for (int i = 0; i < 3; i++) {
    p.soil_raw[i] = read_soil_raw(PIN_SOIL[i]);
    p.soil_pct[i] = gv::soil_pct(p.soil_raw[i], cal.soil_dry[i], cal.soil_wet[i]);
    all_cal = all_cal && cal.soil_set[i];
  }
  p.t_soil_c = NAN;
  uint16_t flags = 0;
#ifdef GV_TAG_A
  flags |= gv::F_HAS_DS18B20;
  OneWire ow(PIN_1WIRE);
  DallasTemperature ds(&ow);
  ds.begin();
  if (ds.getDeviceCount() > 0) {
    ds.requestTemperatures();
    float t = ds.getTempCByIndex(0);
    if (t != DEVICE_DISCONNECTED_C) p.t_soil_c = t;
  }
#endif
  uint32_t mv = 0;
  for (int i = 0; i < 8; i++) mv += analogReadMilliVolts(PIN_VBAT);
  uint16_t vbat = gv::battery_mv(mv / 8, 2.0f);
  if (all_cal) flags |= gv::F_CALIBRATED;
  if (vbat && vbat < LOW_BATT_MV) flags |= gv::F_LOW_BATT;

  uint8_t frame[250];
  size_t n = gv::build(frame, sizeof frame, gv::K_TAG, ++seq, vbat, flags, &p, sizeof p);
  if (gv::link_begin()) {
    gv::LinkResult r = gv::link_send(frame, n, seq);
    digitalWrite(PIN_LED, HIGH); delay(r.delivered ? 60 : 400); digitalWrite(PIN_LED, LOW);
    if (r.delivered && r.ack.probe < 3) {
      int k = r.ack.probe;
      switch (r.ack.cmd) {
        case gv::C_SOIL_DRY: cal.soil_dry[k] = p.soil_raw[k]; gv::calib_save(cal); gv::calib_mark_soil(k, 0); break;
        case gv::C_SOIL_WET: cal.soil_wet[k] = p.soil_raw[k]; gv::calib_save(cal); gv::calib_mark_soil(k, 1); break;
        case gv::C_RESET_CAL: gv::calib_reset(); break;
        default: break;
      }
    }
  }
  // A flat cell sleeps four times longer so it lasts until someone charges it.
  uint32_t s = (flags & gv::F_LOW_BATT) ? INTERVAL_S * 4 : INTERVAL_S;
  esp_sleep_enable_timer_wakeup((uint64_t)s * 1000000ULL);
  esp_deep_sleep_start();
}

void loop() {}
