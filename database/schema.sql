PRAGMA foreign_keys = ON;
PRAGMA journal_mode = WAL;
PRAGMA synchronous = FULL;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS devices (
  device_id TEXT PRIMARY KEY,
  last_seq INTEGER NOT NULL DEFAULT 0,
  last_mac TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS telemetry (
  id INTEGER PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices(device_id),
  link_session TEXT NOT NULL,
  temperature_deci_c INTEGER,
  vibration_index INTEGER,
  temperature_valid INTEGER NOT NULL,
  vibration_valid INTEGER NOT NULL,
  alarm_active INTEGER NOT NULL,
  received_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS events (
  device_id TEXT NOT NULL REFERENCES devices(device_id),
  seq INTEGER NOT NULL,
  type TEXT NOT NULL,
  temperature_deci_c INTEGER,
  vibration_index INTEGER,
  offline INTEGER NOT NULL,
  prev_mac TEXT NOT NULL,
  mac TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  PRIMARY KEY (device_id, seq)
) STRICT;

CREATE TABLE IF NOT EXISTS rejections (
  id INTEGER PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices(device_id),
  topic TEXT NOT NULL,
  seq INTEGER,
  type TEXT,
  temperature_deci_c INTEGER,
  vibration_index INTEGER,
  offline INTEGER,
  reason TEXT NOT NULL,
  received_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS sync_sessions (
  request_id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices(device_id),
  link_session TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  deadline INTEGER NOT NULL,
  baseline INTEGER NOT NULL,
  last_seq INTEGER,
  last_mac TEXT,
  pending INTEGER,
  dropped INTEGER,
  missing INTEGER,
  reason TEXT,
  finished_at INTEGER
) STRICT;

CREATE TABLE IF NOT EXISTS commands (
  request_id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices(device_id),
  status TEXT NOT NULL,
  requested_at INTEGER NOT NULL,
  deadline INTEGER NOT NULL,
  finished_at INTEGER
) STRICT;
