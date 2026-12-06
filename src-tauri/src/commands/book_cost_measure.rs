//! What every automatic job spends on one whole book — the measurement behind
//! the per-book figures in `src/components/settings/ai-prices.ts`.
//!
//! The first-run checklist and the settings list say 「全开每本书按官方价约
//! X 元」. That X has to come from the real prompts the real jobs build, not
//! from a guess, so this test runs every book-sized job end to end — the same
//! functions the app calls, through the same router — against a fake
//! OpenAI-shaped server that writes down what each request carried.
//!
//! What it can count exactly: how many calls each job makes over a whole
//! book and how many tokens go *in* (the prompts are the app's own). What it
//! cannot: how much a real model writes back. The fake answers each job with
//! a reply shaped and sized like a real one, from the passage it was sent —
//! a gloss for every word past the 5 000 most common forms in fiction, a Chinese
//! translation for every sentence of 30 words or more, a summary at the
//! length the prompt asks for — and every one of those rules is written next
//! to the reply it makes, so the output side is a stated assumption, not a
//! hidden one. Tokens are `chunk::estimate_tokens` (bytes / 4 for Latin
//! text, one per CJK character), which runs a little high against real
//! tokenizers for Chinese — on the safe side for a price.
//!
//! Ignored by default: it needs a real book and takes a minute.
//!
//! ```text
//! LANTERN_COST_BOOK=/path/to/jane-austen_pride-and-prejudice.epub \
//!   cargo test --lib book_cost_measure -- --ignored --nocapture
//! ```
//!
//! (`scripts/perf/fetch-assets.sh <dir>` downloads that exact book.) Set
//! `LANTERN_COST_OUT=<file>` to also get the numbers as JSON.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::{Arc, Mutex, OnceLock};

use tauri::Manager;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use crate::ai::grounding::chunk::estimate_tokens;
use crate::ai::grounding::source::{extract_source_text, resolve_readable_source, BookSource};
use crate::ai::grounding::{aliases, context, index, summarize};
use crate::db::Db;
use crate::secrets::Secrets;
use crate::sync::writer::SyncWriter;

const BOOK: &str = "cost-book";

#[derive(Debug, Default, Clone, serde::Serialize)]
struct JobSpend {
    calls: u64,
    input_tokens: u64,
    /// The part of `input_tokens` a provider's automatic prompt cache would
    /// serve: the longest prefix shared with one of the job's last few
    /// requests, counted only past 1 024 tokens and in steps of 128 — the
    /// rule OpenAI publishes; DeepSeek's (64-token units, no floor) caches at
    /// least as much.
    cached_input_tokens: u64,
    output_tokens: u64,
}

#[derive(Default)]
struct Ledger {
    jobs: BTreeMap<&'static str, JobSpend>,
    recent: HashMap<&'static str, Vec<String>>,
}

type Tally = Arc<Mutex<Ledger>>;

fn cached_prefix_tokens(prompt: &str, recent: &[String]) -> u64 {
    let shared = recent
        .iter()
        .map(|earlier| {
            let mut bytes = 0;
            for (a, b) in prompt.char_indices().zip(earlier.chars()) {
                if a.1 != b {
                    break;
                }
                bytes = a.0 + a.1.len_utf8();
            }
            bytes
        })
        .max()
        .unwrap_or(0);
    let tokens = estimate_tokens(&prompt[..shared]) as u64;
    if tokens < 1_024 {
        0
    } else {
        tokens / 128 * 128
    }
}

/// Which job sent a request, from the first words of its system prompt —
/// each job's prompt is a constant in its own module.
fn job_of(system: &str) -> &'static str {
    if system.starts_with("You are given one section of a book") {
        "grounding_context"
    } else if system.starts_with("Summarize the supplied book excerpt")
        || system.starts_with("Write a coherent book overview")
    {
        "book_summary"
    } else if system.starts_with("You are given a book's title") {
        "person_aliases"
    } else if system.starts_with("You prepare reading glosses") {
        "pregloss"
    } else if system.starts_with("You help a Chinese adult read an English book") {
        "sentence_gloss"
    } else {
        "other"
    }
}

