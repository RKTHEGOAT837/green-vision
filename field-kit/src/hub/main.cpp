// Green Vision field kit, Module 1: Hub (ESP32 DevKit V1, 30-pin, CH340C).
//
// Pins (make_circuits.py): LCD + PCF8574 on I2C SDA 21 / SCL 22 (0x27);
// RGB LED R/G/B on GPIO25/26/33 through 220 Ohm (common cathode); active
// buzzer through a 2N2222 from GPIO27. Powered from the USB-C panel socket.
//
// Jobs:
//  1. Receive ESP-NOW packets from the Field Node, Sapling Tags and
//     Penetrometer; answer HELLO with PAIR and every reading with an ACK
//     (which may carry a calibration command queued from the app).
//  2. Print every reading as one JSON line on USB serial (115200 baud) for the
//     Green Vision desktop app, and take commands from it on the same port.
//  3. Show the latest readings on the 16x2 LCD; RGB status light; buzzer on
//     alerts.
//  4. If the app gave it Wi-Fi details and a device key, upload readings in
//     signed batches to the Green Vision API, buffering in flash while
//     offline. Uploads run on their own task so they never delay an ACK.
//  5. On-Hub analytics (lib/gvkit/gv_ai): every reading gets an "ai" block -
//     air band, unusual-dust check against this site's own baseline, WBGT an
//     hour ahead, hours until each soil probe reaches 20 %, battery days left,
//     stone/hard-layer detection on penetrometer pushes, and sensor-fault
//     flags. The light turns amber and the LCD says why on an early warning.
//  6. On Wi-Fi, serve its recent readings on the local network (port 80,
//     mDNS name hub-xxxxxx.local) so the app on the same Wi-Fi or hotspot
//     updates without a cable or the internet. Reading them needs the Hub's
//     LAN token: the app gets it over USB, or from the API (the Hub sends it
//     inside its signed uploads and only the owner's account sees it).
//
// USB protocol (one JSON object per line). Hub -> app:
//   {"t":"hello","fw":..,"hub":..,"wifi":..,"ip":"a.b.c.d"|null,"lan_token":..,"key":bool,"time":bool,
//    "queued":n,"loc":[lat,lon]|null}
//   {"t":"reading","hub":..,"dev":"aabbccddeeff","kind":"node"|"tag"|"pen","seq":n,"ts":ms|null,
//    "vbat_mv":n,"cal":bool,"v":{...},"ai":{...}}     (ai: see gv_ai.h; computed on the Hub)
//   {"t":"devices","list":[{"dev","kind","age_s","vbat_mv","pending"}]}
//   {"t":"ack","cmd":..,"ok":bool,"msg":..}
// App -> Hub:
//   {"cmd":"hello"} {"cmd":"devices"} {"cmd":"time","ms":epoch_ms}
//   {"cmd":"loc","lat":..,"lon":..}
//   {"cmd":"wifi","ssid":..,"pass":..}            (empty ssid = Wi-Fi off)
//   {"cmd":"key","device":..,"key":..,"url":..}   (from the app's device registration)
//   {"cmd":"calib","dev":..,"what":"soil_dry|soil_wet|dust_zero|pen_tare|pen_scale|reset","probe":n,"grams":g}
//   {"cmd":"forget"}                              (clear Wi-Fi, key, queue, new LAN token)
//   {"cmd":"test","what":"led|lcd|buzzer|all"}    (hardware self-test, about 4 s; 1.2.5+)
//
// Local network (Wi-Fi only), CORS open, token in the X-GV-Token header:
//   GET /api/hello                -> {"hub","fw","ip"}                   (no token needed)
//   GET /api/readings?since=<id>  -> {"hub","next":id,"readings":[{"id",...reading}]}   (token)
//   POST /api/cmd  body {"cmd":"test"|"calib"|"devices",...} -> {"ok"}  (token; 1.2.5+: setup and
//                  calibration from the app on the same Wi-Fi, same commands as over USB)
#include <Arduino.h>
#include <WiFi.h>
#include <esp_now.h>
#include <esp_wifi.h>
#include <esp_mac.h>
#include <new>
#include <Preferences.h>
#include <LittleFS.h>
#include <HTTPClient.h>
#include <WiFiClientSecure.h>
#include <Wire.h>
#include <LiquidCrystal_I2C.h>
#include <ArduinoJson.h>
#include <WebServer.h>
#include <ESPmDNS.h>
#include <mbedtls/md.h>
#include <time.h>
#include "gv_packet.h"
#include "gv_ai.h"
#include <esp_timer.h>
#include <nvs_flash.h>

static const char* FW = "1.2.6";
static uint32_t testModeStarted = 0;
static volatile uint32_t radioRxCount = 0, radioQueueDrops = 0;
static uint32_t radioBadFrames = 0, radioHelloCount = 0;
static int radioInitResult = -1, radioCallbackResult = -1;
#define TEST_MODE_ACTIVE (testModeStarted && (uint32_t)(millis() - testModeStarted) < 600000UL)
static const int PIN_R = 25, PIN_G = 26, PIN_B = 33, PIN_BUZ = 27;
// Modules one Hub can look after. A bigger site adds Hubs (radio range, not
// this number, is usually the limit); the app's module planner says how many.
static const int MAX_DEV = 48;
static const size_t QUEUE_MAX_BYTES = 600 * 1024;   // ~2,000 readings
static const uint32_t UPLOAD_EVERY_MS = 60000;
static const int UPLOAD_BATCH = 40;
static const int RECENT_MAX = 80;           // readings kept in RAM for the local-network reader

// Alert thresholds (same numbers the app uses; see GV.field in index.html).
static const float ALERT_PM = 60.0f;      // ug/m3, CPCB "moderate" band starts at 61 for PM2.5
static const float ALERT_WBGT = 31.0f;    // C, heavy-work limit band
static const float ALERT_SOIL = 20.0f;    // % wetness index: sapling needs water
static const uint16_t ALERT_VBAT = 3400;  // mV

LiquidCrystal_I2C lcd(0x27, 16, 2);
Preferences prefs;
SemaphoreHandle_t fsLock;

struct Dev {
  bool used = false;
  uint8_t mac[6];
  uint8_t kind = 0;
  uint16_t flags = 0;
  uint32_t last_seq = 0;
  uint32_t last_ms = 0;
  uint16_t vbat = 0;
  uint8_t pending_cmd = gv::C_NONE, pending_probe = 0;
  float pending_arg = 0;
  float a = NAN, b = NAN, c = NAN;   // values for the LCD and alerts (kind-specific)
  float soil[3] = {NAN, NAN, NAN};   // tags: each probe, for the LCD
  // What the on-Hub analytics concluded at the last reading, for the light and LCD.
  uint8_t need = 0;                  // tags: 0 ok, 1 water soon, 2 water now
  float waterIn = NAN;               // hours
  bool heatRising = false, dustOdd = false, stone = false;
  float wbgt1h = NAN;
  uint16_t faults = 0;
};
// Analytics state per device slot, allocated on first use (about 1 KB each).
gvai::NodeState* aiNode[MAX_DEV] = {};
gvai::TagState* aiTag[MAX_DEV] = {};
Dev devs[MAX_DEV];

// Packets arrive in the Wi-Fi task; they are copied here and handled in loop().
struct Rx { uint8_t mac[6]; uint8_t len; uint8_t data[250]; };
QueueHandle_t rxq;

