use rusqlite::params;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, State};
use uuid::Uuid;

use crate::db::Db;
use crate::error::AppResult;
use crate::secrets::Secrets;
use crate::sync::events::{ChatMessagePayload, EventBody};
use crate::sync::merge::{entity, insert_tombstone};
use crate::sync::writer::SyncWriter;

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Chat {
    pub id: String,
    pub book_id: String,
    pub title: String,
    pub model: Option<String>,
    pub pinned: bool,
    pub metadata: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub book_title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message_count: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_message: Option<String>,
    /// The reader's first question — what the discussion list shows in bold.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub first_question: Option<String>,
    /// The book passage that first question was asked about, if it quoted
    /// one (a quote of an earlier reply is not a passage and is left out).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub first_passage: Option<String>,
    /// The latest answer, so the list can show what was said back rather
    /// than whatever message happened to come last.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_answer: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ChatMsg {
    pub id: String,
    pub chat_id: String,
    pub role: String,
    pub content: String,
    pub context: Option<String>,
    pub metadata: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// The `chats` columns `row_to_chat`/`row_to_chat_with_extras` read, named in
/// exactly one place so the various SELECTs can't drift out of order.
const CHAT_COLUMNS: &str = "id, book_id, title, model, pinned, metadata, created_at, updated_at";

/// The `chat_messages` columns `row_to_msg` reads, named in exactly one place.
const CHAT_MSG_COLUMNS: &str =
    "id, chat_id, role, content, context, metadata, created_at, updated_at";

fn row_to_chat(row: &rusqlite::Row) -> rusqlite::Result<Chat> {
    Ok(Chat {
        id: row.get("id")?,
        book_id: row.get("book_id")?,
        title: row.get("title")?,
        model: row.get("model")?,
        pinned: row.get::<_, i64>("pinned")? != 0,
        metadata: row.get("metadata")?,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
        book_title: None,
        message_count: None,
        last_message: None,
        first_question: None,
        first_passage: None,
        last_answer: None,
    })
}

/// Reads a `chats c LEFT JOIN books b` row. `b.title` collides with `c.title`
/// by name, so the query must alias it `AS book_title`; the two subqueries
/// are expression columns with no reliable name of their own, so the query
/// aliases those too (`AS message_count`, `AS last_message`).
fn row_to_chat_with_extras(row: &rusqlite::Row) -> rusqlite::Result<Chat> {
    Ok(Chat {
        id: row.get("id")?,
        book_id: row.get("book_id")?,
        title: row.get("title")?,
        model: row.get("model")?,
        pinned: row.get::<_, i64>("pinned")? != 0,
        metadata: row.get("metadata")?,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
        book_title: row.get("book_title")?,
        message_count: row.get("message_count")?,
        last_message: row.get("last_message")?,
        first_question: row.get("first_question")?,
        first_passage: row.get("first_passage")?,
        last_answer: row.get("last_answer")?,
    })
}

fn row_to_msg(row: &rusqlite::Row) -> rusqlite::Result<ChatMsg> {
    Ok(ChatMsg {
        id: row.get("id")?,
        chat_id: row.get("chat_id")?,
        role: row.get("role")?,
        content: row.get("content")?,
        context: row.get("context")?,
        metadata: row.get("metadata")?,
        created_at: row.get("created_at")?,
        updated_at: row.get("updated_at")?,
    })
}

#[tauri::command]
pub fn create_chat(
    book_id: String,
    title: Option<String>,
    model: Option<String>,
    db: State<'_, Db>,
    sync: State<'_, SyncWriter>,
) -> AppResult<Chat> {
    create_chat_inner(&book_id, title, model, &db, &sync)
}

pub(crate) fn create_chat_inner(
    book_id: &str,
    title: Option<String>,
    model: Option<String>,
    db: &Db,
    sync: &SyncWriter,
) -> AppResult<Chat> {
    let id = Uuid::new_v4().to_string();
    let title = title.unwrap_or_else(|| "New chat".to_string());
    let device = sync.self_device().to_string();

    let now = sync.with_tx_now(db, |tx, now, events| {
        tx.execute(
            "INSERT INTO chats (id, book_id, title, model, pinned, metadata, created_at, updated_at, updated_by_device)
             VALUES (?1, ?2, ?3, ?4, 0, NULL, ?5, ?5, ?6)",
            params![id, book_id, title, model, now, device],
        )?;
        events.push(EventBody::ChatCreate {
            id: id.clone(),
            book: book_id.to_string(),
            title: title.clone(),
            model: model.clone(),
        });
        Ok(now)
    })?;

    let chat = Chat {
        id: id.clone(),
        book_id: book_id.to_string(),
        title: title.clone(),
        model: model.clone(),
        pinned: false,
        metadata: None,
        created_at: now,
        updated_at: now,
        book_title: None,
        message_count: None,
        last_message: None,
        first_question: None,
        first_passage: None,
        last_answer: None,
    };

    Ok(chat)
}

pub(crate) fn query_chats(db: &Db, book_id: &str) -> AppResult<Vec<Chat>> {
    let conn = db.reader();
    let mut stmt = conn.prepare(&format!(
        "SELECT {CHAT_COLUMNS}
         FROM chats WHERE book_id = ?1
         ORDER BY pinned DESC, updated_at DESC",
    ))?;
    let chats = stmt
        .query_map(params![book_id], row_to_chat)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(chats)
}

#[tauri::command]
pub fn list_chats(book_id: String, db: State<'_, Db>) -> AppResult<Vec<Chat>> {
    query_chats(&db, &book_id)
}

fn message_metadata_has_context_cfi(metadata: Option<&str>, context_cfi: &str) -> bool {
    if context_cfi.is_empty() {
        return false;
    }
    let Some(metadata) = metadata else {
        return false;
    };
    let Ok(value) = serde_json::from_str::<serde_json::Value>(metadata) else {
        return false;
    };
    if value.get("cfi").and_then(serde_json::Value::as_str) == Some(context_cfi) {
        return true;
    }
    value
        .get("contexts")
        .and_then(serde_json::Value::as_array)
        .is_some_and(|contexts| {
            contexts.iter().any(|context| {
                context.get("cfi").and_then(serde_json::Value::as_str) == Some(context_cfi)
            })
        })
}

pub(crate) fn find_chat_by_context_cfi_inner(
    db: &Db,
    book_id: &str,
    context_cfi: &str,
) -> AppResult<Option<Chat>> {
    let conn = db.reader();
    let mut stmt = conn.prepare(
        "SELECT c.id, c.book_id, c.title, c.model, c.pinned, c.metadata,
                c.created_at, c.updated_at, m.metadata AS message_metadata
         FROM chats c
         JOIN chat_messages m ON m.chat_id = c.id
         WHERE c.book_id = ?1 AND m.role = 'user'
         ORDER BY m.created_at DESC, m.rowid DESC",
    )?;
    let rows = stmt.query_map(params![book_id], |row| {
        Ok((
            row_to_chat(row)?,
            row.get::<_, Option<String>>("message_metadata")?,
        ))
    })?;
    for row in rows {
        let (chat, metadata) = row?;
        if message_metadata_has_context_cfi(metadata.as_deref(), context_cfi) {
            return Ok(Some(chat));
        }
    }
    Ok(None)
}

/// Finds the most recently used conversation that quoted this exact book
/// range. The displayed text is deliberately absent from the lookup: identical
/// words at different positions must remain separate conversations.
#[tauri::command]
pub fn find_chat_by_context_cfi(
    book_id: String,
    context_cfi: String,
    db: State<'_, Db>,
) -> AppResult<Option<Chat>> {
    find_chat_by_context_cfi_inner(&db, &book_id, &context_cfi)
}

#[tauri::command]
pub fn list_all_chats(db: State<'_, Db>) -> AppResult<Vec<Chat>> {
    let conn = db.reader();
    query_all_chats(&conn)
}

/// Every chat with what the discussion list draws from it: the book's title,
/// how long it ran, the first question and the passage it was about, and the
/// latest answer. Subqueries ride `idx_chat_msg_chat_id`, so each costs one
/// index seek per chat.
///
/// A quoted earlier reply is stored the same way a quoted passage is (the
/// `context` column), told apart only by `"contextKind":"reply"` in the
/// message's metadata. `serializeMessageMetadata` writes that JSON compactly,
/// so a substring test finds it without `json_extract`, which would fail the
/// whole query on one row of malformed metadata.
pub(crate) fn query_all_chats(conn: &rusqlite::Connection) -> AppResult<Vec<Chat>> {
    let mut stmt = conn.prepare(
        "SELECT c.id, c.book_id, c.title, c.model, c.pinned, c.metadata, c.created_at, c.updated_at,
                b.title AS book_title,
                (SELECT COUNT(*) FROM chat_messages WHERE chat_id = c.id) AS message_count,
                (SELECT content FROM chat_messages WHERE chat_id = c.id ORDER BY created_at DESC, rowid DESC LIMIT 1) AS last_message,
                (SELECT content FROM chat_messages WHERE chat_id = c.id AND role = 'user'
                   ORDER BY created_at ASC, rowid ASC LIMIT 1) AS first_question,
                (SELECT context FROM chat_messages WHERE chat_id = c.id AND role = 'user'
                   AND context IS NOT NULL AND context <> ''
                   AND COALESCE(metadata, '') NOT LIKE '%\"contextKind\":\"reply\"%'
                   ORDER BY created_at ASC, rowid ASC LIMIT 1) AS first_passage,
                (SELECT content FROM chat_messages WHERE chat_id = c.id AND role = 'assistant'
                   AND content <> '' ORDER BY created_at DESC, rowid DESC LIMIT 1) AS last_answer
         FROM chats c LEFT JOIN books b ON c.book_id = b.id
         ORDER BY c.pinned DESC, c.updated_at DESC",
    )?;
    let chats = stmt
        .query_map([], row_to_chat_with_extras)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(chats)
}

#[tauri::command]
pub fn get_chat(chat_id: String, db: State<'_, Db>) -> AppResult<Chat> {
    let conn = db.reader();
    let chat = conn.query_row(
        &format!("SELECT {CHAT_COLUMNS} FROM chats WHERE id = ?1"),
        params![chat_id],
        row_to_chat,
    )?;
    Ok(chat)
}

#[tauri::command]
pub fn delete_chat(
    chat_id: String,
    db: State<'_, Db>,
    sync: State<'_, SyncWriter>,
) -> AppResult<()> {
    delete_chats_inner(&[chat_id], &db, &sync).map(|_| ())
}

pub(crate) fn delete_chats_inner(ids: &[String], db: &Db, sync: &SyncWriter) -> AppResult<usize> {
    let deleted = sync.with_tx_now(db, |tx, timestamp, events| {
        let mut deleted = 0;
        for id in ids {
            crate::sync::validation::validate_entity_id(id)?;
            let exists: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM chats WHERE id = ?1)",
                params![id],
                |row| row.get(0),
            )?;
            if !exists {
                continue;
            }
            tx.execute("DELETE FROM chat_messages WHERE chat_id = ?1", params![id])?;
            let changed = tx.execute("DELETE FROM chats WHERE id = ?1", params![id])?;
            if changed > 0 {
                insert_tombstone(tx, entity::CHAT, id, timestamp)?;
                events.push(EventBody::ChatDelete { id: id.clone() });
                deleted += 1;
            }
        }
        Ok(deleted)
    })?;
    // An answer still being written into a deleted discussion stops, and
    // keeps nothing.
    crate::commands::ai::discard_chat_answers(ids);
    Ok(deleted)
}

