// Green Vision field kit, Module 2: Field Node (ESP32-C3 Super Mini).
//
// Pins follow GreenVision Techfest/3d_design/kit/make_circuits.py (the
// source of truth; nodes.html is the older design):
//   GPIO0  dust sensor Vo through a 4.7k / 9.4k divider (x1.5 to undo)
//   GPIO10 dust sensor LED, through a 2N2222 (HIGH = LED on)
//   GPIO1  capacitive soil probe AOUT
//   GPIO5  DS18B20 inside the black globe (4.7k pull-up)
//   GPIO8/9 I2C SDA/SCL: AHT20 (0x38), BMP280 (0x77), BH1750 (0x23)
//   GPIO3  indicator LED (lid hole)
// Power: 18650 -> TP4056 -> MT3608 set to 5.0 V -> C3 5V pin. The node has no
// battery-sense divider, so vbat_mv is sent as 0 ("not measured").
//
// Each wake: read everything once, send one packet, apply any calibration
// command from the Hub's ACK, deep-sleep for INTERVAL_S.
#include <Arduino.h>
#include <Wire.h>
#include <OneWire.h>
#include <DallasTemperature.h>
#include <Adafruit_AHTX0.h>
#include <Adafruit_BMP280.h>
#include <BH1750.h>
#include "gv_packet.h"
#include "gv_convert.h"
#include "gv_link.h"
#include "gv_calib.h"

static const int PIN_DUST_ADC = 0, PIN_DUST_LED = 10, PIN_SOIL = 1, PIN_1WIRE = 5;
static const int PIN_SDA = 8, PIN_SCL = 9, PIN_LED = 3;
static const uint32_t INTERVAL_S = 300;

RTC_DATA_ATTR static uint32_t seq = 0;
// Running minimum of the dust voltage, used as the clean-air zero until the
// user runs the "zero in clean air" step. Kept across deep sleep.
RTC_DATA_ATTR static float dust_vmin = 9.9f;

static float read_dust_v() {
  // Datasheet timing (GP2Y1010AU0F, fig. "sampling timing"): LED pulse 0.32 ms
  // every 10 ms, sample 0.28 ms after the pulse starts. Average 32 pulses.
  uint32_t sum = 0;
  for (int i = 0; i < 32; i++) {
    digitalWrite(PIN_DUST_LED, HIGH);
    delayMicroseconds(280);
    sum += analogReadMilliVolts(PIN_DUST_ADC);
    delayMicroseconds(40);
    digitalWrite(PIN_DUST_LED, LOW);
    delayMicroseconds(9680);
  }
  return (sum / 32.0f) / 1000.0f * 1.5f;
}

static uint16_t read_soil_raw(int pin) {
  // Median of 15 reads: the capacitive probe's output has occasional spikes.
  uint16_t v[15];
  for (int i = 0; i < 15; i++) { v[i] = analogRead(pin); delay(2); }
  for (int i = 1; i < 15; i++) for (int j = i; j > 0 && v[j - 1] > v[j]; j--) { uint16_t t = v[j]; v[j] = v[j - 1]; v[j - 1] = t; }
  return v[7];
}

static void blink(int n) {
  for (int i = 0; i < n; i++) { digitalWrite(PIN_LED, HIGH); delay(60); digitalWrite(PIN_LED, LOW); delay(90); }
}

void setup() {
  pinMode(PIN_DUST_LED, OUTPUT); digitalWrite(PIN_DUST_LED, LOW);
  pinMode(PIN_LED, OUTPUT);
  analogReadResolution(12);
  analogSetAttenuation(ADC_11db);

  gv::Calib cal; gv::calib_load(cal);
  gv::NodePayload p;
  p.dust_ugm3 = p.dust_v = p.t_air_c = p.rh_pct = p.p_hpa = p.lux = p.t_globe_c = p.wbgt_c = p.soil_pct = NAN;

  Wire.begin(PIN_SDA, PIN_SCL);
  Adafruit_AHTX0 aht;
  if (aht.begin()) {
    sensors_event_t hum, temp;
    if (aht.getEvent(&hum, &temp)) { p.t_air_c = temp.temperature; p.rh_pct = hum.relative_humidity; }
  }
  Adafruit_BMP280 bmp;
  if (bmp.begin(0x77) || bmp.begin(0x76)) {
    bmp.setSampling(Adafruit_BMP280::MODE_FORCED, Adafruit_BMP280::SAMPLING_X2, Adafruit_BMP280::SAMPLING_X16,
                    Adafruit_BMP280::FILTER_OFF, Adafruit_BMP280::STANDBY_MS_1);
    if (bmp.takeForcedMeasurement()) p.p_hpa = bmp.readPressure() / 100.0f;
  }
  BH1750 light;
  if (light.begin(BH1750::ONE_TIME_HIGH_RES_MODE)) {
    uint32_t t0 = millis();
    while (!light.measurementReady(true) && millis() - t0 < 300) delay(10);
    float lx = light.readLightLevel();
    if (lx >= 0) p.lux = lx;
  }
  OneWire ow(PIN_1WIRE);
  DallasTemperature ds(&ow);
  ds.begin();
  if (ds.getDeviceCount() > 0) {
    ds.requestTemperatures();
    float t = ds.getTempCByIndex(0);
    if (t != DEVICE_DISCONNECTED_C) p.t_globe_c = t;
  }

  p.dust_v = read_dust_v();
  if (p.dust_v > 0.05f && p.dust_v < dust_vmin) dust_vmin = p.dust_v;
  float vzero = cal.dust_set ? cal.dust_vzero : (dust_vmin < 9 ? dust_vmin : gv::DUST_VZERO_DEFAULT);
  p.dust_ugm3 = gv::dust_ugm3(p.dust_v, vzero);
  p.wbgt_c = gv::wbgt_outdoor(p.t_air_c, p.rh_pct, p.t_globe_c);
  p.soil_raw = read_soil_raw(PIN_SOIL);
  p.soil_pct = gv::soil_pct(p.soil_raw, cal.soil_dry[0], cal.soil_wet[0]);

  uint16_t flags = (cal.soil_set[0] && cal.dust_set) ? gv::F_CALIBRATED : 0;
  uint8_t frame[250];
  size_t n = gv::build(frame, sizeof frame, gv::K_NODE, ++seq, 0, flags, &p, sizeof p);

  if (gv::link_begin()) {
    gv::LinkResult r = gv::link_send(frame, n, seq);
    blink(r.delivered ? 1 : 3);
    if (r.delivered) {
      switch (r.ack.cmd) {
        case gv::C_SOIL_DRY: cal.soil_dry[0] = p.soil_raw; gv::calib_save(cal); gv::calib_mark_soil(0, 0); break;
        case gv::C_SOIL_WET: cal.soil_wet[0] = p.soil_raw; gv::calib_save(cal); gv::calib_mark_soil(0, 1); break;
        case gv::C_DUST_ZERO: cal.dust_vzero = p.dust_v; cal.dust_set = true; gv::calib_save(cal); break;
        case gv::C_RESET_CAL: gv::calib_reset(); dust_vmin = 9.9f; break;
        default: break;
      }
    }
  }
  esp_sleep_enable_timer_wakeup((uint64_t)INTERVAL_S * 1000000ULL);
  esp_deep_sleep_start();
}

void loop() {}
