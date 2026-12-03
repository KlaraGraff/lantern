# Sync samples, one per released version

Each `v<version>/` directory is what a device of that release leaves in the
shared sync folder after compacting: `logs/<device>.snapshot.json`, the
`logs/<device>.jsonl` tail after it, and `manifest.json` (schema versions and
rows per snapshot section on the writing build). The history behind them is
fixed in `src-tauri/src/sync/compat_fixture.rs` and touches every event type.

`compat_tests::every_recorded_version_still_reads` replays every directory here
at the current build's readers and checks the rows arrive whole. A released
build's files stay in people's shared folders, so a change that breaks one of
these is a break, not a cleanup. Do not edit or delete a sample to get green.

## Adding a version

At release, from the tagged code:

    node scripts/write-sync-compat-fixture.mjs <version> src-tauri/tests/fixtures/sync-compat/v<version>

The generator is deterministic (fixed device id, timestamps, ULIDs), so
running it twice gives the same bytes.

## v3.3.0

This one predates the generator. It was produced by checking out the tag,
adding `compat_fixture.rs` from the G1 change with two adjustments the older
code needs (`stamped_event` writes `v = EVENT_SCHEMA_VERSION` and nothing else,
as that build did; v3.3.0 has no `pregloss.feedback.set`, so that event is
left out and the snapshot covers one event less), and running the ignored
`write_sync_compat_fixture` test there. Everything else — event encoding,
snapshot building and writing — is the tag's own code.

A v4.0.0 tag was made once and withdrawn unpublished; no sample is kept for
it. The real v4.0.0 sample is recorded from the release when it ships.