#[tauri::command]
pub fn rename_chat(
    chat_id: String,
    title: String,
    db: State<'_, Db>,
    sync: State<'_, SyncWriter>,
) -> AppResult<()> {
    rename_chat_inner(&chat_id, &title, &db, &sync)
}

pub(crate) fn rename_chat_inner(
    chat_id: &str,
    title: &str,
    db: &Db,
    sync: &SyncWriter,
) -> AppResult<()> {
    let device = sync.self_device().to_string();
    sync.with_tx_now(db, |tx, now, events| {
        tx.execute(
            "UPDATE chats SET title = ?1, updated_at = ?2, updated_by_device = ?3 WHERE id = ?4",
            params![title, now, device, chat_id],
        )?;
        events.push(EventBody::ChatRename {
            id: chat_id.to_string(),
            title: title.to_string(),
        });
        Ok(())
    })
}

pub(crate) fn query_chat_messages(db: &Db, chat_id: &str) -> AppResult<Vec<ChatMsg>> {
    let conn = db.reader();
    let mut stmt = conn.prepare(&format!(
        "SELECT {CHAT_MSG_COLUMNS}
         FROM chat_messages WHERE chat_id = ?1
         ORDER BY created_at ASC",
    ))?;
    let msgs = stmt
        .query_map(params![chat_id], row_to_msg)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(msgs)
}