String hubId, wifiSsid, wifiPass, devKey, devName, apiUrl, lanToken;
// Why the last Wi-Fi join failed (set from the Wi-Fi task, reported in hello).
static volatile uint8_t wifiReason = 0; static volatile bool wifiReasonNew = false;
WebServer web(80);
bool webUp = false;
static String newToken();
// The newest readings, for GET /api/readings. Only loop() touches these.
String recent[RECENT_MAX]; uint32_t recentId[RECENT_MAX]; uint32_t nextId = 1; int recentHead = 0;

/* History log (1.2.1). Every reading is kept on the Hub's flash whether or
   not there is Wi-Fi or an account, in two files that rotate (h0 newest,
   h1 older) so the space used never exceeds 2 x LOG_PART and nothing is
   ever copied. Each line: {"id":N,"up":ms,"boot":B,"r":<reading>}.
   - Uploads to the account read from it, remembering the last id sent
     (prefs "upid"), so a Hub registered later still sends what it held.
   - The app catches up over USB ({"cmd":"since"}) and over Wi-Fi
     (/api/readings?since=) from it.
   - `log` is a random tag made when the log starts; when it changes (the
     Hub was cleared) the app starts counting again. */
static const size_t LOG_PART = 400 * 1024;
static const char* LOG0 = "/h0.ndjson";
static const char* LOG1 = "/h1.ndjson";
struct Cur { int part = 1; size_t pos = 0; };
uint32_t bootNo = 0, uploadedId = 0, logGen = 0; String logTag;
Cur upCur, rpCur; bool rpOn = false; uint32_t rpSince = 0;
double locLat = NAN, locLon = NAN;
int64_t epochOffsetMs = 0;   // epoch_ms = millis() + offset, once known
bool timeKnown = false;
uint8_t channel = 1;

// ---------------------------------------------------------------- helpers
static String macStr(const uint8_t* m) {
  char s[13];
  snprintf(s, sizeof s, "%02x%02x%02x%02x%02x%02x", m[0], m[1], m[2], m[3], m[4], m[5]);
  return String(s);
}
static const char* kindName(uint8_t k) {
  return k == gv::K_NODE ? "node" : k == gv::K_TAG ? "tag" : k == gv::K_PEN ? "pen" : "?";
}
static void setf(JsonObject o, const char* k, float v) {
  if (isnan(v)) o[k] = nullptr; else o[k] = serialized(String(v, 2));
}
static void rgb(bool r, bool g, bool b) { digitalWrite(PIN_R, r); digitalWrite(PIN_G, g); digitalWrite(PIN_B, b); }
static float hoursNow() { return (float)(esp_timer_get_time() / 3.6e9); }   // 64-bit uptime: no 49-day wrap
static int64_t nowMs() { return timeKnown ? (int64_t)millis() + epochOffsetMs : -1; }

static void sendLine(JsonDocument& d) { serializeJson(d, Serial); Serial.write('\n'); }
static void ackApp(const char* cmd, bool ok, const char* msg) {
  JsonDocument d; d["t"] = "ack"; d["cmd"] = cmd; d["ok"] = ok; d["msg"] = msg; sendLine(d);
}

static Dev* findDev(const uint8_t* mac, bool create) {
  for (auto& d : devs) if (d.used && memcmp(d.mac, mac, 6) == 0) return &d;
  if (!create) return nullptr;
  for (auto& d : devs) if (!d.used) { d = Dev(); d.used = true; memcpy(d.mac, mac, 6); return &d; }
  return nullptr;
}
static Dev* findDevStr(const String& s) {
  for (auto& d : devs) if (d.used && macStr(d.mac) == s) return &d;
  return nullptr;
}

/* ESP-NOW keeps at most 20 peers, and the Hub needs one only to REPLY (an
   ACK, a pairing answer, a queued command); readings arrive from anyone. So
   peers are a small rotating set: when it is full the one added longest ago
   is dropped. Before 1.2.1 every module stayed a peer for good, and a Hub
   with more than 20 modules could no longer answer the newest ones. */
static const int PEER_KEEP = 16;
static uint8_t peerMac[PEER_KEEP][6]; static int peerN = 0, peerNext = 0;
static void addPeer(const uint8_t* mac) {
  if (esp_now_is_peer_exist(mac)) return;
  if (peerN == PEER_KEEP) { esp_now_del_peer(peerMac[peerNext]); peerN--; }
  esp_now_peer_info_t p{}; memcpy(p.peer_addr, mac, 6); p.channel = 0; p.encrypt = false;
  if (esp_now_add_peer(&p) == ESP_OK) {
    memcpy(peerMac[peerNext], mac, 6); peerNext = (peerNext + 1) % PEER_KEEP; peerN++;
  }
}

// ---------------------------------------------------------------- ESP-NOW
static void onRx(const uint8_t* mac, const uint8_t* data, int len) {
  if (len <= 0 || len > 250) return;
  radioRxCount++;
  Rx r; memcpy(r.mac, mac, 6); r.len = (uint8_t)len; memcpy(r.data, data, len);
  if (xQueueSend(rxq, &r, 0) != pdTRUE) radioQueueDrops++;
}
#if defined(ESP_ARDUINO_VERSION_MAJOR) && ESP_ARDUINO_VERSION_MAJOR >= 3
static void rxCb(const esp_now_recv_info_t* i, const uint8_t* d, int n) { onRx(i->src_addr, d, n); }
#else
static void rxCb(const uint8_t* m, const uint8_t* d, int n) { onRx(m, d, n); }
#endif

static void startEspNow() {
  esp_now_deinit();
  radioInitResult = (int)esp_now_init();
  if (radioInitResult != ESP_OK) return;
  radioCallbackResult = (int)esp_now_register_recv_cb(rxCb);
  peerN = 0; peerNext = 0;   // esp_now_deinit dropped them; added again on demand
}

// ---------------------------------------------------------------- history log
static uint32_t lineId(const String& l) {
  return l.startsWith("{\"id\":") ? strtoul(l.c_str() + 6, nullptr, 10) : 0;
}
static void rotateCur(Cur& c) { if (c.part == 0) c.part = 1; else { c.part = 1; c.pos = 0; } }
static uint32_t logAppend(JsonDocument& r) {
  xSemaphoreTake(fsLock, portMAX_DELAY);
  File f = LittleFS.open(LOG0, FILE_APPEND);
  if (f && f.size() > LOG_PART) {
    f.close();
    LittleFS.remove(LOG1); LittleFS.rename(LOG0, LOG1);
    rotateCur(rpCur); logGen++;
    f = LittleFS.open(LOG0, FILE_APPEND);
  }
  uint32_t id = nextId++;
  if (f) {
    f.print("{\"id\":"); f.print(id); f.print(",\"up\":"); f.print((uint32_t)millis());
    f.print(",\"boot\":"); f.print(bootNo); f.print(",\"r\":"); serializeJson(r, f); f.print("}\n");
    f.close();
  }
  xSemaphoreGive(fsLock);
  return id;
}
// Up to `max` log lines with id > after, from cursor c onward (oldest first); c moves past them.
static int logRead(Cur& c, uint32_t after, String* out, int max) {
  int n = 0;
  xSemaphoreTake(fsLock, portMAX_DELAY);
  for (;;) {
    File f = LittleFS.open(c.part ? LOG1 : LOG0, FILE_READ);
    bool atEnd = true;
    if (f) {
      if (c.pos > f.size()) c.pos = 0;
      f.seek(c.pos);
      while (n < max && f.available()) {
        String l = f.readStringUntil('\n'); c.pos = f.position();
        if (l.length() && lineId(l) > after) out[n++] = l;
      }
      atEnd = !f.available(); f.close();
    }
    if (n >= max || !atEnd || c.part == 0) break;
    c.part = 0; c.pos = 0;
  }
  xSemaphoreGive(fsLock);
  return n;
}
// A stored line as the reading itself. A reading taken before the clock was
// known gets its time now, if the Hub has not restarted since (same boot).
static String logOut(const String& l, bool withId) {
  JsonDocument w;
  if (deserializeJson(w, l)) return "";
  JsonObject r = w["r"];
  if (r.isNull()) return "";
  if (r["ts"].isNull()) {
    if (timeKnown && (uint32_t)(w["boot"] | 0) == bootNo) r["ts"] = epochOffsetMs + (int64_t)(w["up"] | (uint32_t)0);
    else r["late"] = true;   // time unknown: the app says so
  }
  if (withId) { r["id"] = w["id"]; r["log"] = logTag; }
  String o; serializeJson(r, o); return o;
}
// ---------------------------------------------------------------- settings that must survive
/* Wi-Fi, the account key and the LAN token must survive power cuts,
   replugging and firmware updates. Two copies: NVS (Preferences) and a file
   in LittleFS, the same flash area as the readings (neither is touched by a
   firmware update; only "Erase everything" or "Clear" removes them). Every
   save is read back; if NVS cannot take it (full or damaged: seen on a
   DevKit whose NVS was full of an earlier sketch's data, error 0x1105),
   NVS is erased and every value written back. */
