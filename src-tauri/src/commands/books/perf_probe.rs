//! Backend half of the perf probes (`scripts/perf/run.sh backend`). Prints timings
//! for the hot backend paths against real public-domain EPUBs and a synthetic large
//! library: import, local index, difficulty, `list_books` with covers, how long a
//! foreground write waits behind background writers, and sync replay.
//!
//! Every test here is `#[ignore = "benchmark"]`, so `cargo test` skips them. Times
//! are printed, never asserted: they only mean something compared with another run
//! on the same machine. `PERF_BOOKS` names the directory of EPUBs
//! (`scripts/perf/fetch-assets.sh` fills it).
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use rusqlite::params;
use tempfile::TempDir;

use super::*;
use crate::db::Db;
use crate::sync::writer::SyncWriter;

fn ms(d: Duration) -> f64 {
    d.as_secs_f64() * 1e3
}

fn stats(label: &str, values: &mut [f64]) {
    if values.is_empty() {
        println!("PERF {label}: no samples");
        return;
    }
    values.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let at = |p: f64| values[((values.len() - 1) as f64 * p) as usize];
    println!(
        "PERF {label}: n={} p50={:.2}ms p95={:.2}ms p99={:.2}ms max={:.2}ms",
        values.len(),
        at(0.5),
        at(0.95),
        at(0.99),
        values[values.len() - 1]
    );
}

fn time<T>(f: impl FnOnce() -> T) -> (T, f64) {
    let started = Instant::now();
    let value = f();
    (value, ms(started.elapsed()))
}

fn median_of<T>(runs: usize, mut f: impl FnMut() -> T) -> f64 {
    let mut values: Vec<f64> = (0..runs).map(|_| time(&mut f).1).collect();
    values.sort_by(|a, b| a.partial_cmp(b).unwrap());
    values[values.len() / 2]
}

fn db_bytes(dir: &std::path::Path) -> u64 {
    ["lantern.db", "lantern.db-wal"]
        .iter()
        .map(|name| {
            std::fs::metadata(dir.join(name))
                .map(|m| m.len())
                .unwrap_or(0)
        })
        .sum()
}

/// Run `foreground` every ~4ms on this thread until `background` finishes.
fn while_background(
    label: &str,
    background: impl FnOnce() + Send + 'static,
    mut foreground: impl FnMut(),
) {
    crate::db::lock_trace::start();
    let done = Arc::new(AtomicBool::new(false));
    let handle = {
        let done = Arc::clone(&done);
        std::thread::spawn(move || {
            let started = Instant::now();
            background();
            done.store(true, Ordering::SeqCst);
            ms(started.elapsed())
        })
    };
    let mut waits = Vec::new();
    while !done.load(Ordering::SeqCst) {
        let started = Instant::now();
        foreground();
        waits.push(ms(started.elapsed()));
        std::thread::sleep(Duration::from_millis(4));
    }
    let background_ms = handle.join().unwrap();
    let (lock_waits, lock_holds) = crate::db::lock_trace::finish();
    println!("PERF {label}: background took {background_ms:.0}ms");
    stats(&format!("{label} / foreground call latency"), &mut waits);
    // Who the foreground waited behind, and who held the lock while others
    // waited: the five worst call sites of each.
    let top = |rows: &[(String, f64)], what: &str| {
        let mut by: std::collections::HashMap<&str, (usize, f64, f64)> = Default::default();
        for (site, ms) in rows {
            let entry = by.entry(site.as_str()).or_default();
            entry.0 += 1;
            entry.1 += ms;
            entry.2 = entry.2.max(*ms);
        }
        let mut list: Vec<_> = by.into_iter().collect();
        list.sort_by(|a, b| b.1 .2.total_cmp(&a.1 .2));
        for (site, (n, total, max)) in list.into_iter().take(5) {
            println!("PERF   {what} {site}: n={n} total={total:.0}ms max={max:.1}ms");
        }
    };
    top(&lock_waits, "foreground waited behind");
    top(&lock_holds, "contended hold at");
}

