// Green Vision field kit: ESP-NOW link for the battery modules (Field Node,
// Sapling Tags, Penetrometer).
//
// A module wakes, sends one reading, waits up to ACK_WAIT_MS for the Hub's
// ACK and goes back to sleep. Delivery is confirmed by the Hub's own ACK
// packet rather than the ESP-NOW send callback, because that callback's
// signature changed between Arduino-ESP32 2.x and 3.x; an application-level
// ACK also lets the Hub hand the module a calibration command.
//
// Pairing: the first time (or after 3 failed sends in a row) the module
// broadcasts HELLO on channels 1-13. The Hub answers on its channel with
// PAIR. The Hub's MAC and channel are stored in NVS so later wakes skip this.
#pragma once
#ifdef ARDUINO
#include <Arduino.h>
#include "gv_packet.h"

namespace gv {

static const uint32_t ACK_WAIT_MS = 120;

struct LinkResult {
  bool delivered = false;
  bool test_mode = false;
  AckPayload ack{};   // valid when delivered; ack.cmd may be C_NONE
};

// Starts Wi-Fi in station mode (radio only, no network) and ESP-NOW, loads the
// stored pairing. Returns false if ESP-NOW cannot start.
bool link_begin();

bool link_paired();

// Broadcast HELLO on every channel until a Hub answers or `budget_ms` runs out.
bool link_pair(uint32_t budget_ms = 4000);

// Send a built frame to the Hub with up to 3 tries; re-pairs once if all fail.
LinkResult link_send(const uint8_t* frame, size_t len, uint32_t seq);

void link_forget();   // clear the stored Hub (used by the reset gesture)

}  // namespace gv
#endif
