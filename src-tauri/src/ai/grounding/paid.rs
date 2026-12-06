//! Paid model results, kept by what was asked so the same question is never
//! bought twice.
//!
//! A grounding rebuild throws every chunk away and cuts new ones, so anything
//! stored against a chunk — its context line, its vector — used to go with it
//! and be bought again, even though chunking is deterministic and the new
//! chunks are usually byte-identical to the old. Here a result is stored
//! against its *input* instead: the hash of the exact messages sent, plus the
//! model they were sent to. Same input, same model, no call. A changed prompt,
//! a changed chapter around the passage, or a different model is a different
//! key and is asked afresh.
//!
//! Two stores, one rule:
//! - `ai_result_cache` keeps text answers (context lines, section and book
//!   summaries, the person-alias reply). Written through: every answer that is
//!   used is also kept here.
//! - `book_chunk_vector_pool` keeps vectors whose chunk was just rebuilt (see
//!   `index::ensure_index` and `vector::ensure_embeddings`). Moved, not
//!   copied, so a vector lives in exactly one place at a time.
//!
//! Both are device-local derived data like the rest of `grounding`: no sync
//! events, not in snapshots, never in the sync container. Neither holds a
//! credential — only a model name. Both are keyed by `book_id` and cleared
//! with their book (`sync::merge::BOOK_OWNED_TABLES`), and each pass prunes
//! the entries its book no longer refers to once it has finished.
//!
//! The `ai_reuse_paid_results` setting set to `false` switches both off, which
//! is exactly the behaviour before they existed: nothing is looked up, kept or
//! parked.

use rusqlite::{params, Connection, OptionalExtension};
use sha2::{Digest, Sha256};

use crate::commands::ai::ChatMessage;
use crate::db::Db;
use crate::error::AppResult;

const SETTING: &str = "ai_reuse_paid_results";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Kind {
    ContextLine,
    Summary,
    PersonAliases,
}

impl Kind {
    fn as_db(self) -> &'static str {
        match self {
            Self::ContextLine => "context_line",
            Self::Summary => "summary",
            Self::PersonAliases => "person_aliases",
        }
    }
}

/// On unless the reader (or a rollback) wrote `false`.
pub(crate) fn enabled(conn: &Connection) -> bool {
    conn.query_row(
        "SELECT value FROM settings WHERE key = ?1",
        params![SETTING],
        |row| row.get::<_, String>(0),
    )
    .optional()
    .ok()
    .flatten()
    .is_none_or(|value| value.trim() != "false")
}

/// What one call is stored under.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Key {
    pub(crate) kind: Kind,
    pub(crate) input_sha256: String,
    pub(crate) model: String,
}

