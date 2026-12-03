# Sync snapshot chunking

**Status:** deferred (decided 2026-12-03). **When to pick it up:** a real user's sync data gets close to **20 MB**. The settings page shows this as "Sync data: N MB, limit 64 MB".

Each device publishes its state as one snapshot file plus an append-only log. Until this work happens, the snapshot stays one file and the limits stay as they are. When a device's data outgrows the snapshot limit, it stops uploading and says so in Settings → Library sync. Its local data is unaffected.

## What it has to solve together

1. **The 64 MB snapshot cap** (`MAX_SNAPSHOT_BYTES`). Readers refuse a bigger snapshot, so compaction refuses to write one, and the device stops uploading. Measured sizes: 10,000 saved words take 6.2 MB without cards and 17.8 MB with a ~1 KB card each; 10,000 chat messages take 11.1 MB. At those sizes the cap is about 36,000 carded words, or about 58,000 chat messages, and they add up.
2. **Every compaction rewrites the whole library.** The snapshot is rebuilt from a full dump each time (about 6.2 s at 150,000 rows), however little changed.
3. **Applying a peer snapshot holds the write lock from start to finish.** At 21,000 rows, foreground writes wait about 1 s; at 150,000 rows (a 36 MB snapshot), about 4.6–5 s.

## Sources

- Snapshot sizes, the upload pause and the sync caps: `/mnt/project-files/perf-review-2026-12-01/results/10.md` (package 10) and `results/11.md` (package 11).
- Snapshot apply and write-lock waits at 21,000 and 150,000 rows: `results/0A.md` (package 0A, `PERF_SCALE=large`).
- Compaction cost at 150,000 rows: the planning review for package 11 (`执行包.md`, package 11).

No implementation plan here on purpose. Plan it when the trigger is reached, from the data that exists then.