static const char* CFG_FILE = "/cfg.json";
static bool nvsFixed = false;
static void cfgBackup() {
  JsonDocument d;
  d["ssid"] = wifiSsid; d["pass"] = wifiPass; d["dname"] = devName; d["dkey"] = devKey; d["url"] = apiUrl;
  d["ltok"] = lanToken; d["ltag"] = logTag;
  if (!isnan(locLat)) { d["lat"] = locLat; d["lon"] = locLon; }
  xSemaphoreTake(fsLock, portMAX_DELAY);
  File f = LittleFS.open("/cfg.tmp", "w");
  if (f) { serializeJson(d, f); f.close(); LittleFS.remove(CFG_FILE); LittleFS.rename("/cfg.tmp", CFG_FILE); }
  xSemaphoreGive(fsLock);
}
static void nvsWriteAll() {
  prefs.putString("ssid", wifiSsid); prefs.putString("pass", wifiPass);
  prefs.putString("dname", devName); prefs.putString("dkey", devKey); prefs.putString("url", apiUrl);
  prefs.putString("ltok", lanToken); if (logTag.length()) prefs.putString("ltag", logTag);
  prefs.putUInt("upid", uploadedId); prefs.putUInt("boot", bootNo);
  if (!isnan(locLat)) { prefs.putDouble("lat", locLat); prefs.putDouble("lon", locLon); }
}
static void nvsRepair() {
  prefs.end();
  nvs_flash_erase(); nvs_flash_init();
  prefs.begin("gvhub", false);
  nvsWriteAll();
  nvsFixed = true;
}
static bool saveStr(const char* k, const String& v) {
  if (prefs.putString(k, v) == v.length() && prefs.getString(k, "") == v) return true;
  nvsRepair();
  return prefs.getString(k, "") == v;
}
// Fill anything NVS lost from the file copy.
static void cfgRestore() {
  xSemaphoreTake(fsLock, portMAX_DELAY);
  File f = LittleFS.open(CFG_FILE, "r");
  JsonDocument d; bool ok = f && !deserializeJson(d, f);
  if (f) f.close();
  xSemaphoreGive(fsLock);
  if (!ok) return;
  auto take = [&](String& v, const char* k) { String x = d[k] | ""; if (!v.length() && x.length()) { v = x; prefs.putString(k, v); } };
  take(wifiSsid, "ssid"); take(wifiPass, "pass"); take(devName, "dname"); take(devKey, "dkey"); take(apiUrl, "url"); take(lanToken, "ltok");
  String lt = d["ltag"] | ""; if (lt.length() == 8 && prefs.getString("ltag", "").length() != 8) prefs.putString("ltag", lt);
  if (isnan(locLat) && d["lat"].is<double>()) { locLat = d["lat"]; locLon = d["lon"]; prefs.putDouble("lat", locLat); prefs.putDouble("lon", locLon); }
}

static void logInit() {
  bootNo = prefs.getUInt("boot", 0) + 1; prefs.putUInt("boot", bootNo);
  logTag = prefs.getString("ltag", "");
  if (logTag.length() != 8) { char t[9]; snprintf(t, sizeof t, "%08lx", (unsigned long)esp_random()); logTag = t; prefs.putString("ltag", logTag); }
  uploadedId = prefs.getUInt("upid", 0);
  uint32_t mx = 0;
  for (const char* p : {LOG0, LOG1}) {
    File f = LittleFS.open(p, FILE_READ);
    if (!f) continue;
    while (f.available()) { uint32_t i = lineId(f.readStringUntil('\n')); if (i > mx) mx = i; }
    f.close();
    if (mx) break;   // h0 holds the newest; h1 only matters when h0 is empty
  }
  nextId = mx + 1;
  if (uploadedId > mx) { uploadedId = 0; prefs.putUInt("upid", 0); }
  // Readings queued by firmware before 1.2.1 move into the log, then the old queue goes.
  if (LittleFS.exists("/q.ndjson")) {
    File q = LittleFS.open("/q.ndjson", FILE_READ);
    while (q && q.available()) {
      String l = q.readStringUntil('\n');
      JsonDocument d; if (l.length() && !deserializeJson(d, l)) logAppend(d);
    }
    if (q) q.close();
    LittleFS.remove("/q.ndjson");
  }
}
static uint32_t unsent() { return devKey.length() && nextId - 1 > uploadedId ? nextId - 1 - uploadedId : 0; }