/// Plain Chinese prose of about `chars` characters, standing in for a model's
/// Chinese answer: only its length is ever measured.
fn chinese(chars: usize) -> String {
    const TEXT: &str = "伊丽莎白在舞会上第一次见到达西先生，觉得他骄傲冷淡，不肯与人交谈。宾利先生却和气可亲，与简跳了两支舞，两人相谈甚欢。班纳特太太一心想把女儿嫁出去，处处张罗，常常惹得丈夫暗自发笑。";
    TEXT.chars().cycle().take(chars).collect()
}

fn word_ranks() -> &'static HashMap<String, u32> {
    static RANKS: OnceLock<HashMap<String, u32>> = OnceLock::new();
    RANKS.get_or_init(|| {
        include_str!("../word_frequency/english-fiction.tsv")
            .lines()
            .filter(|line| !line.starts_with('#'))
            .filter_map(|line| {
                let mut parts = line.split_whitespace();
                Some((parts.next()?.to_string(), parts.next()?.parse().ok()?))
            })
            .collect()
    })
}

/// Where "B2 or above" starts in the frequency table. The table ranks word
/// *forms* ("walked", "walking" apart), so rank 5 000 there is roughly the
/// 3 000th word family — about where B2 vocabulary begins.
const RARE_FROM_RANK: u32 = 5_000;

/// Pregloss: the prompt asks for "every word … at B2 or above, be generous".
/// Stand-in: every lower-case word past `RARE_FROM_RANK` in English fiction
/// (or not in the 50 000-word table at all), once per passage. Capitalised
/// words are skipped as the prompt skips proper names.
fn pregloss_reply(passage: &str) -> String {
    let ranks = word_ranks();
    let mut seen = HashSet::new();
    let items = passage
        .split(|c: char| !(c.is_ascii_alphabetic() || c == '\''))
        .filter(|word| {
            word.len() > 2 && word.chars().next().is_some_and(|c| c.is_ascii_lowercase())
        })
        .filter(|word| ranks.get(*word).is_none_or(|rank| *rank > RARE_FROM_RANK))
        .filter(|word| seen.insert(word.to_string()))
        .map(|word| {
            serde_json::json!({
                "quote": word, "lemma": word, "kind": "new_word",
                "level": "C1", "key": false, "gloss": chinese(4),
            })
        })
        .collect::<Vec<_>>();
    serde_json::json!({ "items": items }).to_string()
}

/// Sentence gloss: the prompt asks only for sentences a reader who knows the
/// words would still struggle with. Stand-in: every sentence of 30 words or
/// more (Austen writes many), translated at 1.6 Chinese characters per
/// English word, capped at the 300 characters the parser accepts.
fn sentence_gloss_reply(numbered: &str) -> String {
    let items = numbered
        .lines()
        .filter_map(|line| {
            let (number, sentence) = line.strip_prefix('[')?.split_once("] ")?;
            let words = sentence.split_whitespace().count();
            let number = number.parse::<u32>().ok()?;
            (words >= 30).then(|| {
                serde_json::json!({
                    "n": number, "level": "C1", "reason": "syntax",
                    "translation": chinese((words * 16 / 10).min(300)),
                })
            })
        })
        .collect::<Vec<_>>();
    serde_json::json!({ "items": items }).to_string()
}