/// The model a call pinned to one profile will be answered by, before it is
/// made. `None` falls back to the background profile, which is where every
/// grounding call goes unless a feature names its own.
///
/// Grounding calls never fail over to another profile — background work only
/// ever uses its one model (see `router::role_route`) — so the profile's model
/// is the model that answers. When no profile can be named the call is not cached at all.
fn pinned_model(conn: &Connection, profile_id: Option<&str>) -> Option<String> {
    let profile_id = match profile_id {
        Some(id) => id.to_string(),
        None => conn
            .query_row(
                "SELECT value FROM settings WHERE key = 'ai_background_profile_id'",
                [],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .ok()
            .flatten()?,
    };
    conn.query_row(
        "SELECT model FROM ai_profiles WHERE id = ?1",
        params![profile_id.trim()],
        |row| row.get::<_, String>(0),
    )
    .optional()
    .ok()
    .flatten()
    .map(|model| model.trim().to_string())
    .filter(|model| !model.is_empty())
}

/// The hash of everything that shapes the answer besides the model: every
/// message, in order, and the output cap. Length-prefixed so no two different
/// message lists can serialise to the same bytes.
pub(crate) fn input_sha256(messages: &[ChatMessage], max_tokens: Option<u32>) -> String {
    let mut hasher = Sha256::new();
    hasher.update(format!("max_tokens={max_tokens:?}\n").as_bytes());
    for message in messages {
        for part in [&message.role, &message.content] {
            hasher.update((part.len() as u64).to_le_bytes());
            hasher.update(part.as_bytes());
        }
    }
    format!("{:x}", hasher.finalize())
}

/// Builds the keys for one pass's calls. `None` when reuse is off or the
/// answering model cannot be named — either way the caller just makes its
/// calls, as it always did.
pub(crate) struct Keyer {
    kind: Kind,
    model: String,
}

pub(crate) fn keyer(db: &Db, kind: Kind, profile_id: Option<&str>) -> Option<Keyer> {
    let conn = db.reader();
    if !enabled(&conn) {
        return None;
    }
    Some(Keyer {
        kind,
        model: pinned_model(&conn, profile_id)?,
    })
}

impl Keyer {
    pub(crate) fn key(&self, messages: &[ChatMessage], max_tokens: Option<u32>) -> Key {
        Key {
            kind: self.kind,
            input_sha256: input_sha256(messages, max_tokens),
            model: self.model.clone(),
        }
    }
}

pub(crate) fn lookup(conn: &Connection, book_id: &str, key: &Key) -> AppResult<Option<String>> {
    Ok(conn
        .query_row(
            "SELECT output FROM ai_result_cache
             WHERE book_id = ?1 AND kind = ?2 AND input_sha256 = ?3 AND model = ?4",
            params![book_id, key.kind.as_db(), key.input_sha256, key.model],
            |row| row.get(0),
        )
        .optional()?)
}

pub(crate) fn store(conn: &Connection, book_id: &str, key: &Key, output: &str) -> AppResult<()> {
    conn.execute(
        "INSERT INTO ai_result_cache (book_id, kind, input_sha256, model, output, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(book_id, kind, input_sha256, model)
         DO UPDATE SET output = excluded.output, created_at = excluded.created_at",
        params![
            book_id,
            key.kind.as_db(),
            key.input_sha256,
            key.model,
            output,
            chrono::Utc::now().timestamp_millis()
        ],
    )?;
    Ok(())
}

/// Drop this book's entries of one kind whose input is not in `keep` — called
/// by a pass once it has finished, with the inputs its current results came
/// from. What is left out can no longer be asked for: the text it was cut from
/// is gone or the prompt has moved on.
pub(crate) fn keep_only(
    conn: &Connection,
    book_id: &str,
    kind: Kind,
    keep: &[String],
) -> AppResult<usize> {
    let keep = serde_json::to_string(keep)
        .map_err(|error| crate::error::AppError::Other(error.to_string()))?;
    Ok(conn.execute(
        "DELETE FROM ai_result_cache
         WHERE book_id = ?1 AND kind = ?2
           AND input_sha256 NOT IN (SELECT value FROM json_each(?3))",
        params![book_id, kind.as_db(), keep],
    )?)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn message(role: &str, content: &str) -> ChatMessage {
        ChatMessage {
            role: role.to_string(),
            content: content.to_string(),
        }
    }

    #[test]
    fn the_hash_moves_with_every_part_of_the_input() {
        let base = vec![message("system", "a"), message("user", "b")];
        let hash = input_sha256(&base, Some(120));
        assert_eq!(hash, input_sha256(&base.clone(), Some(120)));
        assert_ne!(hash, input_sha256(&base, Some(121)));
        assert_ne!(
            hash,
            input_sha256(&[message("system", "a"), message("user", "c")], Some(120))
        );
        // Moving a character across the boundary between two messages is a
        // different input, not the same bytes.
        assert_ne!(
            input_sha256(&[message("user", "ab"), message("user", "c")], None),
            input_sha256(&[message("user", "a"), message("user", "bc")], None)
        );
    }

    fn database() -> (tempfile::TempDir, Db) {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        db.conn
            .lock()
            .unwrap()
            .execute_batch(
                "INSERT INTO ai_profiles (id, label, provider, auth_mode, base_url, model, temperature,
                     enabled, priority, created_at, updated_at)
                 VALUES ('bg', 'bg', 'custom', 'api_key', 'http://127.0.0.1:9', 'model-a', 0.2, 1, 0, 0, 0);
                 INSERT INTO settings (key, value) VALUES ('ai_background_profile_id', 'bg');",
            )
            .unwrap();
        (directory, db)
    }

    #[test]
    fn a_key_names_the_background_model_and_a_switched_model_is_a_new_key() {
        let (_directory, db) = database();
        let messages = [message("user", "hello")];
        let first = keyer(&db, Kind::ContextLine, None)
            .unwrap()
            .key(&messages, None);
        assert_eq!(first.model, "model-a");
        db.conn
            .lock()
            .unwrap()
            .execute("UPDATE ai_profiles SET model = 'model-b'", [])
            .unwrap();
        let second = keyer(&db, Kind::ContextLine, None)
            .unwrap()
            .key(&messages, None);
        assert_eq!(second.input_sha256, first.input_sha256);
        assert_ne!(second, first);
    }

    #[test]
    fn switching_reuse_off_means_no_key_at_all() {
        let (_directory, db) = database();
        db.conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO settings (key, value) VALUES ('ai_reuse_paid_results', 'false')",
                [],
            )
            .unwrap();
        assert!(keyer(&db, Kind::Summary, None).is_none());
    }

    #[test]
    fn keep_only_drops_what_the_book_no_longer_refers_to() {
        let (_directory, db) = database();
        let conn = db.conn.lock().unwrap();
        let at = |sha: &str, kind| Key {
            kind,
            input_sha256: sha.to_string(),
            model: "m".to_string(),
        };
        store(&conn, "book", &at("a", Kind::ContextLine), "A").unwrap();
        store(&conn, "book", &at("b", Kind::ContextLine), "B").unwrap();
        store(&conn, "book", &at("c", Kind::Summary), "C").unwrap();
        store(&conn, "other", &at("b", Kind::ContextLine), "B").unwrap();

        assert_eq!(
            keep_only(&conn, "book", Kind::ContextLine, &["a".to_string()]).unwrap(),
            1
        );
        assert!(lookup(&conn, "book", &at("a", Kind::ContextLine))
            .unwrap()
            .is_some());
        assert!(lookup(&conn, "book", &at("b", Kind::ContextLine))
            .unwrap()
            .is_none());
        // Other kinds and other books are not this pass's to judge.
        assert!(lookup(&conn, "book", &at("c", Kind::Summary))
            .unwrap()
            .is_some());
        assert!(lookup(&conn, "other", &at("b", Kind::ContextLine))
            .unwrap()
            .is_some());
    }

    /// The hard gate for this whole module, end to end through the real
    /// passes against a fake provider that counts what it is asked: build a
    /// book's index and buy its context lines and vectors, force a rebuild,
    /// build again — and the second build must not ask for anything.
    mod rebuild {
        use std::io::Write as _;
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;

        use rusqlite::params;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        use crate::ai::grounding::{context, index, vector};
        use crate::db::Db;
        use crate::secrets::Secrets;

        #[derive(Default)]
        struct Calls {
            chat: AtomicUsize,
            embeddings: AtomicUsize,
        }

        /// An OpenAI-shaped server: chat completions answer with one fixed
        /// line, embeddings with a three-dimensional vector per input.
        async fn fake_provider() -> (String, Arc<Calls>) {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let base = format!("http://{}", listener.local_addr().unwrap());
            let calls = Arc::new(Calls::default());
            let counted = Arc::clone(&calls);
            tokio::spawn(async move {
                loop {
                    let Ok((mut stream, _)) = listener.accept().await else {
                        return;
                    };
                    let calls = Arc::clone(&counted);
                    tokio::spawn(async move {
                        let mut request = Vec::new();
                        let mut buffer = [0u8; 8192];
                        let (head, body) = loop {
                            let read = stream.read(&mut buffer).await.unwrap_or(0);
                            if read == 0 {
                                return;
                            }
                            request.extend_from_slice(&buffer[..read]);
                            let Some(end) = request.windows(4).position(|w| w == b"\r\n\r\n")
                            else {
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
                                break (head, request[end + 4..end + 4 + length].to_vec());
                            }
                        };
                        let (content_type, reply) = if head.contains("/embeddings") {
                            calls.embeddings.fetch_add(1, Ordering::SeqCst);
                            let inputs = serde_json::from_slice::<serde_json::Value>(&body)
                                .unwrap()["input"]
                                .as_array()
                                .unwrap()
                                .len();
                            let data = (0..inputs)
                                .map(|index| {
                                    serde_json::json!({"index": index, "embedding": [0.1, 0.2, index as f32]})
                                })
                                .collect::<Vec<_>>();
                            (
                                "application/json",
                                serde_json::json!({ "data": data }).to_string(),
                            )
                        } else {
                            calls.chat.fetch_add(1, Ordering::SeqCst);
                            (
                                "text/event-stream",
                                "data: {\"choices\":[{\"delta\":{\"content\":\"Mr. Bennet at Longbourn\"}}]}\n\ndata: [DONE]\n\n".to_string(),
                            )
                        };
                        let response = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}",
                            reply.len()
                        );
                        let _ = stream.write_all(response.as_bytes()).await;
                    });
                }
            });
            (base, calls)
        }

        /// Two chapters, long enough to cut into several chunks each.
        fn write_book(directory: &std::path::Path) {
            let paragraph = |chapter: usize, n: usize| {
                format!(
                    "<p>Chapter {chapter}, paragraph {n}: it is a truth universally acknowledged that a single man in possession of a good fortune must be in want of a wife, however little known the feelings or views of such a man may be on his first entering a neighbourhood.</p>"
                )
            };
            let chapter = |number: usize| {
                format!(
                    "<html><body>{}</body></html>",
                    (0..40).map(|n| paragraph(number, n)).collect::<String>()
                )
            };
            std::fs::create_dir_all(directory.join("books")).unwrap();
            let file = std::fs::File::create(directory.join("books/book.epub")).unwrap();
            let mut zip = zip::ZipWriter::new(file);
            let options = zip::write::SimpleFileOptions::default();
            let one = chapter(1);
            let two = chapter(2);
            for (name, contents) in [
                ("mimetype", "application/epub+zip"),
                ("META-INF/container.xml", "<?xml version=\"1.0\"?><container xmlns=\"urn:oasis:names:tc:opendocument:xmlns:container\" version=\"1.0\"><rootfiles><rootfile full-path=\"OEBPS/content.opf\" media-type=\"application/oebps-package+xml\"/></rootfiles></container>"),
                ("OEBPS/content.opf", "<?xml version=\"1.0\"?><package xmlns=\"http://www.idpf.org/2007/opf\" xmlns:dc=\"http://purl.org/dc/elements/1.1/\" version=\"2.0\" unique-identifier=\"id\"><metadata><dc:identifier id=\"id\">test</dc:identifier><dc:title>Test</dc:title><dc:language>en</dc:language></metadata><manifest><item id=\"c1\" href=\"one.xhtml\" media-type=\"application/xhtml+xml\"/><item id=\"c2\" href=\"two.xhtml\" media-type=\"application/xhtml+xml\"/></manifest><spine><itemref idref=\"c1\"/><itemref idref=\"c2\"/></spine></package>"),
                ("OEBPS/one.xhtml", one.as_str()),
                ("OEBPS/two.xhtml", two.as_str()),
            ] {
                zip.start_file(name, options).unwrap();
                zip.write_all(contents.as_bytes()).unwrap();
            }
            zip.finish().unwrap();
        }

        struct Library {
            /// Unique per test: `index`'s build claims are process-wide and
            /// the tests run side by side.
            book: &'static str,
            _directory: tempfile::TempDir,
            db: Db,
            secrets: Secrets,
            calls: Arc<Calls>,
        }

        /// `context::ensure_context_lines` holds one process-wide run slot and
        /// quietly backs off when it is taken, so these tests take turns.
        static SERIAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

        async fn library(book: &'static str) -> Library {
            let directory = tempfile::TempDir::new().unwrap();
            write_book(directory.path());
            let db = Db::init(directory.path()).unwrap();
            let secrets = Secrets::init_in_memory().unwrap();
            let (base, calls) = fake_provider().await;
            let profile = crate::ai::router::create_profile_with_api_mode(
                &db,
                "Fake".to_string(),
                "custom".to_string(),
                "api_key".to_string(),
                Some(base.clone()),
                "chat_completions".to_string(),
                "model-a".to_string(),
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
                "Key".to_string(),
                "secret".to_string(),
            )
            .unwrap();
            db.conn
                .lock()
                .unwrap()
                .execute_batch(&format!(
                    "INSERT INTO books (id, title, author, file_path, source_format, render_format,
                         source_file_path, status, progress, created_at, updated_at)
                     VALUES ('{book}', 'Test', 'Author', 'books/book.epub', 'epub', 'epub',
                         'books/book.epub', 'unread', 0, 1, 1);
                     INSERT INTO settings (key, value) VALUES
                         ('ai_background_profile_id', '{}'),
                         ('ai_embedding_configured', 'true'),
                         ('ai_embedding_endpoint', '{base}/v1/embeddings'),
                         ('ai_embedding_model', 'embed-a'),
                         ('ai_embedding_dimensions', '3');",
                    profile.id
                ))
                .unwrap();
            Library {
                book,
                _directory: directory,
                db,
                secrets,
                calls,
            }
        }

        /// One full build of the paid parts: context lines, then vectors.
        async fn build(library: &Library) -> (usize, usize) {
            let before = (
                library.calls.chat.load(Ordering::SeqCst),
                library.calls.embeddings.load(Ordering::SeqCst),
            );
            assert_eq!(
                index::ensure_index(&library.db, library.book).unwrap(),
                index::IndexStatus::Ready
            );
            let app = tauri::test::mock_app();
            context::ensure_context_lines(
                app.handle(),
                &library.db,
                &library.secrets,
                library.book,
                None,
            )
            .await
            .unwrap();
            let source = vector::source(&library.db, &library.secrets)
                .unwrap()
                .unwrap();
            vector::ensure_embeddings(&library.db, library.book, &source, None)
                .await
                .unwrap();
            (
                library.calls.chat.load(Ordering::SeqCst) - before.0,
                library.calls.embeddings.load(Ordering::SeqCst) - before.1,
            )
        }

        fn count(db: &Db, sql: &str) -> i64 {
            db.reader().query_row(sql, [], |row| row.get(0)).unwrap()
        }

        fn force_rechunk(library: &Library) {
            library
                .db
                .conn
                .lock()
                .unwrap()
                .execute(
                    "DELETE FROM book_index_state WHERE book_id = ?1",
                    params![library.book],
                )
                .unwrap();
        }

        #[tokio::test]
        async fn a_forced_rebuild_buys_nothing_twice() {
            let _turn = SERIAL.lock().await;
            let library = library("paid-rebuild").await;
            let (chat, embeddings) = build(&library).await;
            let chunks = count(&library.db, "SELECT COUNT(*) FROM book_chunks");
            assert!(
                chunks >= 4,
                "the fixture should cut into several chunks, got {chunks}"
            );
            assert_eq!(chat as i64, chunks, "the first build asks once per chunk");
            assert!(embeddings > 0);

            force_rechunk(&library);
            assert_eq!(
                build(&library).await,
                (0, 0),
                "the same text under the same model must not be asked for again"
            );
            assert_eq!(
                count(
                    &library.db,
                    "SELECT COUNT(*) FROM book_chunks WHERE context_line = 'Mr. Bennet at Longbourn'"
                ),
                chunks,
                "every new chunk got its line back"
            );
            // One copy of each vector: one row per chunk, nothing parked, no
            // second table.
            assert_eq!(
                count(&library.db, "SELECT COUNT(*) FROM book_chunk_embeddings"),
                chunks
            );
            assert_eq!(
                count(
                    &library.db,
                    "SELECT COUNT(*) FROM book_chunk_embeddings e JOIN book_chunks c ON c.id = e.chunk_id"
                ),
                chunks
            );
            assert_eq!(
                count(&library.db, "SELECT COUNT(*) FROM book_chunk_vector_pool"),
                0
            );
            assert_eq!(
                count(
                    &library.db,
                    "SELECT COUNT(*) FROM sqlite_master WHERE name = 'book_chunk_vectors'"
                ),
                0
            );
            assert_eq!(
                count(&library.db, "SELECT COUNT(*) FROM ai_result_cache"),
                count(
                    &library.db,
                    "SELECT COUNT(DISTINCT context_input_sha256) FROM book_chunks"
                ),
                "the cache holds what the chunks refer to and nothing more"
            );
        }

        #[tokio::test]
        async fn a_different_model_or_a_switched_off_cache_asks_again() {
            let _turn = SERIAL.lock().await;
            let library = library("paid-model").await;
            build(&library).await;
            let chunks = count(&library.db, "SELECT COUNT(*) FROM book_chunks") as usize;

            library
                .db
                .conn
                .lock()
                .unwrap()
                .execute("UPDATE ai_profiles SET model = 'model-b'", [])
                .unwrap();
            force_rechunk(&library);
            let (chat, _) = build(&library).await;
            assert_eq!(
                chat, chunks,
                "an answer from another model is not this one's"
            );

            library
                .db
                .conn
                .lock()
                .unwrap()
                .execute_batch(
                    "UPDATE settings SET value = 'embed-b' WHERE key = 'ai_embedding_model';",
                )
                .unwrap();
            force_rechunk(&library);
            let (chat, embeddings) = build(&library).await;
            assert_eq!(chat, 0, "model-b's answers are on file now");
            assert!(
                embeddings > 0,
                "a vector from another embedding model is not reused"
            );

            library
                .db
                .conn
                .lock()
                .unwrap()
                .execute(
                    "INSERT INTO settings (key, value) VALUES ('ai_reuse_paid_results', 'false')",
                    [],
                )
                .unwrap();
            force_rechunk(&library);
            let (chat, embeddings) = build(&library).await;
            assert_eq!(
                chat, chunks,
                "switched off, every line is asked for, as before"
            );
            assert!(embeddings > 0);
        }

        #[tokio::test]
        async fn a_changed_prompt_is_a_new_question() {
            let _turn = SERIAL.lock().await;
            let library = library("paid-prompt").await;
            build(&library).await;
            let chunks = count(&library.db, "SELECT COUNT(*) FROM book_chunks") as usize;
            // A different title is a different header in every prompt.
            library
                .db
                .conn
                .lock()
                .unwrap()
                .execute("UPDATE books SET title = 'Renamed'", [])
                .unwrap();
            force_rechunk(&library);
            let (chat, _) = build(&library).await;
            assert_eq!(chat, chunks);
        }

        #[tokio::test]
        async fn deleting_the_book_clears_what_only_it_paid_for() {
            let _turn = SERIAL.lock().await;
            let library = library("paid-delete").await;
            build(&library).await;
            force_rechunk(&library);
            // Leave something parked: rechunk without claiming the vectors.
            index::ensure_index(&library.db, library.book).unwrap();
            assert!(count(&library.db, "SELECT COUNT(*) FROM book_chunk_vector_pool") > 0);
            assert!(count(&library.db, "SELECT COUNT(*) FROM ai_result_cache") > 0);

            let mut conn = library.db.conn.lock().unwrap();
            let transaction = conn.transaction().unwrap();
            crate::sync::merge::cascade_delete(&transaction, "book", library.book, 1).unwrap();
            transaction.commit().unwrap();
            drop(conn);

            for table in [
                "ai_result_cache",
                "book_chunk_vector_pool",
                "book_chunk_embeddings",
            ] {
                assert_eq!(
                    count(&library.db, &format!("SELECT COUNT(*) FROM {table}")),
                    0,
                    "{table} still holds rows for the deleted book"
                );
            }
        }
    }
}