// ---------------------------------------------------------------- readings
static void handleReading(const uint8_t* mac, const gv::Header& h, const uint8_t* pl) {
  Dev* d = findDev(mac, true);
  if (!d) {
    // Every slot taken: say so (at most once a minute) instead of dropping it silently.
    static uint32_t saidFull = 0;
    if (!saidFull || millis() - saidFull > 60000) {
      saidFull = millis();
      JsonDocument j; j["t"] = "full"; j["dev"] = macStr(mac); j["max_dev"] = MAX_DEV; sendLine(j);
    }
    return;
  }
  addPeer(mac);
  bool dup = d->kind == h.kind && d->last_seq == h.seq && h.seq != 0;

  // ACK first (the node is waiting with its radio on), with any queued command.
  gv::AckPayload a{}; a.seq = h.seq; a.cmd = d->pending_cmd; a.probe = d->pending_probe; a.arg = d->pending_arg;
  uint8_t frame[64];
  size_t n = gv::build(frame, sizeof frame, gv::K_ACK, 0, 0, TEST_MODE_ACTIVE ? gv::F_TEST_MODE : 0, &a, sizeof a);
  if (esp_now_send(mac, frame, n) == ESP_OK && d->pending_cmd != gv::C_NONE) {
    JsonDocument j; j["t"] = "ack"; j["cmd"] = "calib"; j["ok"] = true; j["dev"] = macStr(mac);
    j["msg"] = "calibration step delivered to the device"; sendLine(j);
    d->pending_cmd = gv::C_NONE;
  }
  if (dup) return;   // the node did not hear our first ACK and sent again
  if (d->kind != h.kind) {           // slot reused by another kind of device: forget what was learned
    int k = d - devs; delete aiNode[k]; delete aiTag[k]; aiNode[k] = nullptr; aiTag[k] = nullptr;
  }

  d->kind = h.kind; d->flags = h.flags; d->last_seq = h.seq; d->last_ms = millis(); d->vbat = h.vbat_mv;

  JsonDocument doc;
  doc["t"] = "reading"; doc["hub"] = hubId; doc["dev"] = macStr(mac); doc["kind"] = kindName(h.kind);
  doc["seq"] = h.seq;
  int64_t ts = nowMs();
  if (ts > 0) doc["ts"] = ts; else doc["ts"] = nullptr;
  doc["vbat_mv"] = h.vbat_mv;
  doc["cal"] = (h.flags & gv::F_CALIBRATED) != 0;
  doc["testing"] = (h.flags & gv::F_TEST_MODE) != 0;
  if (!isnan(locLat)) { doc["lat"] = locLat; doc["lon"] = locLon; }
  JsonObject v = doc["v"].to<JsonObject>();
  if (h.kind == gv::K_NODE) {
    gv::NodePayload p; memcpy(&p, pl, sizeof p);
    setf(v, "dust_ugm3", p.dust_ugm3); setf(v, "dust_v", p.dust_v); setf(v, "t_air_c", p.t_air_c);
    setf(v, "rh_pct", p.rh_pct); setf(v, "p_hpa", p.p_hpa); setf(v, "lux", p.lux);
    setf(v, "t_globe_c", p.t_globe_c); setf(v, "wbgt_c", p.wbgt_c); setf(v, "soil_pct", p.soil_pct);
    v["soil_raw"] = p.soil_raw;
    d->a = p.dust_ugm3; d->b = p.wbgt_c; d->c = p.soil_pct;
    int k = d - devs;
    // Analytics memory only while there is room; the reading goes out either way.
    if (!aiNode[k] && ESP.getFreeHeap() > 45000) aiNode[k] = new (std::nothrow) gvai::NodeState();
    if (aiNode[k]) {
    gvai::NodeOut o = gvai::node(*aiNode[k], hoursNow(), p.dust_ugm3, p.t_air_c, p.rh_pct, p.t_globe_c,
                                 p.wbgt_c, p.soil_pct, h.vbat_mv);
    JsonObject ai = doc["ai"].to<JsonObject>();
    ai["air_band"] = o.air_band;
    setf(ai, "dust_z", o.dust_z); ai["dust_unusual"] = o.dust_unusual;
    setf(ai, "wbgt_1h", o.wbgt_1h); ai["heat_now"] = o.heat_now; ai["heat_1h"] = o.heat_1h;
    setf(ai, "soil_rate_h", o.soil_rate_h); setf(ai, "water_in_h", o.water_in_h);
    setf(ai, "batt_days", o.batt_days); ai["faults"] = o.faults;
    d->wbgt1h = o.wbgt_1h; d->dustOdd = o.dust_unusual; d->faults = o.faults;
    d->heatRising = !isnan(o.wbgt_1h) && o.wbgt_1h >= ALERT_WBGT && p.wbgt_c < ALERT_WBGT;
    }
  } else if (h.kind == gv::K_TAG) {
    gv::TagPayload p; memcpy(&p, pl, sizeof p);
    JsonArray sp = v["soil_pct"].to<JsonArray>(), sr = v["soil_raw"].to<JsonArray>();
    float mn = NAN;
    for (int i = 0; i < 3; i++) {
      if (isnan(p.soil_pct[i])) sp.add(nullptr); else sp.add(serialized(String(p.soil_pct[i], 1)));
      sr.add(p.soil_raw[i]);
      d->soil[i] = p.soil_pct[i];
      if (!isnan(p.soil_pct[i]) && (isnan(mn) || p.soil_pct[i] < mn)) mn = p.soil_pct[i];
    }
    setf(v, "t_soil_c", p.t_soil_c);
    v["has_t"] = (h.flags & gv::F_HAS_DS18B20) != 0;
    d->a = mn; d->b = p.t_soil_c;
    int k = d - devs;
    if (!aiTag[k] && ESP.getFreeHeap() > 45000) aiTag[k] = new (std::nothrow) gvai::TagState();
    if (aiTag[k]) {
    gvai::TagOut o = gvai::tag(*aiTag[k], hoursNow(), p.soil_pct, p.soil_raw, p.t_soil_c, h.vbat_mv);
    JsonObject ai = doc["ai"].to<JsonObject>();
    JsonArray rr = ai["rate_h"].to<JsonArray>();
    for (int i = 0; i < 3; i++) { if (isnan(o.rate_h[i])) rr.add(nullptr); else rr.add(serialized(String(o.rate_h[i], 2))); }
    setf(ai, "water_in_h", o.water_in_h); ai["driest"] = o.driest; ai["need"] = o.need;
    setf(ai, "batt_days", o.batt_days); ai["faults"] = o.faults;
    d->need = !strcmp(o.need, "now") ? 2 : !strcmp(o.need, "soon") ? 1 : 0;
    d->waterIn = o.water_in_h; d->faults = o.faults;
    }
  } else if (h.kind == gv::K_PEN) {
    gv::PenPayload p; memcpy(&p, pl, sizeof p);
    v["dt_ms"] = p.dt_ms; v["n"] = p.n; setf(v, "peak_ci_kpa", p.peak_ci_kpa);
    JsonArray fa = v["force_n"].to<JsonArray>();
    for (int i = 0; i < p.n && i < gv::PEN_MAX; i++) fa.add(serialized(String(p.force_dn[i] / 10.0f, 1)));
    d->a = p.peak_ci_kpa;
    gvai::PenOut o = gvai::pen(p.force_dn, p.n < gv::PEN_MAX ? p.n : gv::PEN_MAX, p.peak_ci_kpa);
    JsonObject ai = doc["ai"].to<JsonObject>();
    ai["compaction"] = o.compaction; ai["stone"] = o.stone; setf(ai, "layer_frac", o.layer_frac); ai["valid"] = o.valid;
    d->stone = o.stone;
  }
  uint32_t id = logAppend(doc);
  String js; serializeJson(doc, js);
  recent[recentHead] = js; recentId[recentHead] = id; recentHead = (recentHead + 1) % RECENT_MAX;
  doc["id"] = id; doc["log"] = logTag;
  sendLine(doc);
}

static void handlePacket(const Rx& r) {
  gv::Header h; size_t pl;
  const uint8_t* p = gv::parse(r.data, r.len, h, pl);
  if (!p) { radioBadFrames++; return; }
  if (h.kind == gv::K_HELLO) {
    radioHelloCount++;
    addPeer(r.mac);
    gv::PairPayload pp{}; pp.channel = channel; pp.interval_s = 0;
    uint8_t frame[32];
    size_t n = gv::build(frame, sizeof frame, gv::K_PAIR, 0, 0, 0, &pp, sizeof pp);
    esp_now_send(r.mac, frame, n);
    JsonDocument j; j["t"] = "paired"; j["dev"] = macStr(r.mac); sendLine(j);
  } else if (h.kind == gv::K_NODE || h.kind == gv::K_TAG || h.kind == gv::K_PEN) {
    handleReading(r.mac, h, p);
  }
}

