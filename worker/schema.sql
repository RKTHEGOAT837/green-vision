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
  last_seen INTEGER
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
