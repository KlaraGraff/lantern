#!/usr/bin/env node
// Can the last release still read what this build writes?
//
//   node scripts/check-old-reads-new.mjs <previous-release-tag>
//   node scripts/check-old-reads-new.mjs v3.3.0
//
// 0. Self-check, every run: the same test with this commit's own reader
//    (HEAD; uncommitted changes are not in it) must take everything in.
// 1. Writes this build's sync sample (scripts/write-sync-compat-fixture.mjs)
//    into a temporary directory.
// 2. Checks out <tag> in a temporary git worktree and adds one test to it
//    (OLD_READER_TEST below) that replays that sample with the tag's own
//    reader, the way a device still on that release would.
// 3. Decides what the old reader should do from the schema versions that tag
//    itself supports (its EVENT_SCHEMA_VERSION and SNAPSHOT_SCHEMA_VERSION,
//    read at compile time, never written down here):
//    - every unit in the sample within those versions: it must take
//      everything in;
//    - a tag from before per-unit versions (no src-tauri/src/sync/compat.rs,
//      e.g. v3.3.0) and a snapshot or log line above them: it must refuse the
//      sample whole — nothing applied, its watermark for the peer not moved;
//    - a tag that knows per-unit versions: sections and events this build
//      declares as skippable for it (`sections` on the snapshot, `v` above
//      the reader on a log line) may be left out; a stop, an error or a
//      missing row anywhere else fails.
//
// Exit code 0 = the old release behaves as expected, anything else = it does
// not (or the check could not run).
// Run from the release-candidate workflow (G2); too slow for every PR, since
// it compiles the old tag. CARGO_TARGET_DIR defaults to src-tauri/target so
// dependencies built for this build are reused.
//
// The added test uses the old tag's internals (Db::init, ReplayEngine, EventLog,
// Snapshot::from_legacy_db). It only has to compile against the previous
// release; if a release changes those, update OLD_READER_TEST here.

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, appendFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const tag = process.argv[2];
if (!tag || !/^v\d+\.\d+\.\d+([-.][0-9A-Za-z.-]+)?$/.test(tag)) {
  console.error("usage: node scripts/check-old-reads-new.mjs <previous-release-tag, e.g. v3.3.0>");
  process.exit(2);
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const work = mkdtempSync(join(tmpdir(), "old-reads-new-"));
const sample = join(work, "sample");
const old = join(work, "old");

function run(cmd, args, opts = {}) {
  const result = spawnSync(cmd, args, { stdio: "inherit", cwd: root, ...opts });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

function git(...args) {
  return run("git", args);
}

// Replays the sample with the reader at `ref`. `expectAll`: every unit must
// be within that reader's versions and arrive whole.
function checkReader(ref, dir, expectAll) {
  if (git("worktree", "add", "--quiet", "--detach", dir, ref) !== 0) {
    throw new Error(`could not check out ${ref}`);
  }
  worktrees.push(dir);
  const syncDir = join(dir, "src-tauri/src/sync");
  // Pre-G1 readers have no per-unit versions: anything above their schema
  // versions makes them refuse the file as a whole.
  const knowsSkips = existsSync(join(syncDir, "compat.rs"));
  writeFileSync(join(syncDir, "old_reads_new_check.rs"), OLD_READER_TEST(knowsSkips));
  appendFileSync(join(syncDir, "mod.rs"), "\n#[cfg(test)]\nmod old_reads_new_check;\n");
  return run(
    "cargo",
    ["test", "--manifest-path", join(dir, "src-tauri/Cargo.toml"), "--lib", "sync::old_reads_new_check::", "--", "--nocapture"],
    {
      env: {
        ...process.env,
        NEWER_SAMPLE: sample,
        EXPECT_ALL: expectAll ? "1" : "",
        CARGO_TARGET_DIR: process.env.CARGO_TARGET_DIR ?? join(root, "src-tauri/target"),
      },
    },
  );
}

let status = 1;
const worktrees = [];
try {
  if (run(process.execPath, [join(root, "scripts/write-sync-compat-fixture.mjs"), "0.0.0-candidate", sample]) !== 0) {
    throw new Error("could not write this build's sync sample");
  }

  // Self-check: this commit's own reader through the same test must take
  // everything in, so the "takes it all" path is exercised on every run.
  const self = checkReader("HEAD", join(work, "self"), true);
  console.log(`check-old-reads-new: self-check (HEAD reads HEAD) ${self === 0 ? "passed" : "FAILED"}`);

  if (spawnSync("git", ["rev-parse", "--verify", "--quiet", `${tag}^{commit}`], { cwd: root }).status !== 0) {
    if (git("fetch", "--quiet", "origin", "tag", tag, "--no-tags") !== 0) {
      throw new Error(`tag ${tag} not found locally or on origin`);
    }
  }
  const prev = checkReader(tag, old, false);
  console.log(
    prev === 0
      ? `check-old-reads-new: ${tag} handles what this build writes as expected`
      : `check-old-reads-new: ${tag} does not handle what this build writes as expected (see above)`,
  );
  status = self === 0 && prev === 0 ? 0 : 1;
} catch (error) {
  console.error(`check-old-reads-new: ${error.message}`);
  status = 1;
} finally {
  for (const dir of worktrees) git("worktree", "remove", "--force", dir);
  if (existsSync(work)) rmSync(work, { recursive: true, force: true });
}
process.exit(status);

function OLD_READER_TEST(knowsSkips) {
  return `//! Added by scripts/check-old-reads-new.mjs; never committed to the tag.
//! This release's reader replays a sample written by a later build.
const KNOWS_SKIPS: bool = ${knowsSkips};
` + String.raw`use std::collections::BTreeSet;
use std::fs;
use std::path::Path;
use std::sync::Arc;

use serde_json::Value;

use crate::db::Db;
use crate::sync::events::EVENT_SCHEMA_VERSION;
use crate::sync::log::EventLog;
use crate::sync::replay::ReplayEngine;
use crate::sync::snapshot::{Snapshot, SNAPSHOT_SCHEMA_VERSION};

fn count(section: &Value) -> usize {
    match section {
        Value::Object(map) => map.len(),
        Value::Array(items) => items.len(),
        _ => 0,
    }
}

#[test]
fn this_release_reads_the_newer_sample() {
    let sample = std::env::var("NEWER_SAMPLE").expect("NEWER_SAMPLE");
    let sample = Path::new(&sample);
    let manifest: Value =
        serde_json::from_slice(&fs::read(sample.join("manifest.json")).unwrap()).unwrap();
    let device = manifest["device"].as_str().unwrap().to_string();

    let dir = tempfile::TempDir::new().unwrap();
    let shared = dir.path().join("shared");
    fs::create_dir_all(shared.join("logs")).unwrap();
    for entry in fs::read_dir(sample.join("logs")).unwrap() {
        let entry = entry.unwrap();
        fs::copy(entry.path(), shared.join("logs").join(entry.file_name())).unwrap();
    }

    fs::create_dir_all(dir.path().join("db")).unwrap();
    let db = Db::init(&dir.path().join("db")).unwrap();
    let state_of = |db: &Db| {
        let conn = db.conn.lock().unwrap();
        serde_json::to_value(Snapshot::from_legacy_db(&conn, "probe").unwrap().state).unwrap()
    };
    let before = state_of(&db);

    // Units above what this release reads, by its own schema versions.
    let snapshot: Value = serde_json::from_slice(
        &fs::read(shared.join(format!("logs/{device}.snapshot.json"))).unwrap(),
    )
    .unwrap();
    let snapshot_too_new = snapshot["v"].as_u64().unwrap_or(0) > u64::from(SNAPSHOT_SCHEMA_VERSION);
    let log_text = fs::read_to_string(shared.join(format!("logs/{device}.jsonl"))).unwrap();
    let lines: Vec<Value> = log_text
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    let newer_events = lines
        .iter()
        .filter(|l| l["v"].as_u64().unwrap_or(0) > u64::from(EVENT_SCHEMA_VERSION))
        .count();
    println!(
        "old-reads-new: this release reads events to v{EVENT_SCHEMA_VERSION}, snapshots to v{SNAPSHOT_SCHEMA_VERSION}; \
         sample snapshot v{}, {newer_events} of {} log line(s) above it",
        snapshot["v"],
        lines.len()
    );

    let log = Arc::new(EventLog::open(&shared.join("logs/reader.jsonl"), "reader", false).unwrap());
    let ticked = ReplayEngine::new(shared.clone(), "reader".into(), log).tick(&db);

    let last: Option<String> = db
        .conn
        .lock()
        .unwrap()
        .query_row(
            "SELECT last_event_id FROM _replay_state WHERE peer_device = ?1",
            [&device],
            |r| r.get(0),
        )
        .unwrap_or(None);

    if std::env::var("EXPECT_ALL").is_ok_and(|v| v == "1") {
        assert!(
            !snapshot_too_new && newer_events == 0,
            "self-check: the sample has units above this reader's own versions"
        );
    }

    if !KNOWS_SKIPS && (snapshot_too_new || newer_events > 0) {
        // No per-unit versions on this release: it has to refuse the sample
        // whole and stay where it was, so it reads it after an upgrade.
        if let Err(e) = &ticked {
            println!("note: the tick reported {e:?} (a refusal is expected)");
        }
        assert_eq!(last, None, "this release moved its watermark past a sample it cannot read");
        assert_eq!(state_of(&db), before, "this release applied part of a sample it cannot read");
        println!("old-reads-new: refused whole, watermark not moved (expected for this release)");
        return;
    }
    ticked.expect("the tick itself fails");

    // Units the newer build declares as more than this reader understands.
    let mut may_differ: BTreeSet<String> = BTreeSet::new();
    if let Some(sections) = snapshot.get("sections").and_then(Value::as_object) {
        for name in sections.keys() {
            may_differ.insert(name.split('.').next().unwrap().to_string());
        }
    }
    assert_eq!(
        last.as_deref(),
        lines.last().and_then(|l| l["id"].as_str()),
        "this release did not read the newer log to the end (stopped, or refused the file)"
    );

    let state = state_of(&db);
    let mut failures = Vec::new();
    for (section, expected) in manifest["rows"].as_object().unwrap() {
        let top = section.split('.').next().unwrap();
        let got = match section.strip_prefix("tombstones.") {
            Some(entity) => count(&state["tombstones"][entity]),
            None => count(&state[section.as_str()]),
        };
        if got as u64 == expected.as_u64().unwrap() {
            continue;
        }
        if KNOWS_SKIPS && (may_differ.contains(top) || newer_events > 0) {
            println!("note: {section}: {got} of {expected} rows (declared skippable for this release)");
        } else {
            failures.push(format!("{section}: {got} rows, the newer build had {expected}"));
        }
    }
    assert!(failures.is_empty(), "rows missing on this release: {failures:#?}");
    println!(
        "old-reads-new: {} sections checked, {} skippable snapshot section(s), {} newer log line(s)",
        manifest["rows"].as_object().unwrap().len(),
        may_differ.len(),
        newer_events
    );
}
`;
}