#[tauri::command]
pub fn list_chat_messages(chat_id: String, db: State<'_, Db>) -> AppResult<Vec<ChatMsg>> {
    query_chat_messages(&db, &chat_id)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn save_chat_message(
    chat_id: String,
    role: String,
    content: String,
    context: Option<String>,
    metadata: Option<String>,
    app: AppHandle,
    db: State<'_, Db>,
    sync: State<'_, SyncWriter>,
    secrets: State<'_, Secrets>,
) -> AppResult<ChatMsg> {
    let msg = save_chat_message_inner(&chat_id, &role, &content, context, metadata, &db, &sync)?;

    // Follow-up capture is a local insert — negligible next to the network
    // round trip the chat reply itself makes — but the classification call
    // it may go on to trigger never is, so that part is fully detached
    // below. See commands::followup_difficulty's module doc.
    match crate::commands::followup_difficulty::capture(
        &db,
        &msg.chat_id,
        &msg.id,
        &msg.role,
        &msg.content,
        msg.context.as_deref(),
    ) {
        Ok(_) => {
            crate::commands::followup_difficulty::maybe_spawn_batch(
                app.clone(),
                Db::clone(&db),
                Secrets::clone(&secrets),
            );
        }
        Err(error) => {
            // Never let a bookkeeping failure surface as a failure to send
            // the reader's message — the message is already saved above.
            log::debug!("followup_difficulty: capture skipped: {error}");
        }
    }

    // Independent of whether *this* message was itself a follow-up: the
    // profile summarizer's own threshold is newly-classified follow-ups
    // since its last revision, which only grows as `followup_difficulty`'s
    // batches land. Cheap to check on every save — see its module doc.
    crate::commands::profile::maybe_spawn_summarize(app, Db::clone(&db), Secrets::clone(&secrets));

    Ok(msg)
}

pub(crate) fn save_chat_message_inner(
    chat_id: &str,
    role: &str,
    content: &str,
    context: Option<String>,
    metadata: Option<String>,
    db: &Db,
    sync: &SyncWriter,
) -> AppResult<ChatMsg> {
    let id = Uuid::new_v4().to_string();
    let device = sync.self_device().to_string();

    let now = sync.with_tx_now(db, |tx, now, events| {
        tx.execute(
            "INSERT INTO chat_messages
             (id, chat_id, role, content, context, metadata, created_at, updated_at, updated_by_device)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7, ?8)",
            params![id, chat_id, role, content, context, metadata, now, device],
        )?;
        // Bump the parent chat's updated_at — same pattern the merge engine
        // uses on `chat.message.add` (LWW guard avoids dragging chats
        // backward when older peer messages replay).
        tx.execute(
            "UPDATE chats SET updated_at = ?1, updated_by_device = ?2
             WHERE id = ?3
               AND (updated_at < ?1 OR (updated_at = ?1 AND updated_by_device < ?2))",
            params![now, device, chat_id],
        )?;
        events.push(EventBody::ChatMessageAdd(ChatMessagePayload {
            id: id.clone(),
            chat_id: chat_id.to_string(),
            role: role.to_string(),
            content: content.to_string(),
            context: context.clone(),
            metadata: metadata.clone(),
        }));
        Ok(now)
    })?;

    let msg = ChatMsg {
        id: id.clone(),
        chat_id: chat_id.to_string(),
        role: role.to_string(),
        content: content.to_string(),
        context: context.clone(),
        metadata: metadata.clone(),
        created_at: now,
        updated_at: now,
    };

    Ok(msg)
}

