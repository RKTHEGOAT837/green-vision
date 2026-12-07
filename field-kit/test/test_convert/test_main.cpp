// Host tests for the field-kit maths and packet format: pio test -e native.
// Expected values are worked by hand from the formulas' sources (see
// gv_convert.h); the Stull check uses the paper's own example.
#include <unity.h>
#include <math.h>
#include <string.h>
#include "gv_convert.h"
#include "gv_packet.h"

void setUp() {}
void tearDown() {}

static void test_soil_pct() {
  TEST_ASSERT_FLOAT_WITHIN(0.01f, 0.0f, gv::soil_pct(2800, 2800, 1300));
  TEST_ASSERT_FLOAT_WITHIN(0.01f, 100.0f, gv::soil_pct(1300, 2800, 1300));
  TEST_ASSERT_FLOAT_WITHIN(0.01f, 50.0f, gv::soil_pct(2050, 2800, 1300));
  TEST_ASSERT_FLOAT_WITHIN(0.01f, 0.0f, gv::soil_pct(3500, 2800, 1300));    // drier than air: clamp
  TEST_ASSERT_FLOAT_WITHIN(0.01f, 100.0f, gv::soil_pct(900, 2800, 1300));   // wetter than water: clamp
  TEST_ASSERT_TRUE(isnan(gv::soil_pct(2000, 1300, 2800)));                  // backwards calibration
}

static void test_dust() {
  TEST_ASSERT_FLOAT_WITHIN(0.01f, 100.0f, gv::dust_ugm3(1.4f, 0.9f));       // 0.5 V -> 0.1 mg/m3
  TEST_ASSERT_FLOAT_WITHIN(0.01f, 0.0f, gv::dust_ugm3(0.7f, 0.9f));
  TEST_ASSERT_TRUE(isnan(gv::dust_ugm3(NAN, 0.9f)));
}

static void test_wet_bulb_and_wbgt() {
  // Stull (2011): T = 20 C, RH = 50 % gives Tw = 13.7 C.
  TEST_ASSERT_FLOAT_WITHIN(0.1f, 13.7f, gv::wet_bulb_stull(20.0f, 50.0f));
  float tw = gv::wet_bulb_stull(35.0f, 40.0f);
  TEST_ASSERT_FLOAT_WITHIN(0.01f, 0.7f * tw + 0.2f * 45.0f + 0.1f * 35.0f, gv::wbgt_outdoor(35.0f, 40.0f, 45.0f));
  TEST_ASSERT_TRUE(isnan(gv::wbgt_outdoor(35.0f, 40.0f, NAN)));
}

static void test_cone_and_load() {
  // 100 N on 1.2928e-4 m2 = 773.5 kPa.
  TEST_ASSERT_FLOAT_WITHIN(0.5f, 773.5f, gv::cone_index_kpa(100.0f));
  TEST_ASSERT_FLOAT_WITHIN(0.01f, 0.0f, gv::cone_index_kpa(-5.0f));
  // 21000 counts above zero at 21 counts/g = 1 kg = 9.80665 N.
  TEST_ASSERT_FLOAT_WITHIN(0.001f, 9.80665f, gv::load_newtons(21500, 500, 21.0f));
  TEST_ASSERT_TRUE(isnan(gv::load_newtons(100, 0, 0.0f)));
  TEST_ASSERT_EQUAL_UINT16(3700, gv::battery_mv(1850, 2.0f));
}

static void test_packet_roundtrip() {
  gv::TagPayload p{};
  p.soil_pct[0] = 41.5f; p.soil_pct[1] = NAN; p.soil_pct[2] = 7.0f;
  p.soil_raw[0] = 2177; p.soil_raw[1] = 0; p.soil_raw[2] = 2695;
  p.t_soil_c = 28.25f;
  uint8_t buf[250];
  size_t n = gv::build(buf, sizeof buf, gv::K_TAG, 42, 3912, gv::F_CALIBRATED, &p, sizeof p);
  TEST_ASSERT_TRUE(n > 0);
  gv::Header h; size_t pl = 0;
  const uint8_t* q = gv::parse(buf, n, h, pl);
  TEST_ASSERT_NOT_NULL(q);
  TEST_ASSERT_EQUAL_UINT8(gv::K_TAG, h.kind);
  TEST_ASSERT_EQUAL_UINT32(42, h.seq);
  TEST_ASSERT_EQUAL_UINT16(3912, h.vbat_mv);
  TEST_ASSERT_EQUAL(sizeof p, pl);
  gv::TagPayload r; memcpy(&r, q, sizeof r);
  TEST_ASSERT_FLOAT_WITHIN(0.001f, 41.5f, r.soil_pct[0]);
  TEST_ASSERT_TRUE(isnan(r.soil_pct[1]));
  TEST_ASSERT_EQUAL_UINT16(2695, r.soil_raw[2]);

  buf[sizeof(gv::Header) + 1] ^= 0x40;                       // corrupt one payload byte
  TEST_ASSERT_NULL(gv::parse(buf, n, h, pl));
  TEST_ASSERT_NULL(gv::parse(buf, n - 1, h, pl));              // truncated
}

static void test_pen_fits_one_frame() {
  gv::PenPayload p{};
  uint8_t buf[250];
  TEST_ASSERT_TRUE(gv::build(buf, sizeof buf, gv::K_PEN, 1, 0, 0, &p, sizeof p) > 0);
  TEST_ASSERT_EQUAL(0u, gv::build(buf, 20, gv::K_PEN, 1, 0, 0, &p, sizeof p));   // too small: refuse
}

static void test_crc_known_value() {
  // CRC-16/CCITT-FALSE check value for "123456789" is 0x29B1.
  TEST_ASSERT_EQUAL_HEX16(0x29B1, gv::crc16((const uint8_t*)"123456789", 9));
}

int main(int, char**) {
  UNITY_BEGIN();
  RUN_TEST(test_soil_pct);
  RUN_TEST(test_dust);
  RUN_TEST(test_wet_bulb_and_wbgt);
  RUN_TEST(test_cone_and_load);
  RUN_TEST(test_packet_roundtrip);
  RUN_TEST(test_pen_fits_one_frame);
  RUN_TEST(test_crc_known_value);
  return UNITY_END();
}