// ---------------------------------------------------------------- app commands
static const char* wifiErr() {
  switch (wifiReason) {
    case 0: return nullptr;
    case WIFI_REASON_NO_AP_FOUND: return "not_found";
    case WIFI_REASON_AUTH_FAIL: case WIFI_REASON_4WAY_HANDSHAKE_TIMEOUT: case WIFI_REASON_HANDSHAKE_TIMEOUT:
    case WIFI_REASON_AUTH_EXPIRE: case WIFI_REASON_MIC_FAILURE: return "wrong_password";
    default: return "failed";
  }
}
static void sendHello() {
  JsonDocument d;
  d["t"] = "hello"; d["fw"] = FW; d["hub"] = hubId;
  d["wifi"] = !wifiSsid.length() ? "off" : (WiFi.status() == WL_CONNECTED ? "ok" : "connecting");
  d["channel"] = channel; d["key"] = devKey.length() > 0; d["time"] = timeKnown;
  if (WiFi.status() == WL_CONNECTED) d["ip"] = WiFi.localIP().toString(); else d["ip"] = nullptr;
  if (wifiSsid.length() && WiFi.status() != WL_CONNECTED && wifiErr()) { d["wifi_err"] = wifiErr(); d["wifi_code"] = wifiReason; }
  if (wifiSsid.length()) d["ssid"] = wifiSsid;   // the name only, never the password
  if (nvsFixed) d["nvs_fixed"] = true;
  d["lan_token"] = lanToken;
  d["queued"] = unsent(); d["log"] = logTag; d["last_id"] = nextId - 1;
  int used = 0; for (auto& x : devs) if (x.used) used++;
  d["devices"] = used; d["max_dev"] = MAX_DEV;
  d["radio_rx"] = radioRxCount; d["radio_dropped"] = radioQueueDrops;
  d["radio_bad"] = radioBadFrames; d["radio_hello"] = radioHelloCount;
  d["radio_init"] = radioInitResult; d["radio_callback"] = radioCallbackResult;
  if (isnan(locLat)) d["loc"] = nullptr; else { JsonArray l = d["loc"].to<JsonArray>(); l.add(locLat); l.add(locLon); }
  sendLine(d);
}
static void sendDevices() {
  JsonDocument d; d["t"] = "devices";
  JsonArray a = d["list"].to<JsonArray>();
  for (auto& x : devs) if (x.used) {
    JsonObject o = a.add<JsonObject>();
    o["dev"] = macStr(x.mac); o["kind"] = kindName(x.kind);
    o["age_s"] = (millis() - x.last_ms) / 1000; o["vbat_mv"] = x.vbat; o["pending"] = x.pending_cmd != gv::C_NONE;
  }
  sendLine(d);
}

static uint32_t wifiTryAt = 0;
static void startWifi() {
  wifiReason = 0; wifiTryAt = millis();
  WiFi.disconnect(true);
  if (wifiSsid.length()) {
    WiFi.mode(WIFI_STA);
    WiFi.setAutoReconnect(true);
    WiFi.begin(wifiSsid.c_str(), wifiPass.c_str());
  } else {
    WiFi.mode(WIFI_STA);
    channel = 1;
    esp_wifi_set_promiscuous(true); esp_wifi_set_channel(channel, WIFI_SECOND_CHAN_NONE); esp_wifi_set_promiscuous(false);
  }
  startEspNow();
}

// ---------------------------------------------------------------- self-test
// Run from the app's Setup: each part is shown working in turn so a loose
// wire is obvious. It runs inside loop() a step at a time, so radio packets,
// USB and Wi-Fi keep being served while it plays (about 4 s).
static uint8_t testWhat = 0;      // bit 1 LED, 2 LCD, 4 buzzer
static uint32_t testStart = 0; static int testStep = -1;
static const uint32_t TEST_MS = 4200;
static void startTest(const String& w) {
  testWhat = w == "led" ? 1 : w == "lcd" ? 2 : w == "buzzer" ? 4 : w == "all" ? 7 : 0;
  testStart = millis(); testStep = -1;
}
static bool runTest() {
  if (!testWhat) return false;
  uint32_t t = millis() - testStart;
  if (t >= TEST_MS) {
    testWhat = 0; testStep = -1; digitalWrite(PIN_BUZ, 0); rgb(0, 0, 0);
    extern uint32_t lcdNext; lcdNext = 0;   // the normal screen comes straight back
    return false;
  }
  int step = t / 600;                      // 0..6
  if (testWhat & 4) digitalWrite(PIN_BUZ, (t < 150) || (t >= 300 && t < 450) || (t >= 600 && t < 900));
  if (step == testStep) return true;
  testStep = step;
  if (testWhat & 1) {
    static const bool C[7][3] = {{1,0,0},{0,1,0},{0,0,1},{1,1,1},{1,1,0},{0,1,1},{0,0,0}};
    rgb(C[step][0], C[step][1], C[step][2]);
  } else rgb(0, 0, 0);
  if (testWhat & 2) {
    char l1[17], l2[17];
    if (step < 2) { snprintf(l1, sizeof l1, "LCD TEST  1/3"); snprintf(l2, sizeof l2, "every box lit:"); }
    else if (step < 4) { memset(l1, 0xFF, 16); memset(l2, 0xFF, 16); l1[16] = l2[16] = 0; }   // all pixels on
    else if (step < 6) { snprintf(l1, sizeof l1, "ABCDEFGHIJKLMNOP"); snprintf(l2, sizeof l2, "0123456789!?%%&*#"); }
    else { snprintf(l1, sizeof l1, "LCD TEST  DONE"); snprintf(l2, sizeof l2, "all OK? see app"); }
    lcd.setCursor(0, 0); lcd.print(l1); for (int i = strlen(l1); i < 16; i++) lcd.print(' ');
    lcd.setCursor(0, 1); lcd.print(l2); for (int i = strlen(l2); i < 16; i++) lcd.print(' ');
  } else if (step == 0) {
    lcd.setCursor(0, 0); lcd.print("SELF-TEST       ");
    lcd.setCursor(0, 1); lcd.print((testWhat & 1) ? (testWhat & 4 ? "light + buzzer  " : "status light    ") : "buzzer          ");
  }
  return true;
}

