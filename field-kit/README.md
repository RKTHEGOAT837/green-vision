# Green Vision field kit: firmware

Firmware for the four kit modules designed in `GreenVision Techfest/3d_design/kit/`. The wiring is in `circuits.html` there. Its pin maps (`make_circuits.py`) are the source of truth; `nodes.html` is an older design.

| Module | Board | Source | Reports |
|---|---|---|---|
| Hub | ESP32 DevKit V1 (CH340C) | `src/hub/` | receives everything, LCD + RGB + buzzer, USB to the app, Wi-Fi sync |
| Field Node | ESP32-C3 Super Mini | `src/node/` | dust (GP2Y1010), air temp/RH (AHT20), pressure (BMP280), light (BH1750), globe temp (DS18B20) → WBGT, soil; every 5 min |
| Sapling Tag A / B | ESP32-C3 Super Mini | `src/tag/` | 3 soil probes, battery, soil temp (Tag A only); every 15 min |
| Sapling Tag A (ESP32 Dev Module) | Original ESP32 DevKit V1 / ESP32-WROOM-32 | `src/tag/` | Same Tag A measurements with the wiring below |
| Penetrometer | ESP32-C3 Super Mini + HX711 | `src/pen/` | force profile and peak cone index of each push |

The shared code is in `lib/gvkit/`:

- `gv_packet`: the radio packet format.
- `gv_convert`: sensor maths, unit-tested.
- `gv_link`: pairing and send with ACK.
- `gv_calib`: calibration stored in flash.

## How data flows

```
Node / Tags / Pen  --ESP-NOW-->  Hub  --USB (JSON lines)-->  Green Vision desktop app (Field kit tab)
                                  |--local Wi-Fi (port 80, LAN token)-->  the app on the same Wi-Fi or hotspot
                                  \--Wi-Fi, HMAC-signed-->  Green Vision API /field/readings --> your account
```

Every kit feature in the app needs a signed-in Green Vision account with the kit activated on it: enter the code from the card in the box (GV-XXXX-XXXX-XXXX-XXXX) in the Field kit tab or in Your account. One code, one account.

- **Pairing:** a module that has never paired broadcasts HELLO on channels 1–13. The Hub answers with its channel, and the module stores it.
- **Wake cycle:** each wake the module sends one packet and waits for the Hub's ACK, retrying up to 3 times. If all 3 fail, it re-pairs once.
- **Calibration:** the app queues the step on the Hub. The Hub sends it inside the ACK the next time that module reports.
- **How many modules:** one Hub takes up to 48 modules (firmware 1.2.1+). ESP-NOW allows 20 peers at once, so the Hub keeps the 16 it heard from most recently as peers and re-adds others as they report. A module beyond 48 is refused and the Hub sends `{"t":"full"}` (at most once a minute). For larger land, use more Hubs. The app's planner ("Your kit for this land") suggests Hubs, Field Nodes and Sapling Tags from the land size: one Hub per 2 ha (up to 48 modules each), one Field Node per hectare, one Sapling Tag per 0.25 ha (every 4th a Tag A). These are planning rules of thumb, and the app labels them that way.

## Settings that survive (Hub firmware 1.2.4)

Wi-Fi, the account key, the LAN token, the location and the log tag survive power cuts, replugging and firmware updates. Neither copy below is touched by a firmware update; only "Erase everything first" on the flash page, or "Clear the Hub's Wi-Fi, key and stored readings", removes them.

- **Two copies:** NVS (Preferences, namespace `gvhub`) and `/cfg.json` in LittleFS, the same flash area as the readings. At boot, anything missing from NVS is restored from the file.
- **Checked saves:** every save is read back. If NVS cannot take it (full or damaged), the Hub erases NVS, writes every value back, and reports `nvs_fixed` in `hello`. This happened on a DevKit whose NVS was full of an earlier sketch's data (`phy_init ... 0x1105`, ESP_ERR_NVS_NOT_ENOUGH_SPACE): its Wi-Fi was lost at every restart.
- **No driver copy:** `WiFi.persistent(false)`, so the Wi-Fi driver does not write its own copy into NVS.
- **Reconnecting:** Wi-Fi reconnects automatically, and the Hub starts over every 2 minutes while off Wi-Fi, so it rejoins after a router restart.
- **On the bench (2026-12-08):** with NVS wiped completely, the Hub restored its Wi-Fi, LAN token and log tag from the file and rejoined.
- **Over USB:** `hello` carries the saved network name (`ssid`, never the password) and why a join failed (`wifi_err`: `not_found` or `wrong_password`). `{"cmd":"scan"}` lists the 2.4 GHz networks the Hub hears. A registered Hub sends a signed, empty check-in every 5 minutes when there is nothing new.

## Offline storage and catch-up (Hub firmware 1.2.1)

The Hub writes every reading to its own flash, whether or not there is Wi-Fi. Readings go into two rotating LittleFS files, `/h0.ndjson` and `/h1.ndjson`, 400 KB each: roughly 2,500 readings, with the oldest dropped first. Each reading gets a number (`id`), and the log has a tag (`log`, 8 hex). The tag changes only when "Clear the Hub's Wi-Fi, key and stored readings" is used.