/// Person aliases: a real answer for this book is one group per named
/// person, each with its Chinese renderings and the book's own variants.
fn aliases_reply() -> String {
    let people: &[(&str, &[&str])] = &[
        (
            "Elizabeth",
            &[
                "Elizabeth Bennet",
                "Lizzy",
                "Eliza",
                "Miss Elizabeth",
                "伊丽莎白",
                "丽萃",
                "伊丽莎白·班纳特",
            ],
        ),
        (
            "Darcy",
            &["Mr. Darcy", "Fitzwilliam Darcy", "达西", "达西先生"],
        ),
        (
            "Jane",
            &["Miss Bennet", "Jane Bennet", "简", "吉英", "班纳特小姐"],
        ),
        (
            "Bingley",
            &[
                "Mr. Bingley",
                "Charles Bingley",
                "宾利",
                "彬格莱",
                "宾利先生",
            ],
        ),
        ("Mr. Bennet", &["Bennet", "班纳特先生"]),
        ("Mrs. Bennet", &["班纳特太太"]),
        ("Lydia", &["Lydia Bennet", "莉迪亚", "丽迪雅"]),
        ("Kitty", &["Catherine", "Kitty Bennet", "凯蒂", "吉蒂"]),
        ("Mary", &["Mary Bennet", "玛丽"]),
        (
            "Wickham",
            &["Mr. Wickham", "George Wickham", "威克姆", "韦翰"],
        ),
        ("Mr. Collins", &["Collins", "柯林斯", "柯林斯先生"]),
        (
            "Charlotte",
            &["Charlotte Lucas", "Mrs. Collins", "夏洛特", "夏绿蒂"],
        ),
        (
            "Lady Catherine",
            &["Lady Catherine de Bourgh", "凯瑟琳夫人", "咖苔琳夫人"],
        ),
        ("Georgiana", &["Miss Darcy", "乔治安娜"]),
        (
            "Caroline",
            &["Miss Bingley", "Caroline Bingley", "卡罗琳", "彬格莱小姐"],
        ),
        ("Mr. Gardiner", &["Gardiner", "加德纳先生", "嘉丁纳先生"]),
        ("Mrs. Gardiner", &["加德纳太太", "嘉丁纳太太"]),
        ("Colonel Fitzwilliam", &["Fitzwilliam", "菲茨威廉上校"]),
        (
            "Sir William",
            &["Sir William Lucas", "威廉爵士", "卢卡斯爵士"],
        ),
        ("Mrs. Hurst", &["Louisa", "赫斯特太太"]),
        ("Mrs. Phillips", &["菲利普斯太太", "腓力普太太"]),
        ("Mr. Denny", &["Denny", "丹尼先生"]),
    ];
    serde_json::Value::Array(
        people
            .iter()
            .map(|(canonical, aliases)| serde_json::json!({ "canonical": canonical, "aliases": aliases }))
            .collect(),
    )
    .to_string()
}

/// One reply per job, from the request's own messages.
fn reply_for(job: &str, system: &str, user: &str) -> String {
    match job {
        // "Keep it under 30 words", in the book's language.
        "grounding_context" => "Chapter at Netherfield: Elizabeth Bennet, Mr. Darcy and Caroline Bingley in the drawing room, Darcy's remarks on accomplished women while Jane lies ill upstairs".to_string(),
        // Section map: "at most 120 words"; book reduce: "at most 400 words".
        // Written in the reader's language (Chinese here), at the cap.
        "book_summary" if system.starts_with("Write a coherent") => chinese(600),
        "book_summary" => chinese(200),
        "person_aliases" => aliases_reply(),
        "pregloss" => pregloss_reply(user),
        "sentence_gloss" => sentence_gloss_reply(user),
        _ => "OK".to_string(),
    }
}