static void handleCommand(const String& line) {
  JsonDocument d;
  if (deserializeJson(d, line)) { ackApp("?", false, "not JSON"); return; }
  String c = d["cmd"] | "";
  if (c == "hello") { sendHello(); sendDevices(); }
  else if (c == "devices") sendDevices();
  else if (c == "scan") {
    // Networks the Hub can hear (2.4 GHz only: the ESP32 has no 5 GHz radio).
    int n = WiFi.scanNetworks(false, false);
    JsonDocument o; o["t"] = "networks";
    JsonArray a = o["list"].to<JsonArray>();
    for (int i = 0; i < n && a.size() < 20; i++) {
      String id = WiFi.SSID(i); if (!id.length()) continue;
      bool dup = false; for (JsonObject x : a) if (id == (const char*)(x["ssid"] | "")) { dup = true; break; }
      if (dup) continue;   // results come strongest first
      JsonObject x = a.add<JsonObject>();
      x["ssid"] = id; x["rssi"] = WiFi.RSSI(i); x["ch"] = WiFi.channel(i); x["open"] = WiFi.encryptionType(i) == WIFI_AUTH_OPEN;
    }
    WiFi.scanDelete();
    sendLine(o);
  }
  else if (c == "since") {
    // Replay what the app has not seen, a few lines per loop (radio keeps running).
    String lg = d["log"] | "";
    rpSince = lg == logTag ? (uint32_t)(d["id"] | 0) : 0;
    rpCur = Cur(); rpOn = true;
  }
  else if (c == "time") {
    int64_t ms = d["ms"] | (int64_t)0;
    if (ms > 1600000000000LL) { epochOffsetMs = ms - (int64_t)millis(); timeKnown = true; ackApp("time", true, "clock set"); }
    else ackApp("time", false, "bad time");
  }
  else if (c == "loc") {
    locLat = d["lat"] | NAN; locLon = d["lon"] | NAN;
    prefs.putDouble("lat", locLat); prefs.putDouble("lon", locLon); cfgBackup();
    ackApp("loc", !isnan(locLat), "kit location stored");
  }
  else if (c == "wifi") {
    wifiSsid = d["ssid"] | ""; wifiPass = d["pass"] | "";
    bool saved = saveStr("ssid", wifiSsid) && saveStr("pass", wifiPass);
    cfgBackup();
    startWifi();
    ackApp("wifi", saved, !saved ? "joining now, but the Hub could not save the Wi-Fi details; it will forget them when unplugged"
                         : wifiSsid.length() ? "saved on the Hub (kept when unplugged); joining" : "Wi-Fi off");
  }
  else if (c == "key") {
    devName = d["device"] | ""; devKey = d["key"] | ""; apiUrl = d["url"] | "";
    bool ok = devName.length() && devKey.length() >= 32 && apiUrl.startsWith("https://");
    if (ok) { ok = saveStr("dname", devName) && saveStr("dkey", devKey) && saveStr("url", apiUrl); cfgBackup(); }
    ackApp("key", ok, ok ? "device key stored" : "key rejected");
  }
  else if (c == "testmode") {
    bool on = d["on"] | false;
    testModeStarted = on ? (millis() ? millis() : 1) : 0;
    ackApp("testmode", true, on ? "testing mode requested for 10 minutes; sleeping tags join at their next report" : "testing mode stopped; tags leave on their next report");
  }
  else if (c == "calib") {
    Dev* x = findDevStr(d["dev"] | "");
    String w = d["what"] | "";
    uint8_t cmd = w == "soil_dry" ? gv::C_SOIL_DRY : w == "soil_wet" ? gv::C_SOIL_WET : w == "dust_zero" ? gv::C_DUST_ZERO :
                  w == "pen_tare" ? gv::C_PEN_TARE : w == "pen_scale" ? gv::C_PEN_SCALE : w == "reset" ? gv::C_RESET_CAL : gv::C_NONE;
    if (!x || cmd == gv::C_NONE) { ackApp("calib", false, "unknown device or step"); return; }
    x->pending_cmd = cmd; x->pending_probe = d["probe"] | 0; x->pending_arg = d["grams"] | 0.0f;
    ackApp("calib", true, "queued; it is sent when the device next reports");
  }
  else if (c == "forget") {
    prefs.clear(); wifiSsid = wifiPass = devKey = devName = apiUrl = ""; locLat = locLon = NAN;
    xSemaphoreTake(fsLock, portMAX_DELAY);
    LittleFS.remove("/q.ndjson"); LittleFS.remove(LOG0); LittleFS.remove(LOG1); LittleFS.remove(CFG_FILE);
    xSemaphoreGive(fsLock);
    nextId = 1; uploadedId = 0; rpOn = false; upCur = Cur(); rpCur = Cur(); logGen++;
    { char t[9]; snprintf(t, sizeof t, "%08lx", (unsigned long)esp_random()); logTag = t; prefs.putString("ltag", logTag); }
    prefs.putUInt("boot", bootNo);
    lanToken = newToken(); prefs.putString("ltok", lanToken);   // anyone who had the old token loses access
    for (auto& x : recent) x = "";
    cfgBackup(); startWifi(); ackApp("forget", true, "Wi-Fi, key, location and stored readings cleared; new LAN token");
  }
  else if (c == "test") {
    String w = d["what"] | "all";
    startTest(w);
    ackApp("test", testWhat != 0, testWhat ? "self-test running: watch the light, listen for 3 beeps, read the screen" : "unknown test");
  }
  else ackApp(c.c_str(), false, "unknown command");
}

// ---------------------------------------------------------------- upload task
static String hmacHex(const String& key, const String& body) {
  uint8_t out[32];
  const mbedtls_md_info_t* md = mbedtls_md_info_from_type(MBEDTLS_MD_SHA256);
  mbedtls_md_hmac(md, (const uint8_t*)key.c_str(), key.length(), (const uint8_t*)body.c_str(), body.length(), out);
  char hex[65];
  for (int i = 0; i < 32; i++) sprintf(hex + i * 2, "%02x", out[i]);
  return String(hex);
}

static void uploadTask(void*) {
  uint32_t last = 0;
  for (;;) {
    vTaskDelay(pdMS_TO_TICKS(2000));
    if (WiFi.status() == WL_CONNECTED) {
      if (channel != WiFi.channel()) channel = WiFi.channel();   // nodes re-pair onto it by themselves
      if (!timeKnown) {
        configTime(0, 0, "pool.ntp.org", "time.google.com");
        struct tm t;
        if (getLocalTime(&t, 3000)) {
          epochOffsetMs = (int64_t)time(nullptr) * 1000LL - (int64_t)millis(); timeKnown = true;
        }
      }
    }
    if (!devKey.length() || WiFi.status() != WL_CONNECTED || millis() - last < UPLOAD_EVERY_MS) continue;
    last = millis();

    // The oldest readings not yet sent, straight from the history log.
    String lines[UPLOAD_BATCH];
    uint32_t gen0 = logGen;
    Cur c = upCur;
    int n = logRead(c, uploadedId, lines, UPLOAD_BATCH);
    // Nothing new: still check in every 5 minutes (an empty, signed batch), so
    // the owner's app can tell the Hub is online when no module is reporting.
    static uint32_t lastBeat = 0;
    if (!n) {
      if (logGen == gen0) upCur = c;
      if (lastBeat && millis() - lastBeat < 300000UL) continue;
    }
    lastBeat = millis();

    // lan_ip / lan_token ride inside the signed body, so the owner's app can
    // find and read this Hub directly on the same network.
    String body = "{\"device\":\"" + devName + "\",\"fw\":\"" + FW + "\",\"lan_ip\":\"" +
                  WiFi.localIP().toString() + "\",\"lan_token\":\"" + lanToken + "\",\"readings\":[";
    bool firstR = true;
    for (int i = 0; i < n; i++) { String o = logOut(lines[i], false); if (!o.length()) continue; if (!firstR) body += ','; firstR = false; body += o; }
    body += "]}";

    // TLS without certificate pinning: readings are not secret, and every
    // batch is HMAC-signed with the device key, so a man in the middle can
    // read them but cannot forge or alter them (the server rejects a bad
    // signature). Replays are dropped server-side by (device, dev, seq, ts).
    WiFiClientSecure cli; cli.setInsecure();
    HTTPClient http;
    http.setTimeout(15000);
    if (!http.begin(cli, apiUrl + "/field/readings")) continue;
    http.addHeader("Content-Type", "application/json");
    http.addHeader("X-Device", devName);
    http.addHeader("X-Signature", hmacHex(devKey, body));
    int code = http.POST(body);
    http.end();
    JsonDocument j; j["t"] = "sync"; j["code"] = code; j["sent"] = n; sendLine(j);
    if (code >= 200 && code < 300 && n) {
      uploadedId = lineId(lines[n - 1]); prefs.putUInt("upid", uploadedId);
      upCur = logGen == gen0 ? c : Cur();   // the files rotated meanwhile: find our place by id
    } else if (code == 401 || code == 403) {
      // Key revoked or wrong: stop retrying until the app sends a new one.
      devKey = "";
    }
  }
}

