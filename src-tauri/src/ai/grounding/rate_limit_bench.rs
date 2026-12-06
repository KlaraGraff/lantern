//! Before/after benchmark for batch AI calls under rate limits.
//!
//! Drives the real `ensure_context_lines` against the fake server in
//! `/mnt/project-files/ai-concurrency-2026-12-06/fake-ratelimit-server.mjs`
//! (listening on 127.0.0.2, so the router treats it as a cloud service). No
//! real keys, no user data. Run one scenario at a time:
//!
//! ```text
//! node fake-ratelimit-server.mjs 4891 &
//! BENCH_PORT=4891 BENCH_SCENARIO=2 cargo test --all-features --lib \
//!   rate_limit_bench -- --ignored --nocapture
//! ```
//!
//! Prints one `BENCH {json}` line per scenario.

use std::time::{Duration, Instant};

use rusqlite::params;

use crate::ai::router::{self, AiRequestPurpose, AiRetryMode};
use crate::db::Db;
use crate::secrets::Secrets;

const BOOK: &str = "bench-book";

fn port() -> u16 {
    std::env::var("BENCH_PORT")
        .ok()
        .and_then(|value| value.parse().ok())
        .unwrap_or(4891)
}

fn base() -> String {
    format!("http://127.0.0.2:{}", port())
}

async fn configure(config: serde_json::Value) {
    reqwest::Client::new()
        .post(format!("{}/__config", base()))
        .body(config.to_string())
        .send()
        .await
        .unwrap();
}

async fn stats() -> serde_json::Value {
    reqwest::get(format!("{}/__stats", base()))
        .await
        .unwrap()
        .json()
        .await
        .unwrap()
}

/// One chunk per section, so a prompt names exactly one `CHUNK-n`.
fn seed(directory: &std::path::Path, chunks: usize, key: &str) -> (Db, Secrets) {
    let db = Db::init(directory).unwrap();
    {
        let conn = db.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO books (id, title, author, file_path, format, source_format, render_format,
                                source_file_path, source_sha256, status, progress, created_at, updated_at)
             VALUES (?1, 'Bench', 'Nobody', 'books/x.epub', 'epub', 'epub', 'epub', 'books/x.epub',
                     'bench-sha', 'unread', 0, '1970-01-01', '1970-01-01')",
            params![BOOK],
        )
        .unwrap();
        for index in 0..chunks {
            let text = format!(
                "CHUNK-{index} She looked at him and said nothing, and he went to the window."
            );
            conn.execute(
                "INSERT INTO book_chunks (id, book_id, chunk_index, section_index, section_title,
                                          text, snippet, token_estimate, created_at)
                 VALUES (?1, ?2, ?3, ?3, ?4, ?5, ?5, 20, 0)",
                params![
                    format!("c{index}"),
                    BOOK,
                    index as i64,
                    format!("Chapter {index}"),
                    text
                ],
            )
            .unwrap();
        }
    }
    let secrets = Secrets::init_in_memory().unwrap();
    let profile = router::create_profile(
        &db,
        "fake".to_string(),
        "custom".to_string(),
        "api_key".to_string(),
        Some(base()),
        "fake".to_string(),
        0.2,
        None,
        false,
        None,
        true,
    )
    .unwrap();
    router::add_credential(
        &db,
        &secrets,
        profile.id.clone(),
        "k".to_string(),
        key.to_string(),
    )
    .unwrap();
    db.conn
        .lock()
        .unwrap()
        .execute(
            "INSERT OR REPLACE INTO settings (key, value) VALUES ('ai_background_profile_id', ?1)",
            params![profile.id],
        )
        .unwrap();
    (db, secrets)
}

fn pending(db: &Db) -> i64 {
    db.conn
        .lock()
        .unwrap()
        .query_row(
            "SELECT COUNT(*) FROM book_chunks WHERE book_id = ?1 AND context_line IS NULL",
            params![BOOK],
            |row| row.get(0),
        )
        .unwrap()
}

struct Scenario {
    id: u32,
    name: &'static str,
    chunks: usize,
    config: serde_json::Value,
}

