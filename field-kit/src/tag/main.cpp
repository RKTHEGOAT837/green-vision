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
#ifdef GV_TAG_A_ESP32
#include "driver/gpio.h"
#endif

#ifdef GV_TAG_A_ESP32
// ADC1 inputs work while Wi-Fi / ESP-NOW is active on the original ESP32.
static const int PIN_SOIL[3] = {32, 33, 34};
static const int PIN_VBAT = 35, PIN_1WIRE = 23, PIN_LED = 25;
#else
static const int PIN_SOIL[3] = {0, 1, 3};
static const int PIN_VBAT = 4, PIN_1WIRE = 5, PIN_LED = 7;
#endif
#ifdef GV_TAG_A_ESP32
static const uint32_t INTERVAL_S = 60;   // ESP32 dev-module Tag A: every minute
#else
static const uint32_t INTERVAL_S = 900;
#endif
static const uint16_t LOW_BATT_MV = 3400;
static const char* FW = "1.0.2";

// Keep blinking and retrying until the Hub acknowledges: Tag B, and Tag A
// on an ESP32 dev module (tag_a_esp32). The C3 Tag A keeps its single try.
#if !defined(GV_TAG_A) || defined(GV_TAG_A_ESP32)
#define GV_BLINK_UNTIL_HUB 1
#endif
#ifdef GV_TAG_A
#define GV_TAG_NAME "Tag A"
#else
#define GV_TAG_NAME "Tag B"
#endif

#ifdef GV_BLINK_UNTIL_HUB
// The tag stays awake and blinks while trying to reach the Hub. Once an ACK
// arrives it stops blinking and returns to the normal low-power wake cycle.
static volatile bool searching = false;
static void blinkSearching(void*) {
  while (searching) { digitalWrite(PIN_LED, HIGH); delay(250); digitalWrite(PIN_LED, LOW); delay(250); }
  digitalWrite(PIN_LED, LOW);
  vTaskDelete(nullptr);
}
#endif

RTC_DATA_ATTR static uint32_t seq = 0;
RTC_DATA_ATTR static uint16_t test_left = 0;

static uint16_t read_soil_raw(int pin) {
  uint16_t v[15];
  for (int i = 0; i < 15; i++) { v[i] = analogRead(pin); delay(2); }
  for (int i = 1; i < 15; i++) for (int j = i; j > 0 && v[j - 1] > v[j]; j--) { uint16_t t = v[j]; v[j] = v[j - 1]; v[j - 1] = t; }
  return v[7];
}

void setup() {
  pinMode(PIN_LED, OUTPUT);
  Serial.begin(115200);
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
#ifdef GV_TAG_A_ESP32
  // Built-in pull-up on the 1-Wire line, so the DS18B20 answers even without
  // the external 4.7k resistor (measured: no probe without it, 25.9 C with it).
  pinMode(PIN_1WIRE, INPUT_PULLUP);
  gpio_pullup_en((gpio_num_t)PIN_1WIRE);
#endif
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
#ifdef GV_TAG_A_ESP32
  // No battery-sense wire on GPIO35 reads near 0 V: report "not measured",
  // not a flat cell (which would slow reporting 4x and alarm the Hub).
  if (vbat < 2500) vbat = 0;
#endif
  if (all_cal) flags |= gv::F_CALIBRATED;
  if (test_left) flags |= gv::F_TEST_MODE;
  if (vbat && vbat < LOW_BATT_MV) flags |= gv::F_LOW_BATT;

  uint8_t frame[250];
  size_t n = gv::build(frame, sizeof frame, gv::K_TAG, ++seq, vbat, flags, &p, sizeof p);
  bool started = gv::link_begin();
  bool test_requested = false;
#ifdef GV_BLINK_UNTIL_HUB
  searching = true;
  xTaskCreate(blinkSearching, "gv-blink", 2048, nullptr, 1, nullptr);
  gv::LinkResult r;
  while (!r.delivered) {
    if (!started) { Serial.println(GV_TAG_NAME ": radio unavailable; retrying"); delay(3000); started = gv::link_begin(); continue; }
    Serial.println(GV_TAG_NAME ": searching for hub");
    r = gv::link_send(frame, n, seq);
    if (!r.delivered) delay(1000);
  }
  searching = false;
  delay(550); // let the indicator task finish before starting deep sleep
  Serial.println(GV_TAG_NAME ": hub acknowledged reading");
  test_requested = r.test_mode;
#else
  if (started) {
    gv::LinkResult r = gv::link_send(frame, n, seq);
    test_requested = r.test_mode;
#endif
#ifdef GV_TAG_A_ESP32
    // Two clear blinks each time a reading reaches the Hub.
    for (int b = 0; b < 2; b++) { digitalWrite(PIN_LED, HIGH); delay(200); digitalWrite(PIN_LED, LOW); delay(200); }
#else
    digitalWrite(PIN_LED, HIGH); delay(r.delivered ? 60 : 400); digitalWrite(PIN_LED, LOW);
#endif
    if (r.delivered && r.ack.probe < 3) {
      int k = r.ack.probe;
      switch (r.ack.cmd) {
        case gv::C_SOIL_DRY: cal.soil_dry[k] = p.soil_raw[k]; gv::calib_save(cal); gv::calib_mark_soil(k, 0); break;
        case gv::C_SOIL_WET: cal.soil_wet[k] = p.soil_raw[k]; gv::calib_save(cal); gv::calib_mark_soil(k, 1); break;
        case gv::C_RESET_CAL: gv::calib_reset(); break;
        default: break;
      }
    }
#ifndef GV_BLINK_UNTIL_HUB
  }
#endif
  // A flat cell sleeps four times longer so it lasts until someone charges it.
  uint32_t s = (flags & gv::F_LOW_BATT) ? INTERVAL_S * 4 : INTERVAL_S;
  // Renew on each test-mode ACK. If the Hub disappears, expire after one
  // minute rather than draining the cell forever in fast-reporting mode.
  if (test_requested) test_left = 60;
  else if (test_left >= 5) test_left -= 5;
  else test_left = 0;
  if (test_left) s = 5;
  esp_sleep_enable_timer_wakeup((uint64_t)s * 1000000ULL);
  esp_deep_sleep_start();
}

void loop() {}