// ---------------------------------------------------------------- local network
static String newToken() {
  char t[33];
  for (int i = 0; i < 16; i++) snprintf(t + 2 * i, 3, "%02x", (unsigned)(esp_random() & 0xff));
  return String(t);
}
static void cors() {
  web.sendHeader("Access-Control-Allow-Origin", "*");
  web.sendHeader("Access-Control-Allow-Headers", "X-GV-Token, Content-Type");
  web.sendHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  web.sendHeader("Access-Control-Allow-Private-Network", "true");
  web.sendHeader("Cache-Control", "no-store");
}
static void webHello() {
  cors();
  String b = "{\"hub\":\"" + hubId + "\",\"fw\":\"" + FW + "\",\"log\":\"" + logTag + "\",\"ip\":\"" + WiFi.localIP().toString() + "\"}";
  web.send(200, "application/json", b);
}
// Constant-time compare: the token is the only thing between the LAN and the kit's data.
static bool tokenOk() {
  String t = web.header("X-GV-Token");
  bool ok = t.length() == lanToken.length() && lanToken.length() == 32;
  uint8_t diff = 0;
  for (size_t i = 0; ok && i < 32; i++) diff |= (uint8_t)(t[i] ^ lanToken[i]);
  if (!ok || diff) { web.send(401, "application/json", "{\"error\":\"token\"}"); return false; }
  return true;
}
// The Hub and every module it knows, for the app's kit status over Wi-Fi
// (the same fields as the USB "hello" and "devices" lines).
// Setup from the app on the same Wi-Fi (1.2.5+): only the commands that are
// safe to take from the local network. Wi-Fi details, the account key and
// "forget" still need USB.
static void handleCommand(const String& line);
static void webCmd() {
  cors();
  if (!tokenOk()) return;
  String body = web.arg("plain");
  JsonDocument d;
  if (body.length() > 400 || deserializeJson(d, body)) { web.send(400, "application/json", "{\"ok\":false,\"error\":\"bad request\"}"); return; }
  String c = d["cmd"] | "";
  if (c != "test" && c != "testmode" && c != "calib" && c != "devices") { web.send(403, "application/json", "{\"ok\":false,\"error\":\"needs USB\"}"); return; }
  handleCommand(body);
  web.send(200, "application/json", "{\"ok\":true}");
}
static void webDevices() {
  cors();
  if (!tokenOk()) return;
  JsonDocument d;
  d["hub"] = hubId; d["fw"] = FW; d["ip"] = WiFi.localIP().toString(); d["rssi"] = WiFi.RSSI();
  d["up_s"] = millis() / 1000; d["key"] = devKey.length() > 0; d["queued"] = unsent();
  d["time"] = timeKnown; d["max_dev"] = MAX_DEV;
  JsonArray a = d["list"].to<JsonArray>();
  int used = 0;
  for (auto& x : devs) if (x.used) {
    used++;
    JsonObject o = a.add<JsonObject>();
    o["dev"] = macStr(x.mac); o["kind"] = kindName(x.kind);
    o["age_s"] = (millis() - x.last_ms) / 1000; o["vbat_mv"] = x.vbat; o["pending"] = x.pending_cmd != gv::C_NONE;
  }
  d["devices"] = used;
  String b; serializeJson(d, b);
  web.send(200, "application/json", b);
}
static void webReadings() {
  cors();
  if (!tokenOk()) return;
  uint32_t since = web.hasArg("since") ? strtoul(web.arg("since").c_str(), nullptr, 10) : 0;
  if (web.hasArg("log") && web.arg("log") != logTag) since = 0;   // the Hub was cleared
  uint32_t oldestMem = 0;
  for (int k = 0; k < RECENT_MAX; k++) if (recent[k].length() && (!oldestMem || recentId[k] < oldestMem)) oldestMem = recentId[k];
  String b = "{\"hub\":\"" + hubId + "\",\"log\":\"" + logTag + "\",\"next\":" + String(nextId) + ",\"readings\":[";
  bool first = true, more = false;
  if (oldestMem && since + 1 >= oldestMem) {
    for (int k = 0; k < RECENT_MAX; k++) {            // oldest first
      int i = (recentHead + k) % RECENT_MAX;
      if (!recent[i].length() || recentId[i] <= since) continue;
      if (!first) b += ',';
      first = false;
      b += "{\"id\":" + String(recentId[i]) + ",\"r\":" + recent[i] + "}";
    }
  } else {
    // Older than memory holds: page through the log, 60 at a time.
    static String page[60]; Cur c;
    int n = logRead(c, since, page, 60);
    more = n == 60;
    for (int i = 0; i < n; i++) {
      String o = logOut(page[i], false); if (!o.length()) continue;
      if (!first) b += ',';
      first = false;
      b += "{\"id\":" + String(lineId(page[i])) + ",\"r\":" + o + "}";
      page[i] = "";
    }
  }
  b += "],\"more\":" + String(more ? "true" : "false") + "}";
  web.send(200, "application/json", b);
}
static void webStart() {
  if (webUp) return;
  static const char* hdrs[] = {"X-GV-Token"};
  web.collectHeaders(hdrs, 1);
  web.on("/api/hello", HTTP_GET, webHello);
  web.on("/api/readings", HTTP_GET, webReadings);
  web.on("/api/readings", HTTP_OPTIONS, [] { cors(); web.send(204); });
  web.on("/api/devices", HTTP_GET, webDevices);
  web.on("/api/cmd", HTTP_POST, webCmd);
  web.on("/api/cmd", HTTP_OPTIONS, [] { cors(); web.send(204); });
  web.on("/api/devices", HTTP_OPTIONS, [] { cors(); web.send(204); });
  web.on("/api/hello", HTTP_OPTIONS, [] { cors(); web.send(204); });
  web.onNotFound([] { cors(); web.send(404, "application/json", "{\"error\":\"not found\"}"); });
  web.begin();
  webUp = true;
}