- **Wi-Fi upload:** sends everything after the last uploaded id (kept in flash, so it survives restarts), 40 per batch.
- **USB catch-up:** on connecting, the app sends `{"cmd":"since","id":<last id it saw>,"log":<tag>}`. The Hub replays the stored readings after that id (with `id` and `log`), then sends `{"t":"replay_done","last","log"}`. A different tag means a cleared log, so everything is sent.
- **Local Wi-Fi catch-up:** `GET /api/readings?since=<id>&log=<tag>` serves pages from the log, 60 at a time, with `"more":true` while there is more.
- **Times:** a reading taken before the Hub's clock was set (no Wi-Fi and no app since it booted) has no `ts`. It carries `"late":true` and the app times it by arrival, and says so.
- **Duplicates:** the app de-duplicates by `hub:log:id` and remembers the last id per Hub per account.

## Building and flashing

For the original ESP32 DevKit, select **Sapling Tag A (ESP32 Dev Module / DevKit V1)** in the flasher. Start bench testing on USB power. Share GND across the sensors and board, and power the probes and DS18B20 from 3V3.

| Connection | ESP32 Dev Module pin |
|---|---|
| Soil probe 1 AOUT | GPIO32 |
| Soil probe 2 AOUT | GPIO33 |
| Soil probe 3 AOUT | GPIO34 |
| Battery sense, midpoint of the existing two 100 kΩ resistors | GPIO35 |
| DS18B20 data, with 4.7 kΩ pull-up to 3V3 | GPIO23 |
| Optional external LED, through 220 Ω to the anode | GPIO25 |

Build this target with `python scripts/build_firmware.py tag_a_esp32`.

**From the app (no tools needed):** Field kit → **Flash firmware…** opens a full page. Pick the module, plug the board in, press the button. It writes the images in `release/` (built by `scripts/build_firmware.py`, bundled with the app) with esptool-js, after checking each file's SHA-256. The four parts are written separately, so calibration and pairing in the NVS sector survive unless you tick "Erase everything".

**Rebuilding the images in `release/`:** `python scripts/build_firmware.py` (all five) or `python scripts/build_firmware.py hub`. Needs arduino-cli with the ESP32 core and the libraries below.

**PlatformIO:**

```
pio run -e hub   -t upload
pio run -e node  -t upload
pio run -e tag_a -t upload      # Tag A (with DS18B20 soil probe)
pio run -e tag_b -t upload
pio run -e pen   -t upload
pio test -e native              # maths and packet tests on the PC
```

**Arduino IDE / arduino-cli:**

1. Copy `src/<module>/main.cpp` into a sketch folder as `<module>.ino`, and add `lib/gvkit` as a library.
2. Choose the board:
   - Hub: "ESP32 Dev Module".
   - Node, Tags and Pen: "ESP32C3 Dev Module", with **USB CDC On Boot: Enabled**.
3. For Tag A, add `#define GV_TAG_A` at the top of the sketch.
4. Install these libraries:
   - LiquidCrystal_I2C, ArduinoJson 7 (Hub)
   - Adafruit AHTX0, Adafruit BMP280, BH1750 (claws), OneWire, DallasTemperature (Node)
   - OneWire, DallasTemperature (Tag A)
   - HX711 (Pen): bogde's for PlatformIO. The Arduino Library Manager's "HX711" (Rob Tillaart, 0.6.x) also works; the Pen was compile-tested with it.

The code builds on Arduino-ESP32 core 2.0.x and 3.x.

## Bench checklist (before boxing anything)

1. **Set each MT3608 to 5.0 V before connecting a board.** Power it from the TP4056, measure OUT+ with a multimeter and turn the trimmer. They ship at up to 28 V, which destroys the C3.
2. **Flash the Hub** and plug it into the PC. The LCD shows `GREEN VISION HUB` and the LED is blue.
3. **Open the Field kit tab** in Green Vision (1.6.3 or newer) and press **Connect**. It shows the Hub's id.
4. **Flash and power one module at a time.** The Hub's LCD and the app list it within one wake cycle.
   - The Node sleeps 5 min and the Tags 15 min. Press the C3's reset button to make one report now.
   - The Pen wakes when you press on the cone.
5. **Calibrate from the app** (Field kit → Setup):
   - **Soil:** probe in dry air → "Dry", then in a glass of water to the line → "Wet". Do this per probe.
   - **Dust:** in clean indoor air with the window shut → "Zero".
   - **Penetrometer:**
     1. Press "Zero", push the knob once and let go, then leave it untouched while the light blinks fast (10 s).
     2. Press "Known weight", enter the grams, push once, then rest the weight on the knob while it blinks.
   
   Each step is carried out at that module's next report.
