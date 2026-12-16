// Green Vision field kit: the radio packet shared by every module.
//
// Why a packed binary struct and not JSON over ESP-NOW: one ESP-NOW frame
// holds at most 250 bytes, and the penetrometer's force profile alone is
// 120 bytes. Fixed structs also make the node firmware tiny and let the Hub
// check every frame with one CRC instead of a JSON parser that can fail on a
// half-received frame. JSON starts at the Hub, on the USB and Wi-Fi side.
//
// Every board in the kit (ESP32 and ESP32-C3) is little-endian with IEEE-754
// floats, so the structs are sent as raw bytes. Missing values are NaN.
// This header has no Arduino dependency so the host unit tests compile it.
#pragma once
#include <stdint.h>
#include <stddef.h>

namespace gv {

static const uint8_t PROTO_VER = 1;
static const char MAGIC0 = 'G', MAGIC1 = 'V';

enum Kind : uint8_t {
  K_HELLO = 1,   // node -> broadcast: "is there a Hub on this channel?"
  K_PAIR  = 2,   // hub  -> node: "yes, I am here" (payload: PairPayload)
  K_ACK   = 3,   // hub  -> node: reading received (payload: AckPayload, may carry a command)
  K_NODE  = 10,  // Field Node reading
  K_TAG   = 11,  // Sapling Tag reading
  K_PEN   = 12,  // Penetrometer push
};

// Commands the Hub can hand a node inside an ACK (the node is asleep the rest
// of the time, so a downlink can only ride on the reply to its own uplink).
enum Cmd : uint8_t {
  C_NONE = 0,
  C_SOIL_DRY = 1,   // store the current raw soil value of probe `probe` as "dry" (sensor in air)
  C_SOIL_WET = 2,   // store it as "wet" (sensor in a glass of water up to the line)
  C_PEN_TARE = 3,   // zero the load cell with nothing on it
  C_PEN_SCALE = 4,  // a known mass `arg` grams is hanging on / pressing the cell: set the scale
  C_DUST_ZERO = 5,  // store the current dust voltage as clean-air zero
  C_RESET_CAL = 6,  // forget all calibration
};

// Flags in Header.flags
static const uint16_t F_CALIBRATED = 1 << 0;   // all probes on this device have a stored calibration
static const uint16_t F_HAS_DS18B20 = 1 << 1;  // Tag A (soil temperature probe fitted)
static const uint16_t F_LOW_BATT = 1 << 2;
// Hub ACK requests fast reporting; tag readings advertise that it is active.
static const uint16_t F_TEST_MODE = 1 << 8;

#pragma pack(push, 1)
struct Header {
  char magic[2];
  uint8_t ver;
  uint8_t kind;
  uint32_t seq;        // increments every send, survives deep sleep (RTC memory)
  uint16_t vbat_mv;    // 0 = not measured
  uint16_t flags;
};

struct PairPayload {
  uint8_t channel;     // the Hub's Wi-Fi channel (ESP-NOW must use the same one)
  uint32_t interval_s; // how often the Hub expects this node; 0 = node default
};

struct AckPayload {
  uint32_t seq;        // the seq being acknowledged
  uint8_t cmd;         // Cmd
  uint8_t probe;
  float arg;
};

struct NodePayload {
  float dust_ugm3;     // GP2Y1010 estimate (total dust, reported as a PM2.5 estimate)
  float dust_v;        // sensor output voltage after undoing the divider
  float t_air_c;       // AHT20
  float rh_pct;        // AHT20
  float p_hpa;         // BMP280
  float lux;           // BH1750
  float t_globe_c;     // DS18B20 inside the black 40 mm globe
  float wbgt_c;        // outdoor WBGT estimate
  float soil_pct;      // capacitive soil probe
  uint16_t soil_raw;
};

struct TagPayload {
  float soil_pct[3];
  uint16_t soil_raw[3];
  float t_soil_c;      // NaN on Tag B (no probe)
};

static const int PEN_MAX = 60;
struct PenPayload {
  uint16_t dt_ms;              // time between samples
  uint8_t n;                   // samples used
  float peak_ci_kpa;           // peak cone index
  int16_t force_dn[PEN_MAX];   // force in 0.1 N steps (50 kg cell -> max ~4900)
};
#pragma pack(pop)

static_assert(sizeof(Header) + sizeof(PenPayload) + 2 <= 250, "ESP-NOW frame is 250 bytes max");

uint16_t crc16(const uint8_t* data, size_t len);

// Builds [Header][payload][crc16] into out. Returns total length, 0 if it does not fit.
size_t build(uint8_t* out, size_t cap, Kind kind, uint32_t seq, uint16_t vbat_mv, uint16_t flags,
             const void* payload, size_t payload_len);

// Checks magic, version, CRC and that the payload length matches the kind.
// On success returns a pointer to the payload and sets hdr; else nullptr.
const uint8_t* parse(const uint8_t* buf, size_t len, Header& hdr, size_t& payload_len);

size_t payload_size(uint8_t kind);

}  // namespace gv
