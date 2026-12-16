#ifdef ARDUINO
#include "gv_link.h"
#include <WiFi.h>
#include <esp_now.h>
#include <esp_wifi.h>
#include <Preferences.h>

namespace gv {

static uint8_t s_hub[6];
static uint8_t s_channel = 0;
static volatile bool s_got = false;
static volatile uint8_t s_kind = 0;
static uint8_t s_rx[64];
static volatile size_t s_rx_len = 0;
static const uint8_t BCAST[6] = {0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF};

static void on_rx(const uint8_t* mac, const uint8_t* data, int len) {
  if (len <= 0 || (size_t)len > sizeof s_rx) return;
  Header h; size_t pl;
  if (!parse(data, (size_t)len, h, pl)) return;
  if (h.kind != K_PAIR && h.kind != K_ACK) return;
  memcpy(s_rx, data, (size_t)len);
  s_rx_len = (size_t)len;
  if (h.kind == K_PAIR) memcpy(s_hub, mac, 6);
  s_kind = h.kind;
  s_got = true;
}

// The receive callback signature changed in Arduino-ESP32 3.x (ESP-IDF 5).
#if defined(ESP_ARDUINO_VERSION_MAJOR) && ESP_ARDUINO_VERSION_MAJOR >= 3
static void rx_cb(const esp_now_recv_info_t* info, const uint8_t* data, int len) { on_rx(info->src_addr, data, len); }
#else
static void rx_cb(const uint8_t* mac, const uint8_t* data, int len) { on_rx(mac, data, len); }
#endif

static void set_channel(uint8_t ch) {
  esp_wifi_set_promiscuous(true);
  esp_err_t status = esp_wifi_set_channel(ch, WIFI_SECOND_CHAN_NONE);
  esp_wifi_set_promiscuous(false);
  if (status != ESP_OK) Serial.printf("Radio: channel %u error %d\n", ch, (int)status);
}

static bool add_peer(const uint8_t* mac, uint8_t ch) {
  if (esp_now_is_peer_exist(mac)) esp_now_del_peer(mac);
  esp_now_peer_info_t p{};
  memcpy(p.peer_addr, mac, 6);
  p.channel = ch;
  p.encrypt = false;
  return esp_now_add_peer(&p) == ESP_OK;
}

bool link_begin() {
  WiFi.mode(WIFI_STA);
  WiFi.disconnect();
  if (esp_now_init() != ESP_OK) return false;
  esp_now_register_recv_cb(rx_cb);
  Preferences pr;
  pr.begin("gvlink", true);
  s_channel = pr.getUChar("ch", 0);
  if (s_channel) pr.getBytes("hub", s_hub, 6);
  pr.end();
  if (s_channel) { set_channel(s_channel); add_peer(s_hub, s_channel); }
  return true;
}

bool link_paired() { return s_channel != 0; }

void link_forget() {
  Preferences pr; pr.begin("gvlink", false); pr.clear(); pr.end();
  s_channel = 0;
}

bool link_pair(uint32_t budget_ms) {
  uint8_t frame[32];
  size_t n = build(frame, sizeof frame, K_HELLO, 0, 0, 0, nullptr, 0);
  uint32_t t0 = millis();
  while (millis() - t0 < budget_ms) {
    for (uint8_t ch = 1; ch <= 13; ch++) {
      set_channel(ch);
      bool peerOk = add_peer(BCAST, ch);
      s_got = false;
      esp_err_t status = esp_now_send(BCAST, frame, n);
      if (ch == 6) { uint8_t actual = 0; wifi_second_chan_t second; esp_err_t got = esp_wifi_get_channel(&actual, &second); Serial.printf("Radio: scan target 6 actual %u get %d peer %d bytes %u send %d\n", actual, (int)got, peerOk, (unsigned)n, (int)status); }
      if (!peerOk || status != ESP_OK) Serial.printf("Radio: channel %u peer %d send %d\n", ch, peerOk, (int)status);
      uint32_t w = millis();
      uint32_t nextHello = w + 100;
      while (!s_got && millis() - w < 300) {
        if ((int32_t)(millis() - nextHello) >= 0) { esp_now_send(BCAST, frame, n); nextHello += 100; }
        delay(2);
      }
      if (s_got && s_kind == K_PAIR) {
        Header h; size_t pl;
        const uint8_t* p = parse(s_rx, s_rx_len, h, pl);
        PairPayload pp; memcpy(&pp, p, sizeof pp);
        s_channel = pp.channel ? pp.channel : ch;
        Serial.printf("Radio: paired on channel %u\n", s_channel);
        set_channel(s_channel);
        add_peer(s_hub, s_channel);
        Preferences pr; pr.begin("gvlink", false);
        pr.putUChar("ch", s_channel); pr.putBytes("hub", s_hub, 6); pr.end();
        return true;
      }
      if (millis() - t0 >= budget_ms) break;
    }
  }
  return false;
}

LinkResult link_send(const uint8_t* frame, size_t len, uint32_t seq) {
  LinkResult r;
  for (int round = 0; round < 2; round++) {
    if (!s_channel && !link_pair()) return r;
    for (int i = 0; i < 3; i++) {
      s_got = false;
      esp_now_send(s_hub, frame, len);
      uint32_t w = millis();
      while (millis() - w < ACK_WAIT_MS) {
        if (s_got && s_kind == K_ACK) {
          Header h; size_t pl;
          const uint8_t* p = parse(s_rx, s_rx_len, h, pl);
          AckPayload a; memcpy(&a, p, sizeof a);
          if (a.seq == seq) { r.delivered = true; r.test_mode = (h.flags & F_TEST_MODE) != 0; r.ack = a; return r; }
          s_got = false;
        }
        delay(2);
      }
    }
    // Three silent tries: the Hub may have moved to another Wi-Fi channel.
    Serial.println("Radio: no reading acknowledgement; re-pairing");
    link_forget();
  }
  return r;
}

}  // namespace gv
#endif