#[test]
#[ignore = "benchmark"]
fn perf_probe() {
    let books_dir = std::env::var("PERF_BOOKS").expect("PERF_BOOKS");
    let dir = TempDir::new().unwrap();
    let db = Db::init(dir.path()).unwrap();
    let sync = Arc::new(SyncWriter::new("dev-A".to_string()));
    std::fs::create_dir_all(dir.path().join("books")).unwrap();
    println!("PERF fresh db size: {} KB", db_bytes(dir.path()) / 1024);

    // ---- 1. import real EPUBs
    let mut imported: Vec<(String, String)> = Vec::new();
    let mut imported_paths = Vec::new();
    let mut paths: Vec<_> = std::fs::read_dir(&books_dir)
        .unwrap()
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().and_then(|e| e.to_str()) == Some("epub"))
        .collect();
    paths.sort();
    for path in &paths {
        let size = std::fs::metadata(path).unwrap().len();
        let (book, took) = time(|| do_import_epub(path.to_str().unwrap(), &db, &sync));
        match book {
            Ok(book) => {
                println!(
                    "PERF import {:?}: {took:.1}ms file={}KB cover_data_uri={}KB",
                    book.title,
                    size / 1024,
                    book.cover_data
                        .as_ref()
                        .map(|c| c.len() / 1024)
                        .unwrap_or(0)
                );
                imported.push((book.id.clone(), book.title.clone()));
                imported_paths.push(path.clone());
            }
            Err(error) => println!("PERF import {path:?} FAILED: {error}"),
        }
    }

    // ---- 2. local index (chunk + FTS), one book at a time. Extraction and chunking
    // run before the write lock is taken; timing them on their own splits the total
    // into "off the lock" and "holding the lock" (uncontended here, so no wait).
    for (path, (id, title)) in imported_paths.iter().zip(&imported) {
        let (_, extract_ms) = time(|| {
            crate::ai::grounding::extract::extract_epub(path)
                .map(crate::ai::grounding::chunk::chunk_sections)
                .map(|chunks| chunks.len())
        });
        let before = db_bytes(dir.path());
        let (status, took) = time(|| crate::ai::grounding::index::ensure_index(&db, id));
        let chunks: i64 = db
            .reader()
            .query_row(
                "SELECT COUNT(*) FROM book_chunks WHERE book_id = ?1",
                params![id],
                |r| r.get(0),
            )
            .unwrap_or(-1);
        let tokens: i64 = db
            .reader()
            .query_row(
                "SELECT COALESCE(SUM(token_estimate),0) FROM book_chunks WHERE book_id = ?1",
                params![id],
                |r| r.get(0),
            )
            .unwrap_or(-1);
        println!(
            "PERF ensure_index {title:?}: {took:.0}ms (extract+chunk={extract_ms:.0}ms, write phase≈{:.0}ms) status={status:?} chunks={chunks} tokens={tokens} db_growth={}KB",
            (took - extract_ms).max(0.0),
            (db_bytes(dir.path()).saturating_sub(before)) / 1024
        );
    }

    // ---- 3. difficulty (word tallies) per book
    for (id, title) in &imported {
        let (result, took) = time(|| crate::commands::book_difficulty::compute_and_store(&db, id));
        println!(
            "PERF difficulty {title:?}: {took:.0}ms -> {}",
            match result {
                Ok(row) => format!("{:?}", row.status),
                Err(error) => format!("ERR {error}"),
            }
        );
    }
    println!(
        "PERF db size after 5 books indexed: {} KB",
        db_bytes(dir.path()) / 1024
    );

    // ---- 4. reading-progress write, uncontended
    let reading = imported
        .iter()
        .find(|(_, title)| title.contains("War"))
        .or(imported.first())
        .cloned()
        .unwrap();
    let mut writes = Vec::new();
    for i in 0..1500 {
        let started = Instant::now();
        do_update_reading_progress(
            &reading.0,
            i % 100,
            Some("epubcfi(/6/14!/4/2/1:0)"),
            &db,
            &sync,
        )
        .unwrap();
        writes.push(ms(started.elapsed()));
    }
    stats("update_reading_progress uncontended", &mut writes);

    // ---- 5. the same write while a long book is re-chunked
    {
        let (db_bg, id) = (db.clone(), reading.0.clone());
        let (db_fg, sync_fg, id_fg) = (db.clone(), Arc::clone(&sync), reading.0.clone());
        while_background(
            "reindex War and Peace vs update_reading_progress",
            move || {
                crate::ai::grounding::index::force_reindex(&db_bg, &id).unwrap();
            },
            move || {
                do_update_reading_progress(
                    &id_fg,
                    7,
                    Some("epubcfi(/6/14!/4/2/1:0)"),
                    &db_fg,
                    &sync_fg,
                )
                .unwrap();
            },
        );
    }

    // ---- 6. import herd: every book indexed + difficulty at once (what a batch import schedules)
    {
        let ids: Vec<String> = imported.iter().map(|(id, _)| id.clone()).collect();
        let db_bg = db.clone();
        let (db_fg, sync_fg, id_fg) = (db.clone(), Arc::clone(&sync), reading.0.clone());
        while_background(
            "5 books index+difficulty concurrently vs update_reading_progress",
            move || {
                let handles: Vec<_> = ids
                    .iter()
                    .flat_map(|id| {
                        let (a, b) = (db_bg.clone(), db_bg.clone());
                        let (ia, ib) = (id.clone(), id.clone());
                        [
                            std::thread::spawn(move || {
                                let _ = crate::ai::grounding::index::force_reindex(&a, &ia);
                            }),
                            std::thread::spawn(move || {
                                let _ =
                                    crate::commands::book_difficulty::compute_and_store(&b, &ib);
                            }),
                        ]
                    })
                    .collect();
                for handle in handles {
                    let _ = handle.join();
                }
            },
            move || {
                do_update_reading_progress(
                    &id_fg,
                    9,
                    Some("epubcfi(/6/14!/4/2/1:0)"),
                    &db_fg,
                    &sync_fg,
                )
                .unwrap();
            },
        );
    }
    {
        let ids: Vec<String> = imported.iter().map(|(id, _)| id.clone()).collect();
        let db_bg = db.clone();
        let (db_fg, id_fg) = (db.clone(), reading.0.clone());
        while_background(
            "5 books index+difficulty concurrently vs read (query_book)",
            move || {
                let handles: Vec<_> = ids
                    .iter()
                    .flat_map(|id| {
                        let (a, b) = (db_bg.clone(), db_bg.clone());
                        let (ia, ib) = (id.clone(), id.clone());
                        [
                            std::thread::spawn(move || {
                                let _ = crate::ai::grounding::index::force_reindex(&a, &ia);
                            }),
                            std::thread::spawn(move || {
                                let _ =
                                    crate::commands::book_difficulty::compute_and_store(&b, &ib);
                            }),
                        ]
                    })
                    .collect();
                for handle in handles {
                    let _ = handle.join();
                }
            },
            move || {
                let _ = query_book(&db_fg, &id_fg);
            },
        );
    }

    // ---- 7. vocab list for the open book
    {
        let conn = db.conn.lock().unwrap();
        conn.execute_batch("BEGIN").unwrap();
        for i in 0..5000 {
            let result = conn.execute(
                "INSERT INTO vocab_words (id, book_id, word, definition, context_sentence, cfi, mastery, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'new', ?7, ?7)",
                params![
                    format!("v{i}"),
                    reading.0,
                    format!("word{i}"),
                    "n. 一个用来测量的释义；v. 测量、度量",
                    "It was the best of times, it was the worst of times, it was the age of wisdom, it was the age of foolishness.",
                    format!("epubcfi(/6/{}!/4/{}/1,:10,:18)", 14 + (i % 300) * 2, 2 + (i % 40) * 2),
                    1_700_000_000_000_i64 + i as i64,
                ],
            );
            if let Err(error) = result {
                println!("PERF vocab insert failed: {error}");
                break;
            }
        }
        conn.execute_batch("COMMIT").unwrap();
    }
    for limit in [500usize, 5000] {
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "UPDATE vocab_words SET book_id = NULL WHERE book_id = ?1",
                params![reading.0],
            )
            .ok();
            conn.execute(
                &format!("UPDATE vocab_words SET book_id = ?1 WHERE id IN (SELECT id FROM vocab_words ORDER BY created_at LIMIT {limit})"),
                params![reading.0],
            )
            .ok();
        }
        let mut bytes = 0;
        let took = median_of(15, || {
            let words =
                crate::commands::vocab::query_vocab_words_including_watchlist(&db, &reading.0)
                    .unwrap();
            bytes = serde_json::to_string(&words).unwrap().len();
            words.len()
        });
        println!(
            "PERF list_vocab_words {limit} words in book: {took:.2}ms (query+json) payload={}KB",
            bytes / 1024
        );
    }

    // ---- 8. settings
    {
        let conn = db.conn.lock().unwrap();
        for i in 0..150 {
            conn.execute(
                "INSERT OR REPLACE INTO settings (key, value) VALUES (?1, ?2)",
                params![format!("perf_setting_{i}"), "some-typical-value"],
            )
            .unwrap();
        }
        for i in 0..4 {
            conn.execute(
                "INSERT OR REPLACE INTO settings (key, value) VALUES (?1, ?2)",
                params![format!("perf_json_{i}"), "x".repeat(2048)],
            )
            .unwrap();
        }
    }
    let took = median_of(200, || {
        let conn = db.reader();
        let mut stmt = conn.prepare("SELECT key, value FROM settings").unwrap();
        let map: std::collections::HashMap<String, String> = stmt
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .unwrap()
            .flatten()
            .collect();
        drop(stmt);
        drop(conn);
        let configured = crate::ai::router::has_configured_service(&db);
        serde_json::to_string(&map).unwrap().len() + configured as usize
    });
    println!("PERF get_all_settings (~155 rows): {took:.3}ms");

    // ---- 9. synthetic library: list_books with covers of different sizes
    {
        let conn = db.conn.lock().unwrap();
        conn.execute_batch("BEGIN").unwrap();
        for i in 0..300 {
            conn.execute(
                "INSERT INTO books (id, title, author, file_path, format, status, progress, created_at, updated_at)
                 VALUES (?1, ?2, 'Some Author', ?3, 'epub', ?4, ?5, ?6, ?6)",
                params![
                    format!("synth-{i:04}"),
                    format!("Synthetic Book Number {i}"),
                    format!("books/synth-{i}.epub"),
                    if i % 3 == 0 { "reading" } else { "unread" },
                    (i % 100) as i64,
                    1_600_000_000_000_i64 + i as i64,
                ],
            )
            .unwrap();
        }
        conn.execute_batch("COMMIT").unwrap();
    }
    for cover_bytes in [0usize, 60_000, 300_000, 1_000_000] {
        {
            let conn = db.conn.lock().unwrap();
            if cover_bytes == 0 {
                conn.execute("UPDATE books SET cover_data = NULL", [])
                    .unwrap();
            } else {
                conn.execute(
                    "UPDATE books SET cover_data = randomblob(?1)",
                    params![cover_bytes as i64],
                )
                .unwrap();
            }
        }
        for limit in [20usize, 305] {
            let mut payload = 0usize;
            let mut query_ms = Vec::new();
            let mut stat_ms = Vec::new();
            let mut json_ms = Vec::new();
            for _ in 0..7 {
                let (page, q) = time(|| {
                    query::query_books_sorted(&db, None, None, None, None, limit, false, false)
                        .unwrap()
                });
                let mut page = page;
                let (_, s) = time(|| query::resolve_listed_books(&mut page.books, &db, None));
                let (json, j) = time(|| serde_json::to_string(&page).unwrap());
                payload = json.len();
                query_ms.push(q);
                stat_ms.push(s);
                json_ms.push(j);
            }
            for v in [&mut query_ms, &mut stat_ms, &mut json_ms] {
                v.sort_by(|a, b| a.partial_cmp(b).unwrap());
            }
            println!(
                "PERF list_books cover={}KB limit={limit}: query+base64={:.1}ms path-resolve={:.1}ms json={:.1}ms total={:.1}ms payload={:.2}MB",
                cover_bytes / 1000,
                query_ms[3],
                stat_ms[3],
                json_ms[3],
                query_ms[3] + stat_ms[3] + json_ms[3],
                payload as f64 / 1e6
            );
        }
        if cover_bytes > 0 {
            let took = median_of(7, || {
                query_book(&db, "synth-0001").map(|b| serde_json::to_string(&b).unwrap().len())
            });
            println!("PERF get_book cover={}KB: {took:.2}ms", cover_bytes / 1000);
            let (_, took) = time(|| sync.backfill_cover_files(&db));
            println!(
                "PERF cover backfill scan (load every cover blob) cover={}KB x305: {took:.0}ms",
                cover_bytes / 1000
            );
        }
    }
    println!(
        "PERF db size at end (305 books, 1MB covers): {} MB",
        db_bytes(dir.path()) / 1_048_576
    );
}

