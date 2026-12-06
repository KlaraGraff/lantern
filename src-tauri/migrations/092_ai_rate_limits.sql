-- Migration 092 — what each AI service turned out to take at once.
--
-- One row per service (address + key or account + model, hashed so no key is
-- stored). Local to this device and never synced or snapshotted: another
-- device sits on another network and learns its own. A row older than a day
-- is ignored and the service starts from the default again
-- (`ai::rate_limit`).
CREATE TABLE IF NOT EXISTS ai_rate_limits (
  service_key  TEXT PRIMARY KEY,
  max_parallel INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);