// ---------------------------------------------------------------- display
uint32_t lcdNext = 0; static int lcdIdx = 0;
static void updateDisplay() {
  if (runTest()) return;
  uint32_t now = millis();
  bool alert = false, stale = false, warn = false; int count = 0;
  bool waterSoon = false, heatSoon = false; uint16_t faults = 0; bool stone = false, dustOdd = false;
  for (auto& d : devs) if (d.used) {
    count++;
    if (d.need == 1) waterSoon = true;
    if (d.heatRising) heatSoon = true;
    if (d.dustOdd) dustOdd = true;
    if (d.stone && now - d.last_ms < 600000UL) stone = true;
    faults |= d.faults;
    uint32_t expect = d.kind == gv::K_NODE ? 300000UL : d.kind == gv::K_TAG ? 900000UL : 0;
    if (expect && now - d.last_ms > expect * 2 + 60000) stale = true;
    if (d.kind == gv::K_NODE && ((!isnan(d.a) && d.a > ALERT_PM) || (!isnan(d.b) && d.b > ALERT_WBGT))) alert = true;
    if ((d.kind == gv::K_NODE && !isnan(d.c) && d.c < ALERT_SOIL) || (d.kind == gv::K_TAG && !isnan(d.a) && d.a < ALERT_SOIL)) alert = true;
    if (d.vbat && d.vbat < ALERT_VBAT) alert = true;
  }
  // Amber is also the early warning: the analytics see trouble coming before a limit is crossed.
  warn = waterSoon || heatSoon || dustOdd || stone || faults;
  if (alert) rgb(1, 0, 0); else if (stale || warn) rgb(1, 1, 0); else if (count) rgb(0, 1, 0); else rgb(0, 0, 1);
  static uint32_t buzzLast = 0;
  if (alert && now - buzzLast > 600000UL) { buzzLast = now; for (int i = 0; i < 3; i++) { digitalWrite(PIN_BUZ, 1); delay(120); digitalWrite(PIN_BUZ, 0); delay(120); } }

  if (now < lcdNext) return;
  lcdNext = now + 3000;
  char l1[17], l2[17];
  // Every third screen is what the analytics say, when they say anything.
  static uint8_t turn = 0;
  bool insight = count && (warn || heatSoon) && (++turn % 3 == 0);
  if (insight) {
    if (waterSoon && heatSoon) { snprintf(l1, sizeof l1, "WATER SAPLINGS"); snprintf(l2, sizeof l2, "before the heat"); }
    else if (waterSoon) {
      float h = NAN; for (auto& x : devs) if (x.used && x.need == 1 && (isnan(h) || x.waterIn < h)) h = x.waterIn;
      snprintf(l1, sizeof l1, "SAPLING DRYING"); snprintf(l2, sizeof l2, "water in ~%.0f h", isnan(h) ? 0.0f : h);
    }
    else if (heatSoon) {
      float w = NAN; for (auto& x : devs) if (x.used && x.heatRising) w = x.wbgt1h;
      snprintf(l1, sizeof l1, "HEAT RISING"); snprintf(l2, sizeof l2, "WBGT %.0f in 1 h", isnan(w) ? 0.0f : w);
    }
    else if (dustOdd) { snprintf(l1, sizeof l1, "DUST UNUSUAL"); snprintf(l2, sizeof l2, "for this site"); }
    else if (stone) { snprintf(l1, sizeof l1, "PEN HIT A STONE"); snprintf(l2, sizeof l2, "push again nearby"); }
    else { snprintf(l1, sizeof l1, "CHECK A SENSOR"); snprintf(l2, sizeof l2, "see app: code %u", (unsigned)faults); }
  } else if (!count) {
    snprintf(l1, sizeof l1, "GREEN VISION HUB");
    snprintf(l2, sizeof l2, "Waiting: %s", WiFi.status() == WL_CONNECTED ? "WiFi" : "radio");
  } else {
    int k = 0; Dev* d = nullptr;
    for (auto& x : devs) if (x.used && k++ == lcdIdx % count) d = &x;
    lcdIdx++;
    uint32_t age = (now - d->last_ms) / 60000;
    String id = macStr(d->mac).substring(8);
    if (d->kind == gv::K_NODE) {
      snprintf(l1, sizeof l1, "NODE PM%-4.0fWB%.0f", isnan(d->a) ? -1.0f : d->a, isnan(d->b) ? -1.0f : d->b);
      snprintf(l2, sizeof l2, "Soil %3.0f%% %3lum", isnan(d->c) ? -1.0f : d->c, (unsigned long)age);
    } else if (d->kind == gv::K_TAG) {
      // All three probes, so one probe left out of the soil does not hide the others.
      snprintf(l1, sizeof l1, "TAG %s %3lu min", id.c_str(), (unsigned long)age);
      char pr[3][6];
      for (int i = 0; i < 3; i++) {
        if (isnan(d->soil[i])) snprintf(pr[i], sizeof pr[i], "  -- ");
        else snprintf(pr[i], sizeof pr[i], "%3.0f%% ", d->soil[i]);
      }
      snprintf(l2, sizeof l2, "%s%s%s", pr[0], pr[1], pr[2]);
    } else {
      snprintf(l1, sizeof l1, "PEN %5.0f kPa", isnan(d->a) ? -1.0f : d->a);
      snprintf(l2, sizeof l2, "last push %3lum", (unsigned long)age);
    }
  }
  lcd.setCursor(0, 0); lcd.print(l1); for (int i = strlen(l1); i < 16; i++) lcd.print(' ');
  lcd.setCursor(0, 1); lcd.print(l2); for (int i = strlen(l2); i < 16; i++) lcd.print(' ');
}

// ---------------------------------------------------------------- main
void setup() {
  WiFi.onEvent([](WiFiEvent_t e, WiFiEventInfo_t info) {
    if (e == ARDUINO_EVENT_WIFI_STA_DISCONNECTED) {
      uint8_t r = info.wifi_sta_disconnected.reason;
      if (r != wifiReason) { wifiReason = r; wifiReasonNew = true; }
    } else if (e == ARDUINO_EVENT_WIFI_STA_GOT_IP) { wifiReason = 0; }
  });
  Serial.begin(115200);
  pinMode(PIN_R, OUTPUT); pinMode(PIN_G, OUTPUT); pinMode(PIN_B, OUTPUT); pinMode(PIN_BUZ, OUTPUT);
  rgb(0, 0, 1);
  Wire.begin(21, 22);
  lcd.init(); lcd.backlight();
  lcd.setCursor(0, 0); lcd.print("GREEN VISION HUB");
  lcd.setCursor(0, 1); lcd.print("Starting...");

  fsLock = xSemaphoreCreateMutex();
  LittleFS.begin(true);
  rxq = xQueueCreate(16, sizeof(Rx));

  prefs.begin("gvhub", false);
  wifiSsid = prefs.getString("ssid", ""); wifiPass = prefs.getString("pass", "");
  devName = prefs.getString("dname", ""); devKey = prefs.getString("dkey", ""); apiUrl = prefs.getString("url", "");
  locLat = prefs.getDouble("lat", NAN); locLon = prefs.getDouble("lon", NAN);
  lanToken = prefs.getString("ltok", "");
  cfgRestore();                                        // NVS lost something: take it from the file copy
  if (prefs.putUInt("hc", esp_random()) != 4) nvsRepair();   // NVS cannot be written: repair it now, not when Wi-Fi is saved
  if (lanToken.length() != 32) { lanToken = newToken(); saveStr("ltok", lanToken); }
  logInit();
  cfgBackup();

  // The ID comes from the chip's own MAC (eFuse). WiFi.macAddress() read
  // all zeros here on core 3.x - the interface had not started yet - so
  // every Hub called itself hub-000000 (found flashing a DevKit, 2026-12-07).
  WiFi.persistent(false);   // the driver must not keep its own copy in NVS (it filled NVS); the Hub keeps its own
  uint8_t m[6]; WiFi.mode(WIFI_STA); esp_read_mac(m, ESP_MAC_WIFI_STA);
  char id[16]; snprintf(id, sizeof id, "hub-%02x%02x%02x", m[3], m[4], m[5]); hubId = id;

  startWifi();
  xTaskCreatePinnedToCore(uploadTask, "upload", 12288, nullptr, 1, nullptr, 0);
  sendHello();
}

void loop() {
  Rx r;
  while (xQueueReceive(rxq, &r, 0) == pdTRUE) handlePacket(r);

  static String line;
  while (Serial.available()) {
    char ch = (char)Serial.read();
    if (ch == '\n') { line.trim(); if (line.length()) handleCommand(line); line = ""; }
    else if (line.length() < 512) line += ch;
  }
  // After Wi-Fi connects the radio moves to the router's channel; restart
  // ESP-NOW there so PAIR replies carry the right channel.
  static wl_status_t lastWs = WL_IDLE_STATUS;
  wl_status_t ws = WiFi.status();
  // Not on Wi-Fi for 2 minutes (router off, power cut, out of range): start over, forever.
  if (wifiSsid.length() && ws != WL_CONNECTED && millis() - wifiTryAt > 120000UL) startWifi();
  if (wifiReasonNew) { wifiReasonNew = false; if (ws != WL_CONNECTED) sendHello(); }   // the app shows why it is not joining
  if (ws != lastWs) {
    lastWs = ws;
    if (ws == WL_CONNECTED) {
      channel = WiFi.channel(); startEspNow();
      webStart();
      MDNS.end();
      if (MDNS.begin(hubId.c_str())) MDNS.addService("http", "tcp", 80);
    }
    sendHello();
  }
  if (webUp) web.handleClient();

  if (rpOn) {
    String bl[6];
    int n = logRead(rpCur, rpSince, bl, 6);
    for (int i = 0; i < n; i++) {
      String o = logOut(bl[i], true);
      if (o.length()) { Serial.print(o); Serial.write('\n'); }
      rpSince = lineId(bl[i]);
    }
    if (n < 6) { rpOn = false; JsonDocument j; j["t"] = "replay_done"; j["last"] = nextId - 1; j["log"] = logTag; sendLine(j); }
  }

  updateDisplay();
  delay(5);
}
