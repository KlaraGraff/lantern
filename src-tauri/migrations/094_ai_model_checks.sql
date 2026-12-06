-- Migration 094 — what each AI service listed the last time Lantern asked.
--
-- Read right after a connection test passes and once a day after that
-- (`ai::model_check`), so the model page can say a model is gone before a
-- request finds out. One row per model (profile); one read of a service's list
-- answers for every model it serves. Each row: the address the list came from
-- (`endpoint`, provider and resolved base URL), the model it was read for,
-- `offered` / `answered` / `missing` / `unlisted`, and the list itself as a
-- JSON array.
-- A cache on this device only: never synced, rebuilt by the next check.
CREATE TABLE IF NOT EXISTS ai_model_checks (
  profile_id TEXT PRIMARY KEY,
  endpoint   TEXT NOT NULL,
  model      TEXT NOT NULL,
  outcome    TEXT NOT NULL,
  models     TEXT NOT NULL,
  checked_at INTEGER NOT NULL
);