6. **Optional, cloud sync:**
   1. In Setup, enter the Wi-Fi network. It is written to the Hub only.
   2. Press **Register Hub** while signed in. The device key goes straight to the Hub and is never shown.

   Once the Hub joins Wi-Fi, its radio moves to the router's channel. Modules miss three ACKs, re-pair and follow it automatically, within one or two wake cycles.

   On Wi-Fi the app also reads the Hub directly whenever the computer is on the same network (a phone hotspot works), with no cable and no internet. The app needs to have seen the Hub once, over USB or through your account. If your router hides devices from each other, type the Hub's address (shown on USB, or `hub-xxxxxx.local`) under Wi-Fi in the Field kit tab.

## What the numbers are, and are not

- **Soil %:** a two-point wetness index (0 = dry air, 100 = water), not volumetric water content. Uncalibrated probes use typical values and are flagged.
- **Dust µg/m³:** the GP2Y1010 datasheet slope (0.5 V per 0.1 mg/m³) above a clean-air zero.
  - It sees all dust, not only PM2.5, and is not traceable to a reference monitor.
  - The app labels it "dust estimate".
- **WBGT:** ISO 7243 outdoor formula with Stull's wet-bulb. The globe is 40 mm, not the standard 150 mm, so it is labelled an estimate.
- **Cone index:** force ÷ cone base area (ASAE S313, 12.83 mm cone).
  - The kit has no depth sensor; read the 5 cm marks on the rod.
  - Uncalibrated pushes are sent but flagged.

## On-Hub analytics (Hub firmware 1.2.0, `lib/gvkit/gv_ai`)

The Hub analyses every reading itself and adds an `"ai"` block to it (USB, Wi-Fi and upload alike). Nothing is a pre-trained model: each method learns from this site's own readings as they arrive, or applies a published scale.

| Output | Method |
|---|---|
| `air_band` | CPCB PM2.5 bands applied to the dust **estimate** |
| `dust_unusual`, `dust_z` | this site's own baseline (exponentially weighted mean and variance), flagged above 3 standard deviations; needs about 2 h of readings first |
| `wbgt_1h`, `heat_1h` | Holt linear exponential smoothing: heat stress forecast one hour ahead |
| `water_in_h`, `rate_h`, `need` | least-squares line through the last hours of soil wetness: hours until a probe reaches 20 %. A jump of more than 8 points (watering, rain) starts the trend again |
| `batt_days` | least-squares line through the battery voltage (one point an hour) |
| `compaction`, `stone`, `layer_frac` | penetrometer: compaction class from the peak (2,000 kPa is where root growth becomes restricted), a sudden spike and drop flagged as a stone or root strike, and where in the push the force stepped up (a hard layer) |
| `faults` | bitmask: 1 dust stuck, 2 temperature stuck, 4 soil probe unplugged, 8 soil probe stuck, 16 impossible value, 32 globe probe out of the globe, 64 battery falling fast |

The light turns **amber** on an early warning: soil reaching 20 % within 12 h, heat crossing 31 °C WBGT within the hour, unusual dust, a stone strike or a sensor fault. Every third LCD screen then says which. Red still means a limit is crossed now.

These are estimates from short histories. Forecasts stay empty (`null`) until there is enough data and a clear trend.

## Hub USB protocol

115200 baud, one JSON object per line. The full message list is at the top of `src/hub/main.cpp`.

## Hub local-network API (firmware 1.1.0; log paging since 1.2.1)

On Wi-Fi only. CORS is open; the readings need the Hub's LAN token in an `X-GV-Token` header.

- `GET /api/hello` → `{"hub","fw","ip"}` (no token).
- `GET /api/readings?since=<id>[&log=<tag>]` → `{"hub","log","next":id,"more":bool,"readings":[{"id":n,"r":{...the USB reading line...}}]}`. Recent readings come from RAM; older ones are paged from the flash log (60 per page). From 1.2.1 the ids continue across restarts (on 1.1.0 they restarted at 1).

The token is 32 hex characters, made on first boot and kept in flash. The app gets it from the USB `hello` line, or from your account (the Hub includes it in its signed uploads). "Clear the Hub's Wi-Fi and key" makes a new one, which locks out anyone who had the old one.

## Security notes

- **Radio:** ESP-NOW frames are not encrypted. They carry sensor readings only, with a CRC to detect corruption.
- **Upload signing:** every upload is HMAC-SHA256-signed with the Hub's device key. The server rejects unsigned or altered batches.
- **TLS:** the Hub does not pin the TLS certificate. Readings are not secret, and the signature already stops forgery.
- **Revoking a Hub:** press "Register this Hub" again with any Hub of the same id, or have the API owner delete its `field_devices` row. Re-registering issues a new key, and the old key stops working at once. A Hub refused with 401 stops uploading until it is given a new key, and keeps working over USB.
- **Key storage:** the server stores the key as issued, because checking an HMAC needs it. A hash would not work.
- **Local network:** the Hub's port 80 is plain HTTP on your own network. Anyone on that network who has the LAN token can read recent readings; without it they see only the Hub's id and firmware version. The token is not encrypted in transit on the LAN.
- **Activation codes:** only a SHA-256 of each code is stored on the server. A code is 16 characters from a 31-sign alphabet (79 bits), so it cannot be guessed.