fn scenario(id: u32) -> Scenario {
    use serde_json::json;
    let (name, chunks, config) = match id {
        1 => ("不限", 800, json!({ "latency": [200, 600] })),
        2 => ("cap=8 带 retry-after", 800, json!({ "cap": 8, "ra": 1 })),
        3 => (
            "cap=8 不带、new-api 格式",
            800,
            json!({ "cap": 8, "body": "newapi" }),
        ),
        4 => (
            "rpm 限 + 爬坡",
            800,
            json!({ "rpm": 60, "windowMs": 10000, "cap": 40, "ramp": { "ms": 10000, "from": 4 }, "ra": 2 }),
        ),
        5 => ("第 300 个起余额不足", 800, json!({ "quotaAfter": 300 })),
        6 => ("10% 5xx", 800, json!({ "err5xx": 0.1 })),
        7 => (
            "queue=2 长排队",
            40,
            json!({ "queue": 2, "latency": [20000, 30000], "keepAliveMs": 5000 }),
        ),
        8 => ("跑一半退出再开（cap=8）", 800, json!({ "cap": 8, "ra": 1 })),
        9 => ("被限时同时查词（cap=8）", 800, json!({ "cap": 8, "ra": 1 })),
        _ => panic!("unknown scenario {id}"),
    };
    let mut config = config;
    config["seed"] = json!(id);
    Scenario {
        id,
        name,
        chunks,
        config,
    }
}

#[tokio::test]
#[ignore = "needs the fake rate-limit server running; see module docs"]
async fn rate_limit_bench() {
    let id: u32 = std::env::var("BENCH_SCENARIO")
        .expect("BENCH_SCENARIO")
        .parse()
        .unwrap();
    let scenario = scenario(id);
    let directory = tempfile::TempDir::new().unwrap();
    let (db, secrets) = seed(directory.path(), scenario.chunks, &format!("sk-bench-{id}"));
    configure(scenario.config.clone()).await;
    let app = tauri::test::mock_app();
    let handle = app.handle();
    let limit = Duration::from_secs(20 * 60);

    let started = Instant::now();
    let mut runs = Vec::new();
    let mut lookup = serde_json::Value::Null;
    match id {
        8 => {
            let first = tokio::time::timeout(
                Duration::from_secs(8),
                crate::ai::grounding::context::ensure_context_lines(
                    handle, &db, &secrets, BOOK, None,
                ),
            )
            .await;
            runs.push(format!(
                "first: {}",
                if first.is_err() {
                    "quit at 8s".to_string()
                } else {
                    format!("{first:?}")
                }
            ));
            let left = pending(&db);
            runs.push(format!("pending after quit: {left}"));
            let second = tokio::time::timeout(
                limit,
                crate::ai::grounding::context::ensure_context_lines(
                    handle, &db, &secrets, BOOK, None,
                ),
            )
            .await;
            runs.push(format!("second: {}", short(&second)));
        }
        9 => {
            let batch = crate::ai::grounding::context::ensure_context_lines(
                handle, &db, &secrets, BOOK, None,
            );
            let probe = async {
                tokio::time::sleep(Duration::from_secs(3)).await;
                let asked = Instant::now();
                let answer = router::complete_with_failover(
                    handle,
                    &db,
                    &secrets,
                    &[crate::commands::ai::ChatMessage {
                        role: "user".to_string(),
                        content: "lookup: window".to_string(),
                    }],
                    Some(40),
                    AiRequestPurpose::Utility,
                    AiRetryMode::Automatic,
                    None,
                    None,
                    "user",
                    "lookup",
                )
                .await;
                serde_json::json!({
                    "lookup_ms": asked.elapsed().as_millis() as u64,
                    "lookup_ok": answer.is_ok(),
                    "lookup_error": answer.err().map(|error| error.to_string().chars().take(120).collect::<String>()),
                })
            };
            let (result, probe) = tokio::join!(tokio::time::timeout(limit, batch), probe);
            runs.push(short(&result));
            lookup = probe;
        }
        _ => {
            let result = tokio::time::timeout(
                limit,
                crate::ai::grounding::context::ensure_context_lines(
                    handle, &db, &secrets, BOOK, None,
                ),
            )
            .await;
            runs.push(short(&result));
        }
    }
    let elapsed = started.elapsed();
    let server = stats().await;
    let left = pending(&db);
    let line = serde_json::json!({
        "scenario": scenario.id,
        "name": scenario.name,
        "chunks": scenario.chunks,
        "seconds": (elapsed.as_secs_f64() * 10.0).round() / 10.0,
        "runs": runs,
        "unfinished_chunks": left,
        "complete": left == 0,
        "server": server,
        "lookup": lookup,
    });
    println!("BENCH {line}");
}

fn short(result: &Result<crate::error::AppResult<()>, tokio::time::error::Elapsed>) -> String {
    match result {
        Err(_) => "timed out after 20 min".to_string(),
        Ok(Ok(())) => "Ok".to_string(),
        Ok(Err(error)) => format!(
            "Err: {}",
            error.to_string().chars().take(160).collect::<String>()
        ),
    }
}