async fn fake_provider(tally: Tally) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                return;
            };
            let tally = Arc::clone(&tally);
            tokio::spawn(async move {
                let mut request = Vec::new();
                let mut buffer = [0u8; 65536];
                let body = loop {
                    let read = stream.read(&mut buffer).await.unwrap_or(0);
                    if read == 0 {
                        return;
                    }
                    request.extend_from_slice(&buffer[..read]);
                    let Some(end) = request.windows(4).position(|w| w == b"\r\n\r\n") else {
                        continue;
                    };
                    let head = String::from_utf8_lossy(&request[..end]).to_string();
                    let length = head
                        .lines()
                        .find_map(|line| {
                            let (name, value) = line.split_once(':')?;
                            name.eq_ignore_ascii_case("content-length")
                                .then(|| value.trim().parse::<usize>().unwrap())
                        })
                        .unwrap_or(0);
                    if request.len() >= end + 4 + length {
                        break request[end + 4..end + 4 + length].to_vec();
                    }
                };
                let json: serde_json::Value = serde_json::from_slice(&body).unwrap_or_default();
                let messages = json["messages"].as_array().cloned().unwrap_or_default();
                let text_of = |role: &str| {
                    messages
                        .iter()
                        .filter(|message| message["role"] == role)
                        .filter_map(|message| message["content"].as_str())
                        .collect::<Vec<_>>()
                        .join("\n\n")
                };
                let system = text_of("system");
                let user = text_of("user");
                let job = job_of(&system);
                let reply = reply_for(job, &system, &user);
                let input = messages
                    .iter()
                    .filter_map(|message| message["content"].as_str())
                    .map(|content| estimate_tokens(content) as u64 + 4)
                    .sum::<u64>();
                let prompt = messages
                    .iter()
                    .filter_map(|message| message["content"].as_str())
                    .collect::<Vec<_>>()
                    .join("\u{0}");
                {
                    let mut ledger = tally.lock().unwrap();
                    let recent = ledger.recent.entry(job).or_default();
                    let cached = cached_prefix_tokens(&prompt, recent).min(input);
                    recent.push(prompt);
                    if recent.len() > 8 {
                        recent.remove(0);
                    }
                    let spend = ledger.jobs.entry(job).or_default();
                    spend.calls += 1;
                    spend.input_tokens += input;
                    spend.cached_input_tokens += cached;
                    spend.output_tokens += estimate_tokens(&reply) as u64;
                }
                let (content_type, payload) = if json["stream"] == true {
                    let chunk = serde_json::json!({"choices": [{"index": 0, "delta": {"content": reply}, "finish_reason": null}]});
                    let stop = serde_json::json!({"choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]});
                    (
                        "text/event-stream",
                        format!("data: {chunk}\n\ndata: {stop}\n\ndata: [DONE]\n\n"),
                    )
                } else {
                    let answer = serde_json::json!({
                        "id": "c1", "object": "chat.completion", "model": "gpt-6-luna",
                        "choices": [{"index": 0, "message": {"role": "assistant", "content": reply}, "finish_reason": "stop"}],
                    });
                    ("application/json", answer.to_string())
                };
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
                    payload.len()
                );
                let _ = stream.write_all(response.as_bytes()).await;
            });
        }
    });
    base
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "measurement: needs LANTERN_COST_BOOK=<an epub>, see the module doc"]
async fn book_cost_measure() {
    let book_path =
        std::env::var("LANTERN_COST_BOOK").expect("set LANTERN_COST_BOOK to the epub to measure");
    let directory = tempfile::TempDir::new().unwrap();
    std::fs::create_dir_all(directory.path().join("books")).unwrap();
    std::fs::copy(&book_path, directory.path().join("books/book.epub")).unwrap();
    let db = Db::init(directory.path()).unwrap();
    let secrets = Secrets::init_in_memory().unwrap();
    let tally: Tally = Arc::default();
    let base = fake_provider(Arc::clone(&tally)).await;
    let profile = crate::ai::router::create_profile_with_api_mode(
        &db,
        "Fake".to_string(),
        "custom".to_string(),
        "api_key".to_string(),
        Some(format!("{base}/v1")),
        "chat_completions".to_string(),
        "gpt-6-luna".to_string(),
        0.2,
        None,
        false,
        None,
        true,
    )
    .unwrap();
    crate::ai::router::add_credential(
        &db,
        &secrets,
        profile.id.clone(),
        "Key".into(),
        "secret".into(),
    )
    .unwrap();
    db.conn
        .lock()
        .unwrap()
        .execute_batch(&format!(
            "INSERT INTO books (id, title, author, language, file_path, source_format, render_format,
                 source_file_path, status, progress, created_at, updated_at)
             VALUES ('{BOOK}', 'Pride and Prejudice', 'Jane Austen', 'en', 'books/book.epub', 'epub',
                 'epub', 'books/book.epub', 'unread', 0, 1, 1);
             INSERT INTO settings (key, value) VALUES
                 ('ai_background_profile_id', '{}'),
                 ('language', 'zh');",
            profile.id
        ))
        .unwrap();
    // Every job on, the way a new reader gets them.
    for job in crate::commands::auto_analysis::JOBS {
        crate::commands::auto_analysis::set_enabled_inner(&db, job.id, true).unwrap();
    }
    assert_eq!(
        index::ensure_index(&db, BOOK).unwrap(),
        index::IndexStatus::Ready
    );

    let app = tauri::test::mock_app();
    app.manage(db.clone());
    app.manage(secrets);
    app.manage(SyncWriter::new("dev-A".to_string()));
    let handle = app.handle().clone();
    let secrets = app.state::<Secrets>();

    // On import: the two `BookImported` jobs, aliases before any summary
    // exists — the order the app runs them in.
    context::ensure_context_lines(&handle, &db, &secrets, BOOK, None)
        .await
        .unwrap();
    // The stand-in answer names this book's people; another book retries it twice (tiny either way).
    let _ = aliases::ensure_person_aliases(&handle, &db, &secrets, BOOK).await;
    // On the first discussion: the book's summaries.
    summarize::generate_book_summaries(&handle, &db, &secrets, BOOK, "cost-summary", false, "auto")
        .await
        .unwrap();
    // While reading: every chapter opened once.
    let BookSource::Ready(source) = resolve_readable_source(&db, BOOK).unwrap() else {
        panic!("the book is not readable");
    };
    let sections = extract_source_text(&db, BOOK, &source).unwrap();
    let mut words = 0usize;
    for section in &sections {
        words += section
            .blocks
            .iter()
            .map(|block| block.text.split_whitespace().count())
            .sum::<usize>();
        let _ = crate::commands::pregloss::pregloss_section(
            handle.clone(),
            app.state::<Db>(),
            app.state::<Secrets>(),
            BOOK.to_string(),
            section.section_index,
            None,
            None,
        )
        .await;
        let _ = crate::commands::sentence_gloss::sentence_gloss_section(
            handle.clone(),
            app.state::<Db>(),
            app.state::<Secrets>(),
            BOOK.to_string(),
            section.section_index,
            None,
            None,
        )
        .await;
    }

    // On finishing: the reading review. Its prompt is the reading-stats
    // facts, not the book, so a month of evening sessions stands in for
    // reading it; the review comes back as a few hundred Chinese characters.
    {
        let day = 86_400_000i64;
        let start = 1_780_000_000_000i64;
        let conn = db.conn.lock().unwrap();
        for n in 0..30 {
            let began = start + n * day;
            conn.execute(
                "INSERT INTO reading_sessions (id, book_id, started_at, ended_at, active_seconds, created_at)
                 VALUES (?1, ?2, ?3, ?4, 2400, ?4)",
                rusqlite::params![format!("s{n}"), BOOK, began, began + 2_700_000],
            )
            .unwrap();
        }
        drop(conn);
        let facts = crate::commands::reading_stats::aggregate_review_facts_with_timezone(
            &db,
            start - day,
            start + 31 * day,
            Some(BOOK),
            -480,
        )
        .unwrap();
        let messages = crate::commands::reading_stats::reading_review_prompt(
            &crate::commands::reading_stats::review_ai_payload(facts),
            "zh",
        )
        .unwrap();
        let mut ledger = tally.lock().unwrap();
        let spend = ledger.jobs.entry("reading_review").or_default();
        spend.calls += 1;
        spend.input_tokens += messages
            .iter()
            .map(|message| estimate_tokens(&message.content) as u64 + 4)
            .sum::<u64>();
        spend.output_tokens += estimate_tokens(&chinese(400)) as u64;
    }

    let tally = tally.lock().unwrap().jobs.clone();
    let total = tally
        .values()
        .fold(JobSpend::default(), |sum, spend| JobSpend {
            calls: sum.calls + spend.calls,
            input_tokens: sum.input_tokens + spend.input_tokens,
            cached_input_tokens: sum.cached_input_tokens + spend.cached_input_tokens,
            output_tokens: sum.output_tokens + spend.output_tokens,
        });
    println!(
        "book: {book_path}\nsections: {}, words: {words}",
        sections.len()
    );
    println!(
        "{:<20}{:>8}{:>12}{:>12}{:>12}",
        "job", "calls", "input", "cached", "output"
    );
    for (job, spend) in tally.iter().chain([(&"total", &total)]) {
        println!(
            "{job:<20}{:>8}{:>12}{:>12}{:>12}",
            spend.calls, spend.input_tokens, spend.cached_input_tokens, spend.output_tokens
        );
    }
    if let Ok(out) = std::env::var("LANTERN_COST_OUT") {
        let json = serde_json::json!({
            "book": book_path, "sections": sections.len(), "words": words,
            "jobs": tally, "total": total,
        });
        std::fs::write(out, serde_json::to_string_pretty(&json).unwrap()).unwrap();
    }
    assert!(total.calls > 0, "nothing was asked");
}
