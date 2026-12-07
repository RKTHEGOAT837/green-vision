// Green Vision field kit, Module 6: Penetrometer (ESP32-C3 Super Mini + HX711).
//
// Pins (make_circuits.py): HX711 DT = GPIO6, SCK = GPIO7; indicator LED =
// GPIO3. The 50 kg half-bridge cell is completed to a full bridge with two
// 1 kOhm resistors (see circuits.html).
//
// How a test works: the user pushes the cone into the soil at a steady rate
// (ASAE EP542: about 30 mm/s). A push starts when the force passes
// START_N and ends END_HOLD_MS after it falls back below it. The node sends
// the force profile sampled every SAMPLE_MS and the peak cone index.
//
// What it cannot do: it has no depth sensor. The rod carries red marks every
// 5 cm; the app asks for the final depth and spreads the profile over it,
// and says so on screen. Calibrate (tare + known weight) before real use:
// uncalibrated pushes are sent but flagged.
#include <Arduino.h>
#include <HX711.h>
#include "gv_packet.h"
#include "gv_convert.h"
#include "gv_link.h"
#include "gv_calib.h"

static const int PIN_DT = 6, PIN_SCK = 7, PIN_LED = 3;
static const uint16_t SAMPLE_MS = 100;
static const float START_N = 20.0f;
static const uint32_t END_HOLD_MS = 2000;
static const uint32_t IDLE_SLEEP_MS = 5UL * 60UL * 1000UL;  // no push for 5 min -> sleep
static const uint32_t SLEEP_POLL_S = 2;                     // asleep: check force every 2 s

RTC_DATA_ATTR static uint32_t seq = 0;
HX711 cell;
gv::Calib cal;

// Uncalibrated scale: the HX711 at gain 128 with a typical 1 mV/V 50 kg cell
// gives roughly 21 counts per gram. Used only until the user calibrates.
static const float DEFAULT_COUNTS_PER_G = 21.0f;

static float force_now() {
  if (!cell.wait_ready_timeout(200)) return NAN;
  int32_t c = cell.read();
  float cpg = cal.pen_set ? cal.pen_counts_per_g : DEFAULT_COUNTS_PER_G;
  return gv::load_newtons(c, cal.pen_offset, cpg);
}

static void send_push(gv::PenPayload& p) {
  uint16_t flags = cal.pen_set ? gv::F_CALIBRATED : 0;
  uint8_t frame[250];
  size_t n = gv::build(frame, sizeof frame, gv::K_PEN, ++seq, 0, flags, &p, sizeof p);
  if (!gv::link_begin()) return;
  gv::LinkResult r = gv::link_send(frame, n, seq);
  digitalWrite(PIN_LED, HIGH); delay(r.delivered ? 80 : 500); digitalWrite(PIN_LED, LOW);
  if (!r.delivered) return;
  // Calibration rides on the ACK of a push, so the wizard says: "press the
  // knob once and let go; while the light blinks fast (10 s), leave it
  // untouched (zero) or rest the known weight on the knob (scale)".
  if (r.ack.cmd == gv::C_PEN_TARE || r.ack.cmd == gv::C_PEN_SCALE) {
    for (int k = 0; k < 50; k++) { digitalWrite(PIN_LED, k & 1); delay(200); }
    digitalWrite(PIN_LED, LOW);
  }
  if (r.ack.cmd == gv::C_PEN_TARE) {
    cell.wait_ready_timeout(500);
    cal.pen_offset = cell.read_average(20);
    gv::calib_save(cal);
  } else if (r.ack.cmd == gv::C_PEN_SCALE && r.ack.arg > 0) {
    cell.wait_ready_timeout(500);
    int32_t c = cell.read_average(20);
    cal.pen_counts_per_g = (float)(c - cal.pen_offset) / r.ack.arg;
    cal.pen_set = cal.pen_counts_per_g != 0;
    gv::calib_save(cal);
  } else if (r.ack.cmd == gv::C_RESET_CAL) {
    gv::calib_reset(); gv::calib_load(cal);
  }
}

static void run_push() {
  gv::PenPayload p{};
  p.dt_ms = SAMPLE_MS;
  float peak = 0;
  uint32_t below_since = 0, t_next = millis();
  int i = 0;
  digitalWrite(PIN_LED, HIGH);
  while (true) {
    while ((int32_t)(millis() - t_next) < 0) delay(1);
    t_next += SAMPLE_MS;
    float f = force_now();
    if (isnan(f)) continue;
    if (i < gv::PEN_MAX) {
      float dn = f * 10.0f;
      p.force_dn[i++] = (int16_t)(dn > 32767 ? 32767 : (dn < 0 ? 0 : dn));
    }
    if (f > peak) peak = f;
    if (f < START_N) {
      if (!below_since) below_since = millis();
      if (millis() - below_since > END_HOLD_MS) break;
    } else {
      below_since = 0;
    }
    if (i >= gv::PEN_MAX && f < START_N) break;   // profile full and released
  }
  digitalWrite(PIN_LED, LOW);
  p.n = (uint8_t)i;
  p.peak_ci_kpa = gv::cone_index_kpa(peak);
  send_push(p);
}

void setup() {
  pinMode(PIN_LED, OUTPUT);
  gv::calib_load(cal);
  cell.begin(PIN_DT, PIN_SCK);
  cell.power_up();
  if (!cal.pen_set && cal.pen_offset == 0 && cell.wait_ready_timeout(1000)) {
    // First boot ever: assume nothing is pressing the cone and take the zero.
    cal.pen_offset = cell.read_average(10);
    gv::calib_save(cal);
  }
  // Woken by the 2 s poll timer: one look at the force, and straight back to
  // sleep unless someone is pushing. Only a real push keeps the board awake.
  if (esp_sleep_get_wakeup_cause() == ESP_SLEEP_WAKEUP_TIMER) {
    float f = force_now();
    if (isnan(f) || f <= START_N) {
      cell.power_down();
      esp_sleep_enable_timer_wakeup((uint64_t)SLEEP_POLL_S * 1000000ULL);
      esp_deep_sleep_start();
    }
  }
  uint32_t last_push = millis();
  for (;;) {
    float f = force_now();
    if (!isnan(f) && f > START_N) { run_push(); last_push = millis(); }
    if (millis() - last_push > IDLE_SLEEP_MS) break;
    delay(SAMPLE_MS);
  }
  // Asleep, wake every SLEEP_POLL_S to look for a push. The HX711 is powered
  // down in between (about 1 uA instead of 1.5 mA).
  cell.power_down();
  esp_sleep_enable_timer_wakeup((uint64_t)SLEEP_POLL_S * 1000000ULL);
  esp_deep_sleep_start();
}

void loop() {}