/// How long a UI write waits behind a background writer that works in
/// time-boxed batches and re-locks immediately (the shape of sync replay's
/// Phase C: 50ms budget, commit, drop, lock again).
#[test]
#[ignore = "benchmark"]
fn perf_write_lock_fairness() {
    let dir = TempDir::new().unwrap();
    let db = Db::init(dir.path()).unwrap();
    let sync = Arc::new(SyncWriter::new("dev-A".to_string()));
    {
        let conn = db.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO books (id, title, author, file_path, format, status, progress, created_at, updated_at)
             VALUES ('b1', 'T', 'A', 'books/t.epub', 'epub', 'reading', 0, 1, 1)",
            [],
        )
        .unwrap();
        conn.execute_batch("CREATE TABLE perf_scratch (id INTEGER PRIMARY KEY, body TEXT);")
            .unwrap();
    }
    for (label, gap_us) in [
        ("re-lock immediately", 0u64),
        ("yield 1ms between batches", 1000),
    ] {
        let db_bg = db.clone();
        let (db_fg, sync_fg) = (db.clone(), Arc::clone(&sync));
        while_background(
            &format!("batched background writer (50ms budget, {label}) vs update_reading_progress"),
            move || {
                let started = Instant::now();
                let mut batches = 0;
                while started.elapsed() < Duration::from_secs(6) {
                    let mut conn = db_bg.conn.lock().unwrap();
                    let tx = conn.transaction().unwrap();
                    let batch_started = Instant::now();
                    while batch_started.elapsed() < Duration::from_millis(50) {
                        tx.execute(
                            "INSERT INTO perf_scratch (body) VALUES (?1)",
                            params!["an event body of typical size for a synced row ............"],
                        )
                        .unwrap();
                    }
                    tx.commit().unwrap();
                    drop(conn);
                    batches += 1;
                    if gap_us > 0 {
                        std::thread::sleep(Duration::from_micros(gap_us));
                    }
                }
                println!("PERF   background ran {batches} batches");
            },
            move || {
                do_update_reading_progress(
                    "b1",
                    7,
                    Some("epubcfi(/6/14!/4/2/1:0)"),
                    &db_fg,
                    &sync_fg,
                )
                .unwrap();
            },
        );
    }
}