#[tauri::command]
pub fn replace_chat_message(
    message_id: String,
    content: String,
    metadata: Option<String>,
    db: State<'_, Db>,
    sync: State<'_, SyncWriter>,
) -> AppResult<ChatMsg> {
    replace_chat_message_inner(&message_id, &content, metadata, &db, &sync)
}

pub(crate) fn replace_chat_message_inner(
    message_id: &str,
    content: &str,
    metadata: Option<String>,
    db: &Db,
    sync: &SyncWriter,
) -> AppResult<ChatMsg> {
    crate::sync::validation::validate_entity_id(message_id)?;
    let device = sync.self_device().to_string();
    let message = sync.with_tx_now(db, |tx, now, events| {
        let mut message = tx.query_row(
            &format!("SELECT {CHAT_MSG_COLUMNS} FROM chat_messages WHERE id = ?1"),
            params![message_id],
            row_to_msg,
        )?;
        if message.role != "assistant" {
            return Err(crate::error::AppError::Other(
                "CHAT_MESSAGE_REPLACE_FORBIDDEN".to_string(),
            ));
        }
        // The replace event carries only what a replace changes: content and
        // metadata. Peers reject a replace that also carries `context`, or
        // whose content is blank or oversized — and one rejected event drops
        // that device's whole log on every peer. So build the event first and
        // refuse the edit here, before anything is written, if a peer would
        // refuse it there.
        let payload = ChatMessagePayload {
            id: message.id.clone(),
            chat_id: message.chat_id.clone(),
            role: message.role.clone(),
            content: content.to_string(),
            context: None,
            metadata: metadata.clone(),
        };
        crate::sync::validation::validate_chat_message_replace_payload(&payload).map_err(|_| {
            crate::error::AppError::Other("CHAT_MESSAGE_REPLACE_INVALID".to_string())
        })?;
        tx.execute(
            "UPDATE chat_messages
             SET content = ?1, metadata = ?2, updated_at = ?3, updated_by_device = ?4
             WHERE id = ?5",
            params![content, metadata, now, device, message_id],
        )?;
        tx.execute(
            "UPDATE chats SET updated_at = ?1, updated_by_device = ?2 WHERE id = ?3",
            params![now, device, message.chat_id],
        )?;
        message.content = content.to_string();
        message.metadata = metadata.clone();
        message.updated_at = now;
        events.push(EventBody::ChatMessageReplace(payload));
        Ok(message)
    })?;
    Ok(message)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::Db;
    use tempfile::TempDir;

    fn setup() -> (TempDir, Db) {
        let dir = TempDir::new().unwrap();
        let db = Db::init(dir.path()).unwrap();
        // Insert a test book for foreign key references
        let conn = db.conn.lock().unwrap();
        let t0: i64 = 1704067200000; // 2024-01-01T00:00:00Z
        conn.execute(
            "INSERT INTO books (id, title, author, file_path, status, progress, created_at, updated_at)
             VALUES ('book1', 'Test Book', 'Author', 'books/test.epub', 'reading', 0, ?1, ?1)",
            params![t0],
        ).unwrap();
        conn.execute(
            "INSERT INTO books (id, title, author, file_path, status, progress, created_at, updated_at)
             VALUES ('book2', 'Second Book', 'Author 2', 'books/test2.epub', 'reading', 0, ?1, ?1)",
            params![t0],
        ).unwrap();
        drop(conn);
        (dir, db)
    }

    fn insert_chat(db: &Db, id: &str, book_id: &str, title: &str) {
        let conn = db.conn.lock().unwrap();
        let now = chrono::Utc::now().timestamp_millis();
        conn.execute(
            "INSERT INTO chats (id, book_id, title, pinned, created_at, updated_at)
             VALUES (?1, ?2, ?3, 0, ?4, ?4)",
            params![id, book_id, title, now],
        )
        .unwrap();
    }

    fn insert_msg(db: &Db, chat_id: &str, role: &str, content: &str) {
        let conn = db.conn.lock().unwrap();
        let id = Uuid::new_v4().to_string();
        let now = chrono::Utc::now().timestamp_millis();
        conn.execute(
            "INSERT INTO chat_messages (id, chat_id, role, content, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?5)",
            params![id, chat_id, role, content, now],
        )
        .unwrap();
    }

    fn count_chats(db: &Db) -> i64 {
        let conn = db.conn.lock().unwrap();
        conn.query_row("SELECT COUNT(*) FROM chats", [], |r| r.get(0))
            .unwrap()
    }

    fn count_messages(db: &Db) -> i64 {
        let conn = db.conn.lock().unwrap();
        conn.query_row("SELECT COUNT(*) FROM chat_messages", [], |r| r.get(0))
            .unwrap()
    }

    // --- create_chat ---

    #[test]
    fn test_create_chat_default_title() {
        let (_dir, db) = setup();
        let conn = db.conn.lock().unwrap();
        let id = Uuid::new_v4().to_string();
        let now = chrono::Utc::now().timestamp_millis();
        conn.execute(
            "INSERT INTO chats (id, book_id, title, pinned, created_at, updated_at)
             VALUES (?1, 'book1', 'New chat', 0, ?2, ?2)",
            params![id, now],
        )
        .unwrap();

        let chat: Chat = conn
            .query_row(
                &format!("SELECT {CHAT_COLUMNS} FROM chats WHERE id = ?1"),
                params![id],
                row_to_chat,
            )
            .unwrap();

        assert_eq!(chat.title, "New chat");
        assert_eq!(chat.book_id, "book1");
        assert!(!chat.pinned);
        assert!(chat.model.is_none());
    }

    #[test]
    fn test_create_chat_custom_title() {
        let (_dir, db) = setup();
        let conn = db.conn.lock().unwrap();
        let id = Uuid::new_v4().to_string();
        let now = chrono::Utc::now().timestamp_millis();
        conn.execute(
            "INSERT INTO chats (id, book_id, title, model, pinned, created_at, updated_at)
             VALUES (?1, 'book1', 'My Discussion', 'gpt-4o', 0, ?2, ?2)",
            params![id, now],
        )
        .unwrap();

        let chat: Chat = conn
            .query_row(
                &format!("SELECT {CHAT_COLUMNS} FROM chats WHERE id = ?1"),
                params![id],
                row_to_chat,
            )
            .unwrap();

        assert_eq!(chat.title, "My Discussion");
        assert_eq!(chat.model, Some("gpt-4o".to_string()));
    }

    // --- list_chats ---

    #[test]
    fn test_list_chats_filters_by_book() {
        let (_dir, db) = setup();
        insert_chat(&db, "c1", "book1", "Chat A");
        insert_chat(&db, "c2", "book1", "Chat B");
        insert_chat(&db, "c3", "book2", "Chat C");

        let conn = db.conn.lock().unwrap();
        let mut stmt = conn
            .prepare(&format!(
                "SELECT {CHAT_COLUMNS}
             FROM chats WHERE book_id = ?1 ORDER BY updated_at DESC",
            ))
            .unwrap();
        let chats: Vec<Chat> = stmt
            .query_map(params!["book1"], row_to_chat)
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();

        assert_eq!(chats.len(), 2);
        assert!(chats.iter().all(|c| c.book_id == "book1"));
    }

    #[test]
    fn test_list_chats_empty() {
        let (_dir, db) = setup();
        let conn = db.conn.lock().unwrap();
        let mut stmt = conn
            .prepare(&format!(
                "SELECT {CHAT_COLUMNS}
             FROM chats WHERE book_id = ?1",
            ))
            .unwrap();
        let chats: Vec<Chat> = stmt
            .query_map(params!["book1"], row_to_chat)
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();

        assert!(chats.is_empty());
    }

    // --- list_all_chats ---

    #[test]
    fn test_list_all_chats_with_extras() {
        let (_dir, db) = setup();
        insert_chat(&db, "c1", "book1", "Chat A");
        insert_msg(&db, "c1", "user", "Hello");
        insert_msg(&db, "c1", "assistant", "Hi there!");

        let conn = db.conn.lock().unwrap();
        let chats = query_all_chats(&conn).unwrap();

        assert_eq!(chats.len(), 1);
        assert_eq!(chats[0].book_title, Some("Test Book".to_string()));
        assert_eq!(chats[0].message_count, Some(2));
        assert_eq!(chats[0].last_message, Some("Hi there!".to_string()));
        assert_eq!(chats[0].first_question, Some("Hello".to_string()));
        assert_eq!(chats[0].first_passage, None);
        assert_eq!(chats[0].last_answer, Some("Hi there!".to_string()));
    }

    /// The list shows the passage the discussion began on, the first
    /// question, and the latest answer — even when a later question is the
    /// last message, and never a quoted earlier reply in place of a passage.
    #[test]
    fn test_list_all_chats_first_question_passage_and_last_answer() {
        let (_dir, db) = setup();
        insert_chat(&db, "c1", "book1", "Chat A");
        {
            let conn = db.conn.lock().unwrap();
            // id, role, content, context, metadata, created_at
            type Row<'a> = (
                &'a str,
                &'a str,
                &'a str,
                Option<&'a str>,
                Option<&'a str>,
                i64,
            );
            let rows: [Row; 4] = [
                (
                    "m1",
                    "user",
                    "What does it mean?",
                    Some("messing about in boats"),
                    Some(r#"{"cfi":"epubcfi(/6/4)"}"#),
                    1,
                ),
                ("m2", "assistant", "It means idling.", None, None, 2),
                (
                    "m3",
                    "user",
                    "And this?",
                    Some("It means idling."),
                    Some(r#"{"contextKind":"reply"}"#),
                    3,
                ),
                ("m4", "assistant", "That too.", None, None, 4),
            ];
            for (id, role, content, context, metadata, at) in rows {
                conn.execute(
                    "INSERT INTO chat_messages (id, chat_id, role, content, context, metadata, created_at, updated_at)
                     VALUES (?1, 'c1', ?2, ?3, ?4, ?5, ?6, ?6)",
                    params![id, role, content, context, metadata, at],
                ).unwrap();
            }
            conn.execute(
                "INSERT INTO chat_messages (id, chat_id, role, content, created_at, updated_at)
                 VALUES ('m5', 'c1', 'user', 'One more?', 5, 5)",
                [],
            )
            .unwrap();
        }

        let conn = db.conn.lock().unwrap();
        let chats = query_all_chats(&conn).unwrap();
        assert_eq!(
            chats[0].first_question.as_deref(),
            Some("What does it mean?")
        );
        assert_eq!(
            chats[0].first_passage.as_deref(),
            Some("messing about in boats")
        );
        assert_eq!(chats[0].last_answer.as_deref(), Some("That too."));
        assert_eq!(chats[0].last_message.as_deref(), Some("One more?"));
    }

    /// A discussion whose only quote is an earlier reply has no passage.
    #[test]
    fn test_list_all_chats_reply_quote_is_not_a_passage() {
        let (_dir, db) = setup();
        insert_chat(&db, "c1", "book1", "Chat A");
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO chat_messages (id, chat_id, role, content, context, metadata, created_at, updated_at)
                 VALUES ('m1', 'c1', 'user', 'Why?', 'an earlier answer', '{\"contextKind\":\"reply\"}', 1, 1)",
                [],
            ).unwrap();
        }
        let conn = db.conn.lock().unwrap();
        let chats = query_all_chats(&conn).unwrap();
        assert_eq!(chats[0].first_passage, None);
        assert_eq!(chats[0].last_answer, None);
    }

    // --- delete_chat (transaction) ---

    #[test]
    fn test_delete_chat_removes_messages() {
        let (_dir, db) = setup();
        insert_chat(&db, "c1", "book1", "Chat A");
        insert_msg(&db, "c1", "user", "Hello");
        insert_msg(&db, "c1", "assistant", "Hi!");

        assert_eq!(count_chats(&db), 1);
        assert_eq!(count_messages(&db), 2);

        // Delete in transaction
        {
            let conn = db.conn.lock().unwrap();
            let tx = conn.unchecked_transaction().unwrap();
            tx.execute(
                "DELETE FROM chat_messages WHERE chat_id = ?1",
                params!["c1"],
            )
            .unwrap();
            tx.execute("DELETE FROM chats WHERE id = ?1", params!["c1"])
                .unwrap();
            tx.commit().unwrap();
        }

        assert_eq!(count_chats(&db), 0);
        assert_eq!(count_messages(&db), 0);
    }

    #[test]
    fn test_delete_chat_does_not_affect_other_chats() {
        let (_dir, db) = setup();
        insert_chat(&db, "c1", "book1", "Chat A");
        insert_chat(&db, "c2", "book1", "Chat B");
        insert_msg(&db, "c1", "user", "Hello");
        insert_msg(&db, "c2", "user", "World");

        {
            let conn = db.conn.lock().unwrap();
            let tx = conn.unchecked_transaction().unwrap();
            tx.execute(
                "DELETE FROM chat_messages WHERE chat_id = ?1",
                params!["c1"],
            )
            .unwrap();
            tx.execute("DELETE FROM chats WHERE id = ?1", params!["c1"])
                .unwrap();
            tx.commit().unwrap();
        }

        assert_eq!(count_chats(&db), 1);
        assert_eq!(count_messages(&db), 1);
    }

    // --- delete_book cleans up chats ---

    #[test]
    fn test_delete_book_cleans_up_chats_and_messages() {
        let (_dir, db) = setup();
        insert_chat(&db, "c1", "book1", "Chat A");
        insert_chat(&db, "c2", "book1", "Chat B");
        insert_chat(&db, "c3", "book2", "Chat C");
        insert_msg(&db, "c1", "user", "msg1");
        insert_msg(&db, "c2", "user", "msg2");
        insert_msg(&db, "c3", "user", "msg3");

        assert_eq!(count_chats(&db), 3);
        assert_eq!(count_messages(&db), 3);

        // Simulate delete_book for book1
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "DELETE FROM chat_messages WHERE chat_id IN (SELECT id FROM chats WHERE book_id = ?1)",
                params!["book1"],
            ).unwrap();
            conn.execute("DELETE FROM chats WHERE book_id = ?1", params!["book1"])
                .unwrap();
            conn.execute("DELETE FROM books WHERE id = ?1", params!["book1"])
                .unwrap();
        }

        // book2's chat and message should remain
        assert_eq!(count_chats(&db), 1);
        assert_eq!(count_messages(&db), 1);
    }

    // --- rename_chat ---

    #[test]
    fn test_rename_chat() {
        let (_dir, db) = setup();
        insert_chat(&db, "c1", "book1", "New chat");

        let conn = db.conn.lock().unwrap();
        let now = chrono::Utc::now().timestamp_millis();
        conn.execute(
            "UPDATE chats SET title = ?1, updated_at = ?2 WHERE id = ?3",
            params!["Renamed", now, "c1"],
        )
        .unwrap();

        let chat: Chat = conn
            .query_row(
                &format!("SELECT {CHAT_COLUMNS} FROM chats WHERE id = ?1"),
                params!["c1"],
                row_to_chat,
            )
            .unwrap();

        assert_eq!(chat.title, "Renamed");
    }

    // --- save_chat_message ---

    #[test]
    fn test_save_message_updates_chat_updated_at() {
        let (_dir, db) = setup();
        insert_chat(&db, "c1", "book1", "Chat A");

        let original_updated: i64 = {
            let conn = db.conn.lock().unwrap();
            conn.query_row("SELECT updated_at FROM chats WHERE id = 'c1'", [], |r| {
                r.get(0)
            })
            .unwrap()
        };

        std::thread::sleep(std::time::Duration::from_millis(10));

        // Insert message and update chat's updated_at
        {
            let conn = db.conn.lock().unwrap();
            let now = chrono::Utc::now().timestamp_millis();
            conn.execute(
                "INSERT INTO chat_messages (id, chat_id, role, content, created_at, updated_at)
                 VALUES ('m1', 'c1', 'user', 'Hello', ?1, ?1)",
                params![now],
            )
            .unwrap();
            conn.execute(
                "UPDATE chats SET updated_at = ?1 WHERE id = 'c1'",
                params![now],
            )
            .unwrap();
        }

        let new_updated: i64 = {
            let conn = db.conn.lock().unwrap();
            conn.query_row("SELECT updated_at FROM chats WHERE id = 'c1'", [], |r| {
                r.get(0)
            })
            .unwrap()
        };

        assert_ne!(original_updated, new_updated);
    }

    // --- list_chat_messages ---

    #[test]
    fn test_list_messages_ordered_by_created_at() {
        let (_dir, db) = setup();
        insert_chat(&db, "c1", "book1", "Chat A");

        {
            let conn = db.conn.lock().unwrap();
            let t1: i64 = 1704067200000; // 2024-01-01T00:00:00Z
            let t2: i64 = 1704067201000; // 2024-01-01T00:00:01Z
            let t3: i64 = 1704067202000; // 2024-01-01T00:00:02Z
            conn.execute(
                "INSERT INTO chat_messages (id, chat_id, role, content, created_at, updated_at)
                 VALUES ('m1', 'c1', 'user', 'First', ?1, ?1)",
                params![t1],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO chat_messages (id, chat_id, role, content, context, created_at, updated_at)
                 VALUES ('m2', 'c1', 'assistant', 'Second', NULL, ?1, ?1)",
                params![t2],
            ).unwrap();
            conn.execute(
                "INSERT INTO chat_messages (id, chat_id, role, content, context, created_at, updated_at)
                 VALUES ('m3', 'c1', 'user', 'Third', 'some highlighted text', ?1, ?1)",
                params![t3],
            ).unwrap();
        }

        let conn = db.conn.lock().unwrap();
        let mut stmt = conn
            .prepare(&format!(
                "SELECT {CHAT_MSG_COLUMNS}
             FROM chat_messages WHERE chat_id = ?1 ORDER BY created_at ASC",
            ))
            .unwrap();
        let msgs: Vec<ChatMsg> = stmt
            .query_map(params!["c1"], row_to_msg)
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();

        assert_eq!(msgs.len(), 3);
        assert_eq!(msgs[0].content, "First");
        assert_eq!(msgs[1].content, "Second");
        assert_eq!(msgs[2].content, "Third");
        assert_eq!(msgs[2].context, Some("some highlighted text".to_string()));
    }

    #[test]
    fn test_find_chat_by_exact_context_cfi_not_display_text() {
        let (_dir, db) = setup();
        insert_chat(&db, "c1", "book1", "First occurrence");
        insert_chat(&db, "c2", "book1", "Second occurrence");
        insert_chat(&db, "c3", "book2", "Other book");

        let conn = db.conn.lock().unwrap();
        let t1: i64 = 1704067200000;
        let t2: i64 = 1704067201000;
        conn.execute(
            "INSERT INTO chat_messages
             (id, chat_id, role, content, context, metadata, created_at, updated_at)
             VALUES ('m1', 'c1', 'user', 'What does this mean?', 'remain', ?1, ?2, ?2)",
            params![r#"{"cfi":"epubcfi(/6/2!/4/2:10,/4/2:16)"}"#, t1],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO chat_messages
             (id, chat_id, role, content, context, metadata, created_at, updated_at)
             VALUES ('m2', 'c2', 'user', 'What does this mean?', 'remain', ?1, ?2, ?2)",
            params![r#"{"cfi":"epubcfi(/6/4!/4/2:10,/4/2:16)"}"#, t2],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO chat_messages
             (id, chat_id, role, content, context, metadata, created_at, updated_at)
             VALUES ('m3', 'c3', 'user', 'What does this mean?', 'remain', ?1, ?2, ?2)",
            params![r#"{"cfi":"epubcfi(/6/2!/4/2:10,/4/2:16)"}"#, t2],
        )
        .unwrap();
        drop(conn);

        let first = find_chat_by_context_cfi_inner(&db, "book1", "epubcfi(/6/2!/4/2:10,/4/2:16)")
            .unwrap()
            .unwrap();
        let second = find_chat_by_context_cfi_inner(&db, "book1", "epubcfi(/6/4!/4/2:10,/4/2:16)")
            .unwrap()
            .unwrap();

        assert_eq!(first.id, "c1");
        assert_eq!(second.id, "c2");
        assert!(
            find_chat_by_context_cfi_inner(&db, "book1", "epubcfi(/missing)")
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn test_find_chat_matches_any_stacked_quote_location() {
        let (_dir, db) = setup();
        insert_chat(&db, "c1", "book1", "Comparison");
        let conn = db.conn.lock().unwrap();
        let now: i64 = 1704067200000;
        conn.execute(
            "INSERT INTO chat_messages
             (id, chat_id, role, content, context, metadata, created_at, updated_at)
             VALUES ('m1', 'c1', 'user', 'Compare these', 'first', ?1, ?2, ?2)",
            params![
                r#"{"cfi":"epubcfi(/first)","contexts":[{"text":"first","cfi":"epubcfi(/first)"},{"text":"second","cfi":"epubcfi(/second)"}]}"#,
                now
            ],
        )
        .unwrap();
        drop(conn);

        let found = find_chat_by_context_cfi_inner(&db, "book1", "epubcfi(/second)")
            .unwrap()
            .unwrap();
        assert_eq!(found.id, "c1");
    }

    // --- metadata JSON field ---

    #[test]
    fn test_metadata_json_roundtrip() {
        let (_dir, db) = setup();
        let conn = db.conn.lock().unwrap();
        let now = chrono::Utc::now().timestamp_millis();
        let meta = r#"{"temperature":0.7,"tokens":150}"#;

        conn.execute(
            "INSERT INTO chats (id, book_id, title, pinned, metadata, created_at, updated_at)
             VALUES ('c1', 'book1', 'Chat', 0, ?1, ?2, ?2)",
            params![meta, now],
        )
        .unwrap();

        let chat: Chat = conn
            .query_row(
                &format!("SELECT {CHAT_COLUMNS} FROM chats WHERE id = 'c1'"),
                [],
                row_to_chat,
            )
            .unwrap();

        assert_eq!(chat.metadata, Some(meta.to_string()));
    }
    #[test]
    fn replacing_an_answer_emits_a_replace_peers_accept() {
        let (_dir, db) = setup();
        let sync = SyncWriter::new("dev-A".to_string());
        sync.set_should_queue(true);
        let chat_id = Uuid::new_v4().to_string();
        insert_chat(&db, &chat_id, "book1", "Chat");
        // An assistant row that carries context, as an MCP client may save.
        let answer = save_chat_message_inner(
            &chat_id,
            "assistant",
            "First answer",
            Some("passage the answer was about".to_string()),
            None,
            &db,
            &sync,
        )
        .unwrap();
        let queued_replace = |db: &Db| -> Vec<ChatMessagePayload> {
            let conn = db.reader();
            let mut stmt = conn
                .prepare("SELECT body_json FROM _pending_publish ORDER BY ts")
                .unwrap();
            stmt.query_map([], |row| row.get::<_, String>(0))
                .unwrap()
                .map(|json| serde_json::from_str::<EventBody>(&json.unwrap()).unwrap())
                .filter_map(|body| match body {
                    EventBody::ChatMessageReplace(payload) => Some(payload),
                    _ => None,
                })
                .collect()
        };

        replace_chat_message_inner(&answer.id, "Better answer", None, &db, &sync).unwrap();
        let replaces = queued_replace(&db);
        assert_eq!(replaces.len(), 1);
        crate::sync::validation::validate_chat_message_replace_payload(&replaces[0])
            .expect("a peer must accept the replace this device publishes");

        // A blank answer is one a peer would refuse, so it is refused here,
        // before the local row changes or anything is queued.
        let blank = replace_chat_message_inner(&answer.id, "  ", None, &db, &sync);
        assert!(matches!(
            blank,
            Err(crate::error::AppError::Other(code)) if code == "CHAT_MESSAGE_REPLACE_INVALID"
        ));
        assert_eq!(queued_replace(&db).len(), 1);
        let content: String = db
            .reader()
            .query_row(
                "SELECT content FROM chat_messages WHERE id = ?1",
                params![answer.id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(content, "Better answer");
    }
}
