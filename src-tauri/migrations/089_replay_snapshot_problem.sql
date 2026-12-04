-- Migration 089 — why a peer's snapshot could not be read, and a one-time
-- re-read of every peer.
--
-- When a peer's snapshot file is there but cannot be read, its log is held
-- back (applying the log alone would carry the watermark past the snapshot
-- and lose everything compacted into it). These columns record why — 'waiting'
-- (not downloaded yet) or 'unreadable' (damaged, too large) — and since when,
-- for the settings screen. NULL when the snapshot read fine.
ALTER TABLE _replay_state ADD COLUMN snapshot_problem TEXT;
ALTER TABLE _replay_state ADD COLUMN snapshot_problem_since INTEGER;

-- Read every peer again once, from the start. Before this fix a snapshot that
-- was not read on some tick could be passed by its log and then never applied,
-- so some devices are missing what was compacted into it. Re-reading a peer
-- is idempotent (equal clocks are no-ops) and puts back anything missing.
-- The sync thread does it on its next tick (`replay::reread_marked_peers`),
-- not this migration, and waits for a peer whose snapshot is not downloaded.
ALTER TABLE _replay_state ADD COLUMN reread_pending INTEGER;
UPDATE _replay_state SET reread_pending = 1;