fn seed_synced_library(db: &Db, books: usize, vocab: usize, highlights: usize, lookups: usize) {
    let conn = db.conn.lock().unwrap();
    conn.execute_batch("BEGIN").unwrap();
    let mut failures = std::collections::BTreeMap::new();
    for i in 0..books {
        if let Err(e) = conn.execute(
            "INSERT INTO books (id, title, author, file_path, format, status, progress, created_at, updated_at)
             VALUES (?1, ?2, 'Some Author', ?3, 'epub', 'reading', 10, ?4, ?4)",
            params![format!("synth-{i:04}"), format!("Synthetic Book {i}"), format!("books/synth-{i}.epub"), 1_600_000_000_000_i64 + i as i64],
        ) { failures.entry("books").or_insert(e.to_string()); }
    }
    for i in 0..vocab {
        if let Err(e) = conn.execute(
            "INSERT INTO vocab_words (id, book_id, word, definition, context_sentence, cfi, mastery, created_at, updated_at)
             VALUES (?1, ?2, ?3, 'n. 一个用来测量的释义；v. 测量、度量', 'It was the best of times, it was the worst of times, it was the age of wisdom.', ?4, 'new', ?5, ?5)",
            params![format!("v{i}"), format!("synth-{:04}", i % books), format!("word{i}"), format!("epubcfi(/6/{}!/4/2/1,:10,:18)", 14 + (i % 300) * 2), 1_700_000_000_000_i64 + i as i64],
        ) { failures.entry("vocab_words").or_insert(e.to_string()); }
    }
    for i in 0..highlights {
        if let Err(e) = conn.execute(
            "INSERT INTO highlights (id, book_id, cfi_range, color, text_content, created_at, updated_at)
             VALUES (?1, ?2, ?3, 'yellow', 'A highlighted sentence of ordinary length, the kind a reader marks while reading a novel.', ?4, ?4)",
            params![format!("h{i}"), format!("synth-{:04}", i % books), format!("epubcfi(/6/{}!/4/{}/1,:0,:80)", 14 + (i % 300) * 2, 2 + (i % 50) * 2), 1_700_000_000_000_i64 + i as i64],
        ) { failures.entry("highlights").or_insert(e.to_string()); }
    }
    for i in 0..lookups {
        if let Err(e) = conn.execute(
            "INSERT INTO lookup_records (id, book_id, lookup_text, normalized_text, context_sentence, cfi, definition, created_at, last_looked_up_at)
             VALUES (?1, ?2, ?3, ?3, 'It was the best of times, it was the worst of times.', ?4, 'n. 释义', ?5, ?5)",
            params![format!("l{i}"), format!("synth-{:04}", i % books), format!("lookup{i}"), format!("epubcfi(/6/{}!/4/{}/1,:3,:9)", 14 + (i % 300) * 2, 2 + (i % 90) * 2), 1_700_000_000_000_i64 + i as i64],
        ) { failures.entry("lookup_records").or_insert(e.to_string()); }
    }
    conn.execute_batch("COMMIT").unwrap();
    for (table, error) in failures {
        println!("PERF   seed {table} failed: {error}");
    }
}

