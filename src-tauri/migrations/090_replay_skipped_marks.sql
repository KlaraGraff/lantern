-- Migration 090 — G1 reader compatibility.
--
-- A reader that leaves out content written for a newer build (an event or a
-- snapshot section it may skip, see `sync::compat`) records the version it
-- read at. Once this device reads at a higher version, the peer's
-- watermarks are cleared and it is read again from the start
-- (`replay::reset_skipped_peers`). NULL means nothing was skipped.
ALTER TABLE _replay_state ADD COLUMN skipped_event_reader INTEGER;
ALTER TABLE _replay_state ADD COLUMN skipped_snapshot_reader INTEGER;

-- The sync clock, persisted. Every write stamped through `SyncWriter` takes a
-- timestamp above `last_ts` and records the one it used, inside its own
-- `BEGIN IMMEDIATE` transaction. The app and `lantern mcp` share this row, so
-- two writes from the two processes in one millisecond can no longer get the
-- same (timestamp, device) pair, and a wall clock set back after a restart
-- cannot stamp a write below one already made.
CREATE TABLE _sync_clock (
  id      INTEGER PRIMARY KEY CHECK (id = 1),
  last_ts INTEGER NOT NULL
);
