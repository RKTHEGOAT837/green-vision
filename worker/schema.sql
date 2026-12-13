-- One table, key to JSON.
--
-- The API was written against a key/value store and every route still
-- speaks that way, so modelling accounts, sessions, projects and chats as
-- separate tables would have meant rewriting all of them to gain nothing:
-- there is not one query in the product that joins across those things.
CREATE TABLE IF NOT EXISTS kv (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);

-- Field kit (see field-kit/README.md). The Worker also creates these on
-- first use (fieldEnsure in src/index.js), so this is the record, not a
-- step anyone has to run. `secret` is the Hub's HMAC key: the server must
-- hold it to check a signature, so it is stored as issued.
CREATE TABLE IF NOT EXISTS field_devices (
  id TEXT PRIMARY KEY,           -- gvk-<12 hex>
  owner TEXT NOT NULL,           -- account email
  hub TEXT NOT NULL,             -- hub-<6 hex>, from the Hub's MAC
  secret TEXT NOT NULL,
  fw TEXT,
  created INTEGER NOT NULL,
  last_seen INTEGER,
  lan_ip TEXT,                   -- the Hub's private Wi-Fi address, for direct reads on the same network
  lan_token TEXT                 -- what the Hub's local reader asks for; returned only to the owner
);
-- One activation code per kit. Only SHA-256("gvkit:" + the 16 characters) is
-- stored; scripts/make_kit_codes.js makes them. The first account to enter a
-- code owns it, and every /field route except /field/readings needs one.
CREATE TABLE IF NOT EXISTS field_codes (
  hash TEXT PRIMARY KEY,
  kit TEXT,                      -- label printed on the kit, e.g. kit-001
  created INTEGER NOT NULL,
  redeemed_by TEXT,              -- account email, NULL until used
  redeemed_at INTEGER
);
CREATE TABLE IF NOT EXISTS field_readings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  device TEXT NOT NULL,          -- field_devices.id (the Hub that uploaded it)
  dev TEXT NOT NULL,             -- the sensor module's MAC, 12 hex
  kind TEXT NOT NULL,            -- node | tag | pen
  seq INTEGER NOT NULL,
  measured_at INTEGER NOT NULL,  -- epoch ms
  ts_src TEXT NOT NULL,          -- hub (its clock) | server (receive time)
  received INTEGER NOT NULL,
  lat REAL, lon REAL,
  cal INTEGER NOT NULL DEFAULT 0,
  vbat_mv INTEGER,
  raw_json TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS field_readings_uniq ON field_readings (device, dev, seq, measured_at);
CREATE INDEX IF NOT EXISTS field_readings_dev ON field_readings (dev, measured_at);
-- The Hub's own status as the last app that talked to it directly saw it
-- (POST /field/relay: desktop over USB, or an app on the Hub's Wi-Fi).
-- Readings relayed the same way go into field_readings with "_via" inside
-- raw_json. last_seen in field_devices is still moved only by the Hub itself.
CREATE TABLE IF NOT EXISTS field_heard (
  device TEXT PRIMARY KEY,       -- field_devices.id
  owner TEXT NOT NULL,
  at INTEGER NOT NULL,           -- epoch ms, server time
  via TEXT NOT NULL,             -- desktop-usb | desktop-wifi | phone-wifi
  info TEXT                      -- JSON: fw, rssi, queued, devices, list[]
);
-- Kit settings shared by every app on the account (PUT/GET /field/state):
-- names, pos, cut, plan, loc. Newest change wins, per setting.
CREATE TABLE IF NOT EXISTS field_state (
  owner TEXT NOT NULL,
  k TEXT NOT NULL,
  v TEXT NOT NULL,               -- JSON
  at INTEGER NOT NULL,           -- when the app made the change, epoch ms
  by TEXT,                       -- desktop | phone | web
  PRIMARY KEY (owner, k)
);

-- Rate limits (hitLimit): one row per allowed hit. The Worker creates this on
-- first use and inserts a row only while the window holds fewer than the
-- limit, in one statement, so requests arriving together cannot all pass.
-- Rows older than two days are trimmed now and then.
CREATE TABLE IF NOT EXISTS rate_hits (k TEXT NOT NULL, t INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS rate_hits_kt ON rate_hits (k, t);