/// Real sync replay: device B applies device A's snapshot, then A's event tail,
/// while B's UI thread keeps writing reading progress.
#[test]
#[ignore = "benchmark"]
fn perf_sync_replay() {
    use crate::sync::events::EventBody;
    use crate::sync::log::EventLog;
    use crate::sync::replay::ReplayEngine;

    let shared = TempDir::new().unwrap();
    let logs = shared.path().join("logs");
    std::fs::create_dir_all(&logs).unwrap();
    let now = chrono::Utc::now().timestamp_millis();

    // device A: a long-term library, compacted into a snapshot
    let dir_a = TempDir::new().unwrap();
    let db_a = Db::init(dir_a.path()).unwrap();
    // PERF_SNAPSHOT_ROWS: vocabulary + highlights + lookups in A's library, in the
    // proportions 8 : 3 : 10 (default 21,000; `run.sh` with PERF_SCALE=large: 150,000).
    let rows: usize = std::env::var("PERF_SNAPSHOT_ROWS")
        .ok()
        .and_then(|n| n.parse().ok())
        .unwrap_or(21_000);
    let (vocab, highlights) = (rows * 8 / 21, rows * 3 / 21);
    let lookups = rows - vocab - highlights;
    seed_synced_library(&db_a, 300, vocab, highlights, lookups);
    let log_a = Arc::new(EventLog::open(&logs.join("dev-A.jsonl"), "dev-A", false).unwrap());
    log_a
        .append(
            EventBody::BookProgressSet {
                book: "synth-0000".into(),
                progress: 5,
                cfi: None,
            },
            now - 60_000,
        )
        .unwrap();
    let (report, took) =
        time(|| crate::sync::snapshot::compact_own_log(shared.path(), &log_a, &db_a));
    let snap_bytes = std::fs::metadata(logs.join("dev-A.snapshot.json"))
        .map(|m| m.len())
        .unwrap_or(0);
    println!(
        "PERF compaction on A (300 books, {vocab} vocab, {highlights} highlights, {lookups} lookups): {took:.0}ms ok={} snapshot={}KB",
        report.is_ok(),
        snap_bytes / 1024
    );
    // The snapshot's size against the read limit (sync::snapshot::MAX_SNAPSHOT_BYTES).
    println!(
        "PERF snapshot size: {snap_bytes} bytes ({:.1} MB, {:.0} bytes/row, {:.0}% of the {} MB read limit)",
        snap_bytes as f64 / 1_048_576.0,
        snap_bytes as f64 / rows.max(1) as f64,
        snap_bytes as f64 * 100.0 / crate::sync::snapshot::MAX_SNAPSHOT_BYTES as f64,
        crate::sync::snapshot::MAX_SNAPSHOT_BYTES / 1_048_576
    );

    // device B: empty except one local book the reader is in
    let dir_b = TempDir::new().unwrap();
    let db_b = Db::init(dir_b.path()).unwrap();
    {
        let conn = db_b.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO books (id, title, author, file_path, format, status, progress, created_at, updated_at)
             VALUES ('b1', 'T', 'A', 'books/t.epub', 'epub', 'reading', 0, 1, 1)",
            [],
        )
        .unwrap();
    }
    let sync_b = Arc::new(SyncWriter::new("dev-B".to_string()));
    let own_b = Arc::new(EventLog::open(&logs.join("dev-B.jsonl"), "dev-B", false).unwrap());
    let engine = Arc::new(ReplayEngine::new(
        shared.path().to_path_buf(),
        "dev-B".to_string(),
        own_b,
    ));

    let run_tick = |label: &str| {
        let (engine_bg, db_bg) = (Arc::clone(&engine), db_b.clone());
        let (db_fg, sync_fg) = (db_b.clone(), Arc::clone(&sync_b));
        while_background(
            label,
            move || match engine_bg.tick(&db_bg) {
                Ok(report) => println!(
                    "PERF   tick: snapshots_applied={} events_applied={}",
                    report.snapshots_applied, report.events_applied
                ),
                Err(error) => println!("PERF   tick failed: {error}"),
            },
            move || {
                do_update_reading_progress(
                    "b1",
                    7,
                    Some("epubcfi(/6/14!/4/2/1:0)"),
                    &db_fg,
                    &sync_fg,
                )
                .unwrap();
            },
        );
    };

    run_tick("B tick #1: apply A's snapshot (one write transaction)");
    let counts: (i64, i64) = {
        let conn = db_b.reader();
        (
            conn.query_row("SELECT COUNT(*) FROM books", [], |r| r.get(0))
                .unwrap(),
            conn.query_row("SELECT COUNT(*) FROM vocab_words", [], |r| r.get(0))
                .unwrap(),
        )
    };
    println!("PERF   B now has books={} vocab={}", counts.0, counts.1);

    run_tick("B tick #2: nothing new (steady-state watcher tick)");

    // PERF_SYNC_EVENTS: the event batches peers append, comma-separated (`run.sh`
    // with PERF_SCALE=large adds 150,000). A batch that fits one log goes into A's;
    // a bigger one is spread over fresh peer logs of at most PEER_LOG_EVENTS each,
    // because a real log is compacted into a snapshot long before it holds that
    // many (sync/log.rs reads at most MAX_LOG_EVENTS events and
    // MAX_LOG_FILE_BYTES per log, and skips a log over either).
    const PEER_LOG_EVENTS: usize = 18_000;
    let tails: Vec<usize> = std::env::var("PERF_SYNC_EVENTS")
        .unwrap_or_else(|_| "5000,15000".into())
        .split(',')
        .filter_map(|n| n.trim().parse().ok())
        .collect();
    let progress_events = |range: std::ops::Range<usize>| -> Vec<EventBody> {
        range
            .map(|i| EventBody::BookProgressSet {
                book: format!("synth-{:04}", i % 300),
                progress: (i % 100) as i32,
                cfi: Some(format!("epubcfi(/6/{}!/4/2/1:0)", 14 + (i % 300) * 2)),
            })
            .collect()
    };
    let mut peers = 0;
    for tail in tails {
        let (label, files): (String, Vec<std::path::PathBuf>) = if tail <= PEER_LOG_EVENTS {
            for start in (0..tail).step_by(500) {
                log_a
                    .append_batch(
                        progress_events(start..(start + 500).min(tail)),
                        now - 30_000,
                    )
                    .unwrap();
            }
            ("A appended".into(), vec![logs.join("dev-A.jsonl")])
        } else {
            let mut files = Vec::new();
            for chunk in (0..tail).step_by(PEER_LOG_EVENTS) {
                peers += 1;
                let name = format!("dev-T{peers}");
                let path = logs.join(format!("{name}.jsonl"));
                let log = EventLog::open(&path, &name, false).unwrap();
                let end = (chunk + PEER_LOG_EVENTS).min(tail);
                for start in (chunk..end).step_by(500) {
                    log.append_batch(progress_events(start..(start + 500).min(end)), now - 30_000)
                        .unwrap();
                }
                files.push(path);
            }
            (format!("{} peers appended", files.len()), files)
        };
        for file in &files {
            let bytes = std::fs::metadata(file).map(|m| m.len()).unwrap_or(0);
            println!(
                "PERF   {} now {}KB",
                file.file_name().unwrap().to_string_lossy(),
                bytes / 1024
            );
            if bytes > crate::sync::log::MAX_LOG_FILE_BYTES {
                println!(
                    "PERF   note: over the {}KB log read limit (sync/log.rs MAX_LOG_FILE_BYTES): replay skips this log",
                    crate::sync::log::MAX_LOG_FILE_BYTES / 1024
                );
            }
        }
        run_tick(&format!("B tick: {label} {tail} progress events"));
        run_tick(&format!(
            "B tick: nothing new, the logs hold the {tail}-event tail"
        ));
    }
}

/// Columns added after `cover_data` sit behind the blob in the record, so even
/// a query that never selects the cover has to walk its overflow chain.
#[test]
#[ignore = "benchmark"]
fn perf_cover_overflow() {
    let dir = TempDir::new().unwrap();
    let db = Db::init(dir.path()).unwrap();
    seed_synced_library(&db, 300, 0, 0, 0);
    for cover_bytes in [0usize, 300_000, 1_000_000] {
        {
            let conn = db.conn.lock().unwrap();
            if cover_bytes == 0 {
                conn.execute("UPDATE books SET cover_data = NULL", [])
                    .unwrap();
            } else {
                conn.execute(
                    "UPDATE books SET cover_data = randomblob(?1)",
                    params![cover_bytes as i64],
                )
                .unwrap();
            }
        }
        let lite = median_of(9, || {
            query::query_books_lite(&db, None, None, None, 500)
                .unwrap()
                .len()
        });
        let early = median_of(9, || {
            let conn = db.reader();
            let mut stmt = conn
                .prepare("SELECT id, title, status, progress, updated_at FROM books")
                .unwrap();
            let n = stmt
                .query_map([], |r| r.get::<_, String>(0))
                .unwrap()
                .count();
            n
        });
        let late = median_of(9, || {
            let conn = db.reader();
            let mut stmt = conn
                .prepare("SELECT id, source_sha256, preparation_state FROM books")
                .unwrap();
            let n = stmt
                .query_map([], |r| r.get::<_, Option<String>>(1))
                .unwrap()
                .count();
            n
        });
        println!(
            "PERF 300 books, cover={}KB: query_books_lite(no cover)={lite:.2}ms; columns before the blob={early:.2}ms; columns after the blob={late:.2}ms",
            cover_bytes / 1000
        );
    }
}

/// A batch import: PERF_IMPORT_BOOKS books (default 50, 200 with
/// PERF_SCALE=large), cycling through the EPUBs in PERF_BOOKS, imported one after
/// another on a background thread while the UI thread keeps writing reading
/// progress. Only the import itself; the indexing and difficulty work an import
/// schedules is measured in `perf_probe`.
#[test]
#[ignore = "benchmark"]
fn perf_import_many() {
    let books_dir = std::env::var("PERF_BOOKS").expect("PERF_BOOKS");
    let count: usize = std::env::var("PERF_IMPORT_BOOKS")
        .ok()
        .and_then(|n| n.parse().ok())
        .unwrap_or(50);
    let mut paths: Vec<_> = std::fs::read_dir(&books_dir)
        .unwrap()
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().and_then(|e| e.to_str()) == Some("epub"))
        .collect();
    paths.sort();
    assert!(!paths.is_empty(), "no EPUBs in {books_dir}");

    let dir = TempDir::new().unwrap();
    let db = Db::init(dir.path()).unwrap();
    let sync = Arc::new(SyncWriter::new("dev-A".to_string()));
    std::fs::create_dir_all(dir.path().join("books")).unwrap();
    {
        let conn = db.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO books (id, title, author, file_path, format, status, progress, created_at, updated_at)
             VALUES ('b1', 'T', 'A', 'books/t.epub', 'epub', 'reading', 0, 1, 1)",
            [],
        )
        .unwrap();
    }
    let (db_bg, sync_bg) = (db.clone(), Arc::clone(&sync));
    let (db_fg, sync_fg) = (db.clone(), Arc::clone(&sync));
    while_background(
        &format!("import {count} books one after another vs update_reading_progress"),
        move || {
            let mut failures = 0;
            for i in 0..count {
                let path = &paths[i % paths.len()];
                if do_import_epub(path.to_str().unwrap(), &db_bg, &sync_bg).is_err() {
                    failures += 1;
                }
            }
            println!(
                "PERF   imported {} books, {failures} failed",
                count - failures
            );
        },
        move || {
            do_update_reading_progress("b1", 7, Some("epubcfi(/6/14!/4/2/1:0)"), &db_fg, &sync_fg)
                .unwrap();
        },
    );
}
