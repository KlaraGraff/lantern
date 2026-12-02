use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock, Weak};

use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use sha2::{Digest, Sha256};

use super::retrieve::{
    lexical_ranks_with_limit, retrieve_ranked, top_k_for_budget, RetrievedChunk, SpoilerCutoff,
};
use crate::ai::router;
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::secrets::Secrets;

pub const DEFAULT_EMBEDDING_MODEL: &str = "text-embedding-3-small";
pub const DEFAULT_EMBEDDING_DIMENSIONS: usize = 1_536;
pub const EMBEDDING_SECRET_REF: &str = "ai_embedding_api_key";
const RRF_K: f64 = 60.0;
const EMBEDDING_BATCH_SIZE: usize = 32;
// Accommodates a full 32-input batch at the supported 65,536 dimensions.
const MAX_EMBEDDING_RESPONSE_BYTES: usize = 64 * 1024 * 1024;

#[derive(Hash, PartialEq, Eq)]
struct EmbeddingJobKey {
    database: usize,
    book: String,
    profile: String,
    endpoint: String,
    model: String,
    dimensions: usize,
}

fn embedding_job(db: &Db, book_id: &str, source: &EmbeddingSource) -> Arc<tokio::sync::Mutex<()>> {
    type Jobs = HashMap<EmbeddingJobKey, Weak<tokio::sync::Mutex<()>>>;
    static JOBS: OnceLock<Mutex<Jobs>> = OnceLock::new();
    let mut jobs = JOBS
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    jobs.retain(|_, job| job.strong_count() > 0);
    let key = EmbeddingJobKey {
        database: Arc::as_ptr(&db.conn) as usize,
        book: book_id.to_string(),
        profile: source.profile_id.clone(),
        endpoint: source.endpoint.clone(),
        model: source.model.clone(),
        dimensions: source.dimensions,
    };
    if let Some(job) = jobs.get(&key).and_then(Weak::upgrade) {
        return job;
    }
    let job = Arc::new(tokio::sync::Mutex::new(()));
    jobs.insert(key, Arc::downgrade(&job));
    job
}

#[derive(Clone)]
pub(crate) struct EmbeddingSource {
    pub(crate) profile_id: String,
    pub(crate) endpoint: String,
    pub(crate) model: String,
    pub(crate) api_key: Option<String>,
    pub(crate) dimensions: usize,
    pub(crate) cloud_concurrency: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VectorAvailability {
    pub available: bool,
    pub reason: Option<String>,
    pub dimensions: Option<usize>,
    pub model: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EmbeddingProbeResult {
    pub ok: bool,
    pub dimensions: usize,
    pub latency_ms: u64,
    pub error: Option<String>,
}

fn configured_dimensions(conn: &Connection) -> usize {
    conn.query_row(
        "SELECT value FROM settings WHERE key = 'ai_embedding_dimensions'",
        [],
        |row| row.get::<_, String>(0),
    )
    .ok()
    .and_then(|value| value.parse::<usize>().ok())
    .filter(|value| (1..=65_536).contains(value))
    .unwrap_or(DEFAULT_EMBEDDING_DIMENSIONS)
}

/// Chunk vectors need no index of their own — `vector_ranks` scans
/// `book_chunk_embeddings` — so the only sqlite-vec table left to keep in step
/// with the configured dimension is the description-alias one.
pub fn ensure_configured_vector_table(conn: &Connection) -> AppResult<()> {
    ensure_alias_vector_table(conn, configured_dimensions(conn))
}

/// The sqlite-vec index behind description-alias matching: DROP-on-dimension-
/// change, repopulated from the durable table that survives it
/// (`book_person_alias_embeddings`).
///
/// Two choices here, both deliberate:
///
/// It declares `distance_metric=cosine`, where chunk search orders by L2
/// (`vector_ranks`). The chunk path never reads `distance` — it only needs an
/// ordering, and for the unit-norm vectors most providers return, L2 and cosine
/// order identically. Description matching reads the number: it accepts a hit
/// only above a fixed cosine threshold (see `aliases::DESCRIPTION_SIMILARITY_FLOOR`),
/// and a threshold is meaningless against a metric whose scale depends on how
/// long the provider's vectors happen to be.
///
/// It is repopulated without filtering on the configured model. A row whose model no longer
/// matches is stale either way and `ensure_alias_embeddings` will recompute it;
/// carrying it into the index in the meantime means a description alias taught
/// before a model switch keeps matching approximately instead of not at all,
/// which for a handful of hand-typed rows is the better failure.
pub fn ensure_alias_vector_table(conn: &Connection, dimensions: usize) -> AppResult<()> {
    if !(1..=65_536).contains(&dimensions) {
        return Err(AppError::Other(
            "AI_EMBEDDING_DIMENSIONS_UNSUPPORTED".to_string(),
        ));
    }
    let existing: Option<String> = conn
        .query_row(
            "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'book_alias_vectors'",
            [],
            |row| row.get(0),
        )
        .optional()?;
    let expected = format!("float[{dimensions}] distance_metric=cosine");
    let stale = existing
        .as_deref()
        .is_some_and(|sql| !sql.contains(&expected));
    let rebuild = existing.is_none() || stale;
    if stale {
        conn.execute_batch("DROP TABLE book_alias_vectors;")?;
    }
    conn.execute_batch(&format!(
        "CREATE VIRTUAL TABLE IF NOT EXISTS book_alias_vectors USING vec0(
            alias_id TEXT PRIMARY KEY,
            book_id TEXT,
            embedding float[{dimensions}] distance_metric=cosine
        );"
    ))?;
    if rebuild {
        let mut statement = conn.prepare(
            "SELECT alias_id, book_id, embedding FROM book_person_alias_embeddings
             WHERE dimensions = ?1",
        )?;
        let rows = statement
            .query_map(params![dimensions as i64], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Vec<u8>>(2)?,
                ))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        drop(statement);
        for (alias_id, book_id, blob) in rows {
            let Some(vector) = decode_embedding(&blob, dimensions) else {
                continue;
            };
            conn.execute(
                "INSERT INTO book_alias_vectors (alias_id, book_id, embedding) VALUES (?1, ?2, ?3)",
                params![alias_id, book_id, embedding_json(&vector)?],
            )?;
        }
    }
    Ok(())
}

/// `None` when the blob isn't `dimensions` little-endian `f32`s. Callers skip
/// the row rather than failing the rebuild: one unreadable cached vector is a
/// row to recompute, not a reason to leave the whole index unbuilt.
fn decode_embedding(blob: &[u8], dimensions: usize) -> Option<Vec<f32>> {
    (blob.len() == dimensions * 4).then(|| {
        blob.as_chunks::<4>()
            .0
            .iter()
            .map(|bytes| f32::from_le_bytes(*bytes))
            .collect()
    })
}

/// Write one alias's vector to both halves of the pair, replacing whatever was
/// there. Called on the teach path (immediately, so the alias works on the very
/// next question) and from the backfill below.
fn write_alias_vector(
    conn: &Connection,
    alias_id: &str,
    book_id: &str,
    vector: &[f32],
    source: &EmbeddingSource,
) -> AppResult<()> {
    validate_embedding(vector, source.dimensions)?;
    ensure_alias_vector_table(conn, source.dimensions)?;
    let encoded = embedding_json(vector)?;
    conn.execute(
        "INSERT INTO book_person_alias_embeddings
         (alias_id, book_id, embedding, dimensions, model, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(alias_id) DO UPDATE SET embedding = excluded.embedding,
             dimensions = excluded.dimensions, model = excluded.model,
             created_at = excluded.created_at",
        params![
            alias_id,
            book_id,
            embedding_blob(vector),
            source.dimensions as i64,
            source.model,
            chrono::Utc::now().timestamp_millis(),
        ],
    )?;
    // DELETE then INSERT, as `ensure_embeddings` does for chunks: vec0 has no
    // upsert, and an UPDATE on a virtual table's primary key is not the same
    // statement in every sqlite-vec build.
    conn.execute(
        "DELETE FROM book_alias_vectors WHERE alias_id = ?1",
        params![alias_id],
    )?;
    conn.execute(
        "INSERT INTO book_alias_vectors (alias_id, book_id, embedding) VALUES (?1, ?2, ?3)",
        params![alias_id, book_id, encoded],
    )?;
    Ok(())
}

/// Embed one description alias and store it, right now.
///
/// This is the whole reason description vectors are not a stage of the indexing
/// pipeline. A reader teaches an alias in the middle of a conversation; if its
/// vector only appeared on the next full reindex, the row they just typed would
/// match nothing until they rebuilt the book — which is the dead-row bug this
/// feature exists to fix, only with a slower fuse. One embedding call for one
/// short phrase is roughly a fifth of a second, so it happens inline and the
/// alias is live on the next question.
pub async fn embed_alias(
    db: &Db,
    source: &EmbeddingSource,
    alias_id: &str,
    book_id: &str,
    text: &str,
) -> AppResult<()> {
    let vector = query_embedding(source, text.to_string()).await?;
    let conn = db
        .conn
        .lock()
        .map_err(|error| AppError::Other(error.to_string()))?;
    write_alias_vector(&conn, alias_id, book_id, &vector, source)
}

/// Recompute every description alias of `book_id` whose stored vector is
/// missing or was written by a different embedding model or dimension.
///
/// The one place the indexing pipeline touches these vectors, and it runs in
/// the existing "generate vectors" step alongside the chapter vectors — see
/// `book_index.rs`. Two situations reach it: the reader changed the embedding
/// model, which invalidates every vector in the database at once; and an alias
/// that was taught while no embedding model was reachable, whose text row was
/// stored anyway (`aliases::add_person_alias` never rejects something the
/// reader typed because a server was down) and has been waiting for a vector
/// since.
///
/// Unlike `ensure_embeddings` this reports no progress: the work is a handful
/// of short phrases per book against a step already showing the chunk count, so
/// a second progress stream would only make the bar jump backwards.
pub async fn ensure_alias_embeddings(
    db: &Db,
    book_id: &str,
    source: &EmbeddingSource,
) -> AppResult<()> {
    let pending: Vec<(String, String)> = {
        let conn = db.reader();
        let mut statement = conn.prepare(
            "SELECT a.id, a.alias FROM book_person_aliases a
             LEFT JOIN book_person_alias_embeddings e ON e.alias_id = a.id
             WHERE a.book_id = ?1 AND a.kind = 'description'
               AND (e.alias_id IS NULL OR e.model != ?2 OR e.dimensions != ?3)
             ORDER BY a.created_at",
        )?;
        let rows = statement
            .query_map(
                params![book_id, source.model, source.dimensions as i64],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
            )?
            .collect::<Result<Vec<_>, _>>()?;
        // Collected into a named binding rather than returned as the block's
        // tail expression: as a tail, `query_map`'s temporary iterator would
        // outlive `statement` and the borrow checker rejects it.
        drop(statement);
        rows
    };
    for batch in pending.chunks(EMBEDDING_BATCH_SIZE) {
        let input = batch.iter().map(|(_, alias)| alias.clone()).collect();
        let vectors = embeddings(source, input, true).await?;
        let mut conn = db
            .conn
            .lock()
            .map_err(|error| AppError::Other(error.to_string()))?;
        let transaction = conn.transaction()?;
        for ((alias_id, _), vector) in batch.iter().zip(vectors.iter()) {
            write_alias_vector(&transaction, alias_id, book_id, vector, source)?;
        }
        transaction.commit()?;
        drop(conn);
    }
    Ok(())
}

/// Drop both halves of the pair for one alias. Called from every path in
/// `aliases` that removes a row, because this database runs with
/// `PRAGMA foreign_keys=OFF` (see `db.rs`) — the `REFERENCES` clause in
/// migration 060 documents the relationship but SQLite will not enforce it, so
/// a vector left behind would keep answering for an alias the reader deleted.
pub fn delete_alias_vectors(conn: &Connection, alias_ids: &[&str]) -> AppResult<()> {
    for alias_id in alias_ids {
        conn.execute(
            "DELETE FROM book_person_alias_embeddings WHERE alias_id = ?1",
            params![alias_id],
        )?;
        conn.execute(
            "DELETE FROM book_alias_vectors WHERE alias_id = ?1",
            params![alias_id],
        )?;
    }
    Ok(())
}

/// The same cleanup for a whole book, for `clear_person_aliases` and for the
/// book-delete path. Written as its own statement pair rather than reading the
/// ids first and calling the function above, because the caller has usually
/// already deleted the `book_person_aliases` rows by the time it gets here —
/// there is nothing left to read the ids *from*, and a vector whose text row is
/// gone is exactly the orphan this is meant to prevent.
pub fn delete_book_alias_vectors(conn: &Connection, book_id: &str) -> AppResult<()> {
    conn.execute(
        "DELETE FROM book_person_alias_embeddings WHERE book_id = ?1",
        params![book_id],
    )?;
    conn.execute(
        "DELETE FROM book_alias_vectors WHERE book_id = ?1",
        params![book_id],
    )?;
    Ok(())
}

/// Hash a chunk's identity sentence so the embedding-invalidation check below
/// can see when it changes, without storing the sentence a second time in
/// `book_chunk_embeddings`. A chunk with no identity sentence hashes to the
/// empty string — matching the `DEFAULT ''` the migration gives every
/// embedding row that predates this feature, so an old row and a freshly
/// computed one with no context line agree instead of looking stale to each
/// other (see docs/impls/contextual-retrieval.md's invalidation matrix).
fn context_sha256_hex(context_line: &str) -> String {
    if context_line.is_empty() {
        String::new()
    } else {
        format!("{:x}", Sha256::digest(context_line.as_bytes()))
    }
}

/// What actually gets embedded: the identity sentence in front of the raw
/// chunk, when there is one. `book_chunks.text` itself is never touched —
/// this is only ever the embedding *input*, never what a citation shows the
/// reader.
fn embedding_input(context_line: &str, text: &str) -> String {
    if context_line.is_empty() {
        text.to_string()
    } else {
        format!("{context_line} —— {text}")
    }
}

/// Visible to the rest of `grounding` so `aliases::description_candidates` can
/// hand the same JSON encoding to its own vec0 `MATCH`, rather than growing a
/// second, subtly different one next to it.
pub(super) fn embedding_json(embedding: &[f32]) -> AppResult<String> {
    serde_json::to_string(embedding).map_err(|error| AppError::Other(error.to_string()))
}

fn embedding_blob(embedding: &[f32]) -> Vec<u8> {
    embedding
        .iter()
        .flat_map(|value| value.to_le_bytes())
        .collect()
}

fn validate_embedding(embedding: &[f32], dimensions: usize) -> AppResult<()> {
    if embedding.len() != dimensions || embedding.iter().any(|value| !value.is_finite()) {
        return Err(AppError::Other(
            "AI_EMBEDDING_DIMENSIONS_UNSUPPORTED".to_string(),
        ));
    }
    Ok(())
}

async fn embeddings(
    source: &EmbeddingSource,
    input: Vec<String>,
    index: bool,
) -> AppResult<Vec<Vec<f32>>> {
    embeddings_internal(source, input, true, index).await
}

async fn embeddings_internal(
    source: &EmbeddingSource,
    input: Vec<String>,
    enforce_dimensions: bool,
    index: bool,
) -> AppResult<Vec<Vec<f32>>> {
    embeddings_with_timeout(
        source,
        input,
        enforce_dimensions,
        index,
        crate::ai::TOTAL_REQUEST_TIMEOUT,
    )
    .await
}

async fn embeddings_with_timeout(
    source: &EmbeddingSource,
    input: Vec<String>,
    enforce_dimensions: bool,
    index: bool,
    total_timeout: std::time::Duration,
) -> AppResult<Vec<Vec<f32>>> {
    let _cloud_slot =
        router::acquire_embedding_slot(&source.endpoint, source.cloud_concurrency, index).await?;
    let mut request = crate::ai::http_client()
        .post(&source.endpoint)
        .json(&serde_json::json!({ "model": source.model, "input": input }));
    if let Some(key) = source
        .api_key
        .as_deref()
        .filter(|key| !key.trim().is_empty())
    {
        request = request.bearer_auth(key);
    }
    #[derive(serde::Deserialize)]
    struct EmbeddingItem {
        index: usize,
        embedding: Vec<f32>,
    }
    #[derive(serde::Deserialize)]
    struct EmbeddingResponse {
        data: Vec<EmbeddingItem>,
    }
    let mut data = tokio::time::timeout(total_timeout, async {
        let mut response = tokio::time::timeout(crate::ai::FIRST_BYTE_TIMEOUT, request.send())
            .await
            .map_err(|_| AppError::Ai("AI_EMBEDDING_FIRST_BYTE_TIMEOUT".to_string()))?
            .map_err(|error| AppError::Ai(error.to_string()))?;
        if !response.status().is_success() {
            return Err(crate::ai::http_status_error("Embedding", response).await);
        }
        let invalid = || AppError::Ai("AI_EMBEDDING_RESPONSE_INVALID".to_string());
        if response
            .content_length()
            .is_some_and(|size| size > MAX_EMBEDDING_RESPONSE_BYTES as u64)
        {
            return Err(invalid());
        }
        let mut body = Vec::new();
        while let Some(chunk) =
            tokio::time::timeout(crate::ai::STREAM_IDLE_TIMEOUT, response.chunk())
                .await
                .map_err(|_| AppError::Ai("AI_STREAM_IDLE_TIMEOUT".to_string()))?
                .map_err(|_| invalid())?
        {
            if chunk.len() > MAX_EMBEDDING_RESPONSE_BYTES - body.len() {
                return Err(invalid());
            }
            body.extend_from_slice(&chunk);
        }
        serde_json::from_slice::<EmbeddingResponse>(&body)
            .map(|response| response.data)
            .map_err(|_| invalid())
    })
    .await
    .map_err(|_| AppError::Ai("AI_TOTAL_TIMEOUT".to_string()))??;
    data.sort_by_key(|item| item.index);
    if data.len() != input.len()
        || data
            .iter()
            .enumerate()
            .any(|(index, item)| item.index != index)
    {
        return Err(AppError::Ai("AI_EMBEDDING_RESPONSE_INVALID".to_string()));
    }
    let embeddings = data
        .into_iter()
        .map(|item| item.embedding)
        .collect::<Vec<_>>();
    if enforce_dimensions {
        for embedding in &embeddings {
            validate_embedding(embedding, source.dimensions)?;
        }
    }
    Ok(embeddings)
}

fn record_capability(db: &Db, source: &EmbeddingSource, available: bool, reason: Option<&str>) {
    let Ok(conn) = db.conn.lock() else {
        return;
    };
    let _ = conn.execute(
        "INSERT INTO ai_embedding_capabilities (profile_id, endpoint, model, available, reason, checked_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(profile_id) DO UPDATE SET endpoint = excluded.endpoint, model = excluded.model,
             available = excluded.available, reason = excluded.reason, checked_at = excluded.checked_at",
        params![
            source.profile_id,
            source.endpoint,
            source.model,
            available as i64,
            reason,
            chrono::Utc::now().timestamp_millis(),
        ],
    );
}

pub fn availability(db: &Db, secrets: &Secrets) -> AppResult<VectorAvailability> {
    let Some(source) = router::embedding_source(db, secrets)? else {
        return Ok(VectorAvailability {
            available: false,
            reason: Some("requires_compatible_provider".to_string()),
            dimensions: None,
            model: None,
        });
    };
    let cached = {
        let conn = db.reader();
        conn.query_row(
            "SELECT available, reason FROM ai_embedding_capabilities
             WHERE profile_id = ?1 AND endpoint = ?2 AND model = ?3",
            params![source.profile_id, source.endpoint, source.model],
            |row| Ok((row.get::<_, i64>(0)?, row.get::<_, Option<String>>(1)?)),
        )
        .optional()?
    };
    if let Some((_available, reason)) = cached.filter(|(available, _)| *available == 0) {
        return Ok(VectorAvailability {
            available: false,
            reason: reason.or_else(|| Some("embedding_endpoint_unavailable".to_string())),
            dimensions: Some(source.dimensions),
            model: Some(source.model),
        });
    }
    Ok(VectorAvailability {
        available: true,
        reason: None,
        dimensions: Some(source.dimensions),
        model: Some(source.model),
    })
}

pub async fn enable(db: &Db, secrets: &Secrets) -> AppResult<()> {
    let source = router::embedding_source(db, secrets)?
        .ok_or_else(|| AppError::Other("AI_EMBEDDING_SOURCE_UNAVAILABLE".to_string()))?;
    let probe = embeddings(
        &source,
        vec!["Lantern embedding capability probe".to_string()],
        false,
    )
    .await;
    match probe {
        Ok(_) => {
            record_capability(db, &source, true, None);
            let conn = db
                .conn
                .lock()
                .map_err(|error| AppError::Other(error.to_string()))?;
            conn.execute(
                "INSERT INTO settings (key, value) VALUES ('ai_vector_retrieval', 'true')
                 ON CONFLICT(key) DO UPDATE SET value = 'true'",
                [],
            )?;
            Ok(())
        }
        Err(error) => {
            record_capability(db, &source, false, Some("embedding_endpoint_unavailable"));
            Err(error)
        }
    }
}

pub fn source(db: &Db, secrets: &Secrets) -> AppResult<Option<EmbeddingSource>> {
    router::embedding_source(db, secrets)
}

pub fn has_complete_embeddings(
    db: &Db,
    book_id: &str,
    source: &EmbeddingSource,
) -> AppResult<bool> {
    let conn = db.reader();
    // `context_sha256` has to match each chunk's *own* identity sentence, so
    // it can't sit in the JOIN as a single bound parameter the way
    // model/dimensions can — SQLite has no built-in SHA-256 to recompute it
    // per row. Fetch what's needed and compare in Rust instead; this stays a
    // single query, just with the per-row check moved out of SQL.
    let mut statement = conn.prepare(
        "SELECT COALESCE(c.context_line, ''), e.model, e.dimensions, e.context_sha256
         FROM book_chunks c
         LEFT JOIN book_chunk_embeddings e ON e.chunk_id = c.id
         WHERE c.book_id = ?1",
    )?;
    let rows = statement
        .query_map(params![book_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, Option<i64>>(2)?,
                row.get::<_, Option<String>>(3)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    if rows.is_empty() {
        return Ok(false);
    }
    Ok(rows
        .iter()
        .all(|(context_line, model, dimensions, context_sha256)| {
            model.as_deref() == Some(source.model.as_str())
                && *dimensions == Some(source.dimensions as i64)
                && context_sha256.as_deref() == Some(context_sha256_hex(context_line).as_str())
        }))
}

/// Embed every chunk of `book_id` whose stored vector is missing or stale.
///
/// `progress` is called once per written batch with `(done, total)` counted in
/// *pending* chunks, not in the book's chunks: a book that only needs thirty
/// of its six hundred chunks re-embedded should report 30 as the work to do,
/// because that is the work the reader is waiting on. It is called once with
/// `(0, total)` before the first request so a caller can show the size of the
/// job before the first batch comes back, and never at all when there is
/// nothing pending.
pub async fn ensure_embeddings(
    db: &Db,
    book_id: &str,
    source: &EmbeddingSource,
    progress: Option<super::ProgressFn<'_>>,
) -> AppResult<()> {
    let job = embedding_job(db, book_id, source);
    let _run = job.lock().await;
    let (source_sha256, chunks) = {
        let conn = db.reader();
        let source_sha256: String = conn.query_row(
            "SELECT source_sha256 FROM book_index_state WHERE book_id = ?1 AND status = 'ready'",
            params![book_id],
            |row| row.get(0),
        )?;
        // Same reasoning as `has_complete_embeddings`: `context_sha256` needs
        // a per-row comparison, so the existing rows are loaded once and the
        // pending set is decided in Rust rather than as a single JOIN keyed
        // on one bound parameter.
        let mut existing_statement = conn.prepare(
            "SELECT chunk_id, model, source_sha256, dimensions, context_sha256
             FROM book_chunk_embeddings WHERE book_id = ?1",
        )?;
        let existing: HashMap<String, (String, String, i64, String)> = existing_statement
            .query_map(params![book_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    (
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, i64>(3)?,
                        row.get::<_, String>(4)?,
                    ),
                ))
            })?
            .collect::<Result<_, _>>()?;
        let mut statement = conn.prepare(
            "SELECT c.id, c.text, COALESCE(c.context_line, '')
             FROM book_chunks c WHERE c.book_id = ?1 ORDER BY c.chunk_index",
        )?;
        let chunks = statement
            .query_map(params![book_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                ))
            })?
            .collect::<Result<Vec<(String, String, String)>, _>>()?
            .into_iter()
            .filter_map(|(chunk_id, text, context_line)| {
                let context_sha256 = context_sha256_hex(&context_line);
                let current = existing.get(&chunk_id).is_some_and(
                    |(model, existing_source, dimensions, existing_context)| {
                        *model == source.model
                            && *existing_source == source_sha256
                            && *dimensions == source.dimensions as i64
                            && *existing_context == context_sha256
                    },
                );
                if current {
                    return None;
                }
                let input = embedding_input(&context_line, &text);
                Some((chunk_id, input, context_sha256))
            })
            .collect::<Vec<(String, String, String)>>();
        (source_sha256, chunks)
    };
    if let Some(progress) = progress.filter(|_| !chunks.is_empty()) {
        progress(0, chunks.len());
    }
    let claimed = claim_parked_vectors(db, book_id, source, &source_sha256, &chunks)?;
    let mut done = claimed.len();
    if let Some(progress) = progress.filter(|_| done > 0) {
        progress(done, chunks.len());
    }
    let pending = chunks
        .iter()
        .filter(|(chunk_id, _, _)| !claimed.contains(chunk_id))
        .collect::<Vec<_>>();
    for batch in pending.chunks(EMBEDDING_BATCH_SIZE) {
        let input = batch.iter().map(|(_, text, _)| text.clone()).collect();
        let vectors = embeddings(source, input, true).await?;
        let mut conn = db
            .conn
            .lock()
            .map_err(|error| AppError::Other(error.to_string()))?;
        let transaction = conn.transaction()?;
        for ((chunk_id, _, context_sha256), vector) in batch.iter().zip(vectors.iter()) {
            write_chunk_vector(
                &transaction,
                book_id,
                chunk_id,
                &embedding_blob(vector),
                source,
                &source_sha256,
                context_sha256,
            )?;
        }
        transaction.commit()?;
        // Before the callback, never during it. The callback is the caller's
        // code — here, one that emits to the webview — and nothing it does
        // should have to be audited for whether it might want this lock.
        drop(conn);
        // Counted after the commit, not after the request: a run that dies
        // between the two picks these chunks up again next time, so reporting
        // them earlier would claim progress the next run has to redo.
        done += batch.len();
        if let Some(progress) = progress {
            progress(done, chunks.len());
        }
    }
    // Every chunk has its vector now, so whatever is still parked belongs to
    // text this book no longer has.
    db.conn
        .lock()
        .map_err(|error| AppError::Other(error.to_string()))?
        .execute(
            "DELETE FROM book_chunk_vector_pool WHERE book_id = ?1",
            params![book_id],
        )?;
    Ok(())
}

/// One chunk's vector, in the one place it is stored.
fn write_chunk_vector(
    conn: &Connection,
    book_id: &str,
    chunk_id: &str,
    blob: &[u8],
    source: &EmbeddingSource,
    source_sha256: &str,
    context_sha256: &str,
) -> AppResult<()> {
    conn.execute(
        "INSERT INTO book_chunk_embeddings
         (chunk_id, book_id, embedding, dimensions, model, source_sha256, context_sha256, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
         ON CONFLICT(chunk_id) DO UPDATE SET embedding = excluded.embedding,
             dimensions = excluded.dimensions, model = excluded.model,
             source_sha256 = excluded.source_sha256, context_sha256 = excluded.context_sha256,
             created_at = excluded.created_at",
        params![
            chunk_id,
            book_id,
            blob,
            source.dimensions as i64,
            source.model,
            source_sha256,
            context_sha256,
            chrono::Utc::now().timestamp_millis(),
        ],
    )?;
    Ok(())
}

/// What a vector is parked under: the exact text that was embedded.
fn input_sha256_hex(input: &str) -> String {
    format!("{:x}", Sha256::digest(input.as_bytes()))
}

/// How many parked vectors move back per write transaction — the same batch
/// size the index rebuild commits in, for the same reason: the write lock is
/// shared with everything the reader is doing.
const CLAIM_BATCH: usize = 200;

/// Hand pending chunks the vectors parked for their exact embedding input
/// (see [`park_vectors`]), before a single one is bought. Returns the chunks
/// that got one.
fn claim_parked_vectors(
    db: &Db,
    book_id: &str,
    source: &EmbeddingSource,
    source_sha256: &str,
    chunks: &[(String, String, String)],
) -> AppResult<std::collections::HashSet<String>> {
    let parked: HashMap<String, Vec<u8>> = {
        let conn = db.reader();
        if chunks.is_empty() || !super::paid::enabled(&conn) {
            return Ok(Default::default());
        }
        let mut statement = conn.prepare(
            "SELECT input_sha256, embedding FROM book_chunk_vector_pool
             WHERE book_id = ?1 AND model = ?2 AND dimensions = ?3",
        )?;
        let rows = statement
            .query_map(
                params![book_id, source.model, source.dimensions as i64],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?
            .collect::<Result<_, _>>()?;
        rows
    };
    if parked.is_empty() {
        return Ok(Default::default());
    }
    let hits = chunks
        .iter()
        .filter_map(|(chunk_id, input, context_sha256)| {
            let input_sha256 = input_sha256_hex(input);
            let blob = parked.get(&input_sha256)?;
            Some((chunk_id, context_sha256, input_sha256, blob))
        })
        .collect::<Vec<_>>();
    for batch in hits.chunks(CLAIM_BATCH) {
        let mut conn = db
            .conn
            .lock()
            .map_err(|error| AppError::Other(error.to_string()))?;
        let transaction = conn.transaction()?;
        for (chunk_id, context_sha256, input_sha256, blob) in batch {
            write_chunk_vector(
                &transaction,
                book_id,
                chunk_id,
                blob,
                source,
                source_sha256,
                context_sha256,
            )?;
            transaction.execute(
                "DELETE FROM book_chunk_vector_pool
                 WHERE book_id = ?1 AND input_sha256 = ?2 AND model = ?3 AND dimensions = ?4",
                params![
                    book_id,
                    input_sha256,
                    source.model,
                    source.dimensions as i64
                ],
            )?;
        }
        transaction.commit()?;
    }
    Ok(hits
        .into_iter()
        .map(|(chunk_id, ..)| chunk_id.clone())
        .collect())
}

/// Take the vectors off chunks that are about to be deleted, and park the
/// ones still current under the text they were computed from, for
/// [`claim_parked_vectors`] to hand to whichever new chunk has the same text.
///
/// Moved, not copied: the vector leaves `book_chunk_embeddings` in the same
/// statement pair that puts it in the pool. A vector computed before its
/// chunk's context line changed no longer matches what that chunk would send,
/// so it is dropped rather than parked under an input it was never built from.
/// With reuse switched off this is the plain delete it always was.
pub(crate) fn park_vectors(
    conn: &Connection,
    book_id: &str,
    chunk_ids: &[String],
) -> AppResult<()> {
    let ids =
        serde_json::to_string(chunk_ids).map_err(|error| AppError::Other(error.to_string()))?;
    if super::paid::enabled(conn) {
        let mut statement = conn.prepare(
            "SELECT c.text, COALESCE(c.context_line, ''), e.context_sha256, e.model, e.dimensions, e.embedding
             FROM book_chunk_embeddings e JOIN book_chunks c ON c.id = e.chunk_id
             WHERE e.chunk_id IN (SELECT value FROM json_each(?1))",
        )?;
        let rows = statement
            .query_map(params![ids], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, i64>(4)?,
                    row.get::<_, Vec<u8>>(5)?,
                ))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        drop(statement);
        let now = chrono::Utc::now().timestamp_millis();
        for (text, context_line, stored_context, model, dimensions, blob) in rows {
            if stored_context != context_sha256_hex(&context_line) {
                continue;
            }
            conn.execute(
                "INSERT INTO book_chunk_vector_pool
                 (book_id, input_sha256, model, dimensions, embedding, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                 ON CONFLICT(book_id, input_sha256, model, dimensions) DO NOTHING",
                params![
                    book_id,
                    input_sha256_hex(&embedding_input(&context_line, &text)),
                    model,
                    dimensions,
                    blob,
                    now
                ],
            )?;
        }
    }
    conn.execute(
        "DELETE FROM book_chunk_embeddings WHERE chunk_id IN (SELECT value FROM json_each(?1))",
        params![ids],
    )?;
    Ok(())
}

pub async fn query_embedding(source: &EmbeddingSource, query: String) -> AppResult<Vec<f32>> {
    embeddings(source, vec![query], false)
        .await?
        .into_iter()
        .next()
        .ok_or_else(|| AppError::Ai("AI_EMBEDDING_RESPONSE_INVALID".to_string()))
}

/// Fills in the path when the reader pasted a server address instead of an
/// endpoint.
///
/// LM Studio and Ollama both advertise a bare `http://host:port`, and that is
/// what lands in this box. But unlike the chat model — which takes a base URL
/// and builds the path itself through `compat_endpoint` — this endpoint is
/// POSTed verbatim, so a bare address hits `/`. LM Studio answers that with a
/// 200 carrying no vectors, which reads to the reader as "cannot connect" when
/// the connection was in fact fine. Bringing the two fields into line removes
/// the trap.
///
/// Only a URL with nothing to say about its path is touched. Anything longer
/// was typed deliberately — a gateway route, an Azure deployment — and guessing
/// at it would break setups that work today.
fn normalize_embedding_endpoint(endpoint: &str) -> String {
    let trimmed = endpoint.trim();
    let Ok(url) = reqwest::Url::parse(trimmed) else {
        return trimmed.to_string();
    };
    if url.query().is_some() || url.fragment().is_some() {
        return trimmed.to_string();
    }
    match url.path().trim_end_matches('/') {
        "" | "/v1" => crate::ai::compat_endpoint(trimmed, "embeddings"),
        _ => trimmed.to_string(),
    }
}

pub async fn probe_and_save(
    db: &Db,
    secrets: &Secrets,
    endpoint: String,
    model: String,
    api_key: Option<String>,
) -> AppResult<EmbeddingProbeResult> {
    let endpoint = normalize_embedding_endpoint(&endpoint);
    let model = model.trim().to_string();
    let parsed = reqwest::Url::parse(&endpoint)
        .map_err(|_| AppError::Other("AI_EMBEDDING_CONFIG_INVALID".to_string()))?;
    if model.is_empty() || !matches!(parsed.scheme(), "http" | "https") {
        return Err(AppError::Other("AI_EMBEDDING_CONFIG_INVALID".to_string()));
    }
    let started = std::time::Instant::now();
    let effective_key = match api_key.as_ref() {
        Some(value) => (!value.trim().is_empty()).then(|| value.clone()),
        None => secrets.get(EMBEDDING_SECRET_REF)?,
    };
    let source = EmbeddingSource {
        profile_id: "explicit".to_string(),
        endpoint: endpoint.clone(),
        model: model.clone(),
        api_key: effective_key,
        dimensions: DEFAULT_EMBEDDING_DIMENSIONS,
        cloud_concurrency: router::cloud_concurrency_limit(db),
    };
    let response = embeddings_internal(
        &source,
        vec!["Lantern embedding probe".to_string()],
        false,
        false,
    )
    .await;
    let latency_ms = started.elapsed().as_millis() as u64;
    let vector = match response {
        Ok(mut values) => values.pop().unwrap_or_default(),
        Err(error) => {
            return Ok(EmbeddingProbeResult {
                ok: false,
                dimensions: 0,
                latency_ms,
                error: Some(error.to_string()),
            });
        }
    };
    let dimensions = vector.len();
    if dimensions == 0 || dimensions > 65_536 || vector.iter().any(|value| !value.is_finite()) {
        return Ok(EmbeddingProbeResult {
            ok: false,
            dimensions: 0,
            latency_ms,
            error: Some("AI_EMBEDDING_RESPONSE_INVALID".to_string()),
        });
    }
    if let Some(value) = api_key.as_deref() {
        secrets.set_many(&[(
            EMBEDDING_SECRET_REF,
            (!value.trim().is_empty()).then_some(value),
        )])?;
    }
    let dimensions_text = dimensions.to_string();
    let conn = db
        .conn
        .lock()
        .map_err(|error| AppError::Other(error.to_string()))?;
    let tx = conn.unchecked_transaction()?;
    for (key, value) in [
        ("ai_embedding_endpoint", endpoint.as_str()),
        ("ai_embedding_model", model.as_str()),
        ("ai_embedding_dimensions", dimensions_text.as_str()),
        ("ai_embedding_configured", "true"),
    ] {
        tx.execute(
            "INSERT INTO settings (key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![key, value],
        )?;
    }
    ensure_alias_vector_table(&tx, dimensions)?;
    tx.execute(
        "INSERT INTO ai_embedding_capabilities (profile_id, endpoint, model, available, reason, checked_at)
         VALUES ('explicit', ?1, ?2, 1, NULL, ?3)
         ON CONFLICT(profile_id) DO UPDATE SET endpoint=excluded.endpoint, model=excluded.model,
           available=1, reason=NULL, checked_at=excluded.checked_at",
        params![endpoint, model, chrono::Utc::now().timestamp_millis()],
    )?;
    tx.commit()?;
    Ok(EmbeddingProbeResult {
        ok: true,
        dimensions,
        latency_ms,
        error: None,
    })
}

pub fn rrf_merge(lexical: &[String], semantic: &[String]) -> Vec<(String, f64)> {
    let mut scores = HashMap::<String, f64>::new();
    for (index, chunk_id) in lexical.iter().enumerate() {
        *scores.entry(chunk_id.clone()).or_default() += 1.0 / (RRF_K + index as f64 + 1.0);
    }
    for (index, chunk_id) in semantic.iter().enumerate() {
        *scores.entry(chunk_id.clone()).or_default() += 1.0 / (RRF_K + index as f64 + 1.0);
    }
    let mut merged = scores.into_iter().collect::<Vec<_>>();
    merged.sort_by(|(left_id, left_score), (right_id, right_score)| {
        right_score
            .total_cmp(left_score)
            .then_with(|| left_id.cmp(right_id))
    });
    // The downstream retrieval pipeline expects lower scores to rank first.
    merged
        .into_iter()
        .map(|(chunk_id, score)| (chunk_id, -score))
        .collect()
}

fn vector_ranks(
    conn: &Connection,
    book_id: &str,
    embedding: &[f32],
    top_k: usize,
    cutoff: Option<SpoilerCutoff>,
) -> AppResult<Vec<String>> {
    // An exhaustive scan over this one book's vectors — the same scan vec0
    // ran, but vec0 filtered `book_id` only after reading every book's rows,
    // and it kept a second copy of every vector to do it. L2, as vec0's
    // default was; rows of another dimension cannot be compared at all.
    let rows = conn
        .prepare(
            "SELECT chunk_id FROM book_chunk_embeddings
             WHERE book_id = ?1 AND dimensions = ?2
             ORDER BY vec_distance_l2(embedding, ?3), chunk_id
             LIMIT ?4",
        )?
        .query_map(
            params![
                book_id,
                embedding.len() as i64,
                embedding_blob(embedding),
                (top_k * 4) as i64
            ],
            |row| row.get(0),
        )?
        .collect::<Result<Vec<String>, _>>()?;
    if cutoff.is_none() {
        return Ok(rows.into_iter().take(top_k).collect());
    }
    let cutoff = cutoff.expect("cutoff checked");
    let mut allowed = Vec::with_capacity(top_k);
    // Selects `chunk_index` alongside `section_index`/`char_end` (unlike a
    // bare section-level check) so `allows_complete_chunk_at` can resolve a
    // `SectionPrefix` cutoff precisely instead of excluding the whole
    // boundary section — the same read-so-far prefix `retrieve_ranked`
    // already admits for its own candidates, now consistent between the
    // lexical and semantic halves of hybrid retrieval.
    let mut statement = conn.prepare(
        "SELECT section_index, chunk_index, char_end FROM book_chunks WHERE id = ?1 AND book_id = ?2",
    )?;
    for chunk_id in rows {
        let position = statement
            .query_row(params![chunk_id, book_id], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, Option<i64>>(2)?,
                ))
            })
            .optional()?;
        if position.is_some_and(|(section, chunk_index, end)| {
            cutoff.allows_complete_chunk_at(section, chunk_index, end)
        }) {
            allowed.push(chunk_id);
            if allowed.len() == top_k {
                break;
            }
        }
    }
    Ok(allowed)
}

pub fn hybrid_retrieve(
    conn: &Connection,
    book_id: &str,
    query_text: &str,
    query_vector: &[f32],
    budget_tokens: usize,
    cutoff: Option<SpoilerCutoff>,
) -> AppResult<Vec<RetrievedChunk>> {
    // Candidate counts scale with the caller's token budget, mirroring the
    // lexical-only path — a fixed top-k here would silently cap what a raised
    // budget can actually pull in.
    let top_k = top_k_for_budget(budget_tokens);
    let lexical = lexical_ranks_with_limit(conn, book_id, query_text, top_k, cutoff)?;
    let semantic = vector_ranks(conn, book_id, query_vector, top_k, cutoff)?;
    if semantic.is_empty() {
        return retrieve_ranked(conn, book_id, &lexical, budget_tokens, cutoff);
    }
    let lexical_ids = lexical
        .iter()
        .map(|(chunk_id, _)| chunk_id.clone())
        .collect::<Vec<_>>();
    let ranked = rrf_merge(&lexical_ids, &semantic);
    retrieve_ranked(conn, book_id, &ranked, budget_tokens, cutoff)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_pasted_server_address_grows_the_embeddings_path() {
        // What LM Studio puts on screen as "Reachable at", and what Ollama's
        // own docs lead with.
        assert_eq!(
            normalize_embedding_endpoint("http://127.0.0.1:1234"),
            "http://127.0.0.1:1234/v1/embeddings"
        );
        assert_eq!(
            normalize_embedding_endpoint("  http://127.0.0.1:1234/  "),
            "http://127.0.0.1:1234/v1/embeddings"
        );
        assert_eq!(
            normalize_embedding_endpoint("http://localhost:11434/v1"),
            "http://localhost:11434/v1/embeddings"
        );
    }

    #[test]
    fn an_endpoint_that_already_names_a_path_is_left_alone() {
        for endpoint in [
            "http://127.0.0.1:1234/v1/embeddings",
            "https://api.openai.com/v1/embeddings",
            // A gateway route we would only ever guess wrong at.
            "https://gateway.example.com/proxy/openai/v1/embeddings",
            "https://x.openai.azure.com/openai/deployments/y/embeddings?api-version=2023-05-15",
        ] {
            assert_eq!(normalize_embedding_endpoint(endpoint), endpoint);
        }
    }

    #[test]
    fn an_unparseable_endpoint_survives_to_be_rejected_downstream() {
        // `probe_and_save` reports AI_EMBEDDING_CONFIG_INVALID for these; the
        // normalizer must not swallow them or paper over them with a path.
        assert_eq!(normalize_embedding_endpoint(" not a url "), "not a url");
        assert_eq!(normalize_embedding_endpoint(""), "");
    }

    #[test]
    fn rrf_promotes_a_chunk_returned_by_both_retrievers() {
        let ranked = rrf_merge(
            &["lexical".to_string(), "both".to_string()],
            &["semantic".to_string(), "both".to_string()],
        );
        assert_eq!(ranked[0].0, "both");
        assert_eq!(ranked[1].0, "lexical");
        assert_eq!(ranked[2].0, "semantic");
    }

    #[test]
    fn missing_semantic_results_keep_lexical_rank_order() {
        let ranked = rrf_merge(&["first".to_string(), "second".to_string()], &[]);
        assert_eq!(
            ranked
                .into_iter()
                .map(|(chunk_id, _)| chunk_id)
                .collect::<Vec<_>>(),
            vec!["first", "second"]
        );
    }

    fn insert_vector(conn: &Connection, chunk_id: &str, vector: &[f32]) {
        conn.execute(
            "INSERT INTO book_chunk_embeddings
             (chunk_id, book_id, embedding, dimensions, model, source_sha256, created_at)
             VALUES (?1, 'book', ?2, ?3, 'model', 'hash', 1)",
            params![chunk_id, embedding_blob(vector), vector.len() as i64],
        )
        .unwrap();
    }

    #[test]
    fn sqlite_vec_returns_nearest_chunks_for_a_book() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let conn = db.conn.lock().unwrap();
        let mut near = vec![0.0; DEFAULT_EMBEDDING_DIMENSIONS];
        near[0] = 1.0;
        let mut far = vec![0.0; DEFAULT_EMBEDDING_DIMENSIONS];
        far[1] = 1.0;
        insert_vector(&conn, "far", &far);
        insert_vector(&conn, "near", &near);

        assert_eq!(
            vector_ranks(&conn, "book", &near, 12, None).unwrap(),
            vec!["near", "far"]
        );
    }

    #[test]
    fn vector_ranks_filter_chunks_after_the_spoiler_cutoff() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let conn = db.conn.lock().unwrap();
        let query = vec![1.0; DEFAULT_EMBEDDING_DIMENSIONS];
        for (id, section) in [("allowed", 0_i64), ("blocked", 2_i64)] {
            conn.execute(
                "INSERT INTO book_chunks
                 (id, book_id, chunk_index, section_index, text, snippet, token_estimate, created_at)
                 VALUES (?1, 'book', ?2, ?2, ?1, ?1, 1, 1)",
                params![id, section],
            )
            .unwrap();
            insert_vector(&conn, id, &query);
        }
        assert_eq!(
            vector_ranks(&conn, "book", &query, 12, Some(SpoilerCutoff::Section(0))).unwrap(),
            vec!["allowed"]
        );
    }

    /// Vectors left from an earlier dimension setting sit beside the current
    /// ones until they are recomputed, and must be skipped rather than fail
    /// the whole search on a length mismatch.
    #[test]
    fn vector_ranks_skip_vectors_of_another_dimension() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let conn = db.conn.lock().unwrap();
        insert_vector(&conn, "old", &[0.25, 0.5]);
        insert_vector(&conn, "current", &[0.25, 0.5, 0.75]);
        assert_eq!(
            vector_ranks(&conn, "book", &[0.25, 0.5, 0.75], 12, None).unwrap(),
            vec!["current"]
        );
    }

    #[test]
    fn the_migration_leaves_one_copy_of_each_chunk_vector() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let conn = db.conn.lock().unwrap();
        let tables: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE name = 'book_chunk_vectors'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(tables, 0);
    }

    fn test_source(model: &str) -> EmbeddingSource {
        EmbeddingSource {
            profile_id: "test".to_string(),
            endpoint: "https://example.invalid".to_string(),
            model: model.to_string(),
            api_key: None,
            dimensions: 3,
            cloud_concurrency: 8,
        }
    }

    fn insert_chunk(conn: &Connection, id: &str, context_line: Option<&str>) {
        conn.execute(
            "INSERT INTO book_chunks
             (id, book_id, chunk_index, section_index, text, snippet, token_estimate, context_line, created_at)
             VALUES (?1, 'book', 0, 0, ?1, ?1, 1, ?2, 1)",
            params![id, context_line],
        )
        .unwrap();
    }

    fn insert_embedding(conn: &Connection, chunk_id: &str, model: &str, context_sha256: &str) {
        conn.execute(
            "INSERT INTO book_chunk_embeddings
             (chunk_id, book_id, embedding, dimensions, model, source_sha256, context_sha256, created_at)
             VALUES (?1, 'book', ?2, 3, ?3, 'hash', ?4, 1)",
            params![
                chunk_id,
                embedding_blob(&[0.0_f32, 0.0, 0.0]),
                model,
                context_sha256
            ],
        )
        .unwrap();
    }

    #[test]
    fn embedding_input_is_byte_identical_to_bare_text_when_there_is_no_context_line() {
        // The most important regression: a book with no identity sentences
        // must embed exactly as it does today.
        assert_eq!(
            embedding_input("", "the raw chunk text"),
            "the raw chunk text"
        );
    }

    #[test]
    fn embedding_input_prefixes_the_context_line_when_present() {
        assert_eq!(
            embedding_input(
                "Darcy proposes to Elizabeth.",
                "She stared, coloured, doubted."
            ),
            "Darcy proposes to Elizabeth. —— She stared, coloured, doubted."
        );
    }

    #[test]
    fn context_sha256_hex_is_empty_for_no_context_line_and_stable_for_a_real_one() {
        assert_eq!(context_sha256_hex(""), "");
        let first = context_sha256_hex("a line");
        let second = context_sha256_hex("a line");
        assert!(!first.is_empty());
        assert_eq!(first, second);
        assert_ne!(first, context_sha256_hex("a different line"));
    }

    #[test]
    fn has_complete_embeddings_is_false_when_context_sha256_is_stale() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        {
            let conn = db.conn.lock().unwrap();
            insert_chunk(&conn, "chunk", Some("an identity sentence"));
            // Embedded back when this chunk had no identity sentence yet.
            insert_embedding(&conn, "chunk", "model", "");
        }
        // The chunk now has a context line the stored embedding never saw —
        // this is the invalidation matrix's "重新生成身份句" row, and it must
        // register as incomplete so `ensure_embeddings` picks the chunk back
        // up.
        assert!(!has_complete_embeddings(&db, "book", &test_source("model")).unwrap());
    }

    #[test]
    fn has_complete_embeddings_is_true_when_context_sha256_matches() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        {
            let conn = db.conn.lock().unwrap();
            insert_chunk(&conn, "chunk", Some("an identity sentence"));
            insert_embedding(
                &conn,
                "chunk",
                "model",
                &context_sha256_hex("an identity sentence"),
            );
        }
        assert!(has_complete_embeddings(&db, "book", &test_source("model")).unwrap());
    }

    #[test]
    fn switching_embedding_model_does_not_clear_the_context_line() {
        // Invalidation matrix row 1: changing the embedding model must force
        // a recompute of the vector, but the identity sentence itself — a
        // chat-model artifact, unrelated to which embedding model is
        // configured — must survive untouched so it doesn't have to be
        // regenerated (and repaid for) on every embedding-model switch.
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        {
            let conn = db.conn.lock().unwrap();
            insert_chunk(&conn, "chunk", Some("an identity sentence"));
            insert_embedding(
                &conn,
                "chunk",
                "old-model",
                &context_sha256_hex("an identity sentence"),
            );
        }
        assert!(!has_complete_embeddings(&db, "book", &test_source("new-model")).unwrap());
        let conn = db.reader();
        let context_line: String = conn
            .query_row(
                "SELECT context_line FROM book_chunks WHERE id = 'chunk'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(context_line, "an identity sentence");
    }

    enum LocalReply {
        Json(&'static str),
        Error,
        Stall,
        OversizedLength,
        OversizedChunks,
    }

    async fn local_embedding_server(
        replies: Vec<LocalReply>,
        delay: std::time::Duration,
    ) -> (
        String,
        Arc<std::sync::atomic::AtomicUsize>,
        tokio::task::JoinHandle<()>,
    ) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}/v1/embeddings", listener.local_addr().unwrap());
        let seen = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let captured = Arc::clone(&seen);
        let task = tokio::spawn(async move {
            for reply in replies {
                let (mut stream, _) = listener.accept().await.unwrap();
                let seen = Arc::clone(&captured);
                tokio::spawn(async move {
                    let mut request = Vec::new();
                    let mut buffer = [0u8; 4096];
                    loop {
                        let read = stream.read(&mut buffer).await.unwrap();
                        if read == 0 {
                            return;
                        }
                        request.extend_from_slice(&buffer[..read]);
                        if let Some(end) =
                            request.windows(4).position(|window| window == b"\r\n\r\n")
                        {
                            let headers = String::from_utf8_lossy(&request[..end]);
                            let length = headers
                                .lines()
                                .find_map(|line| {
                                    let (name, value) = line.split_once(':')?;
                                    name.eq_ignore_ascii_case("content-length")
                                        .then(|| value.trim().parse::<usize>().unwrap())
                                })
                                .unwrap_or(0);
                            if request.len() >= end + 4 + length {
                                break;
                            }
                        }
                    }
                    seen.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    tokio::time::sleep(delay).await;
                    match reply {
                        LocalReply::Json(body) => {
                            let response = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                            let _ = stream.write_all(response.as_bytes()).await;
                        }
                        LocalReply::Error => {
                            let _ = stream.write_all(b"HTTP/1.1 500 Internal Server Error\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}").await;
                        }
                        LocalReply::Stall => {
                            let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 1000\r\nConnection: close\r\n\r\n").await;
                            // End when cancellation/timeout drops the HTTP response.
                            let _ = stream.read(&mut buffer).await;
                        }
                        LocalReply::OversizedLength => {
                            let response = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", MAX_EMBEDDING_RESPONSE_BYTES + 1);
                            let _ = stream.write_all(response.as_bytes()).await;
                        }
                        LocalReply::OversizedChunks => {
                            let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n").await;
                            let chunk = vec![b' '; 1024 * 1024];
                            for _ in 0..=MAX_EMBEDDING_RESPONSE_BYTES / chunk.len() {
                                if stream.write_all(b"100000\r\n").await.is_err()
                                    || stream.write_all(&chunk).await.is_err()
                                    || stream.write_all(b"\r\n").await.is_err()
                                {
                                    return;
                                }
                            }
                            let _ = stream.write_all(b"0\r\n\r\n").await;
                        }
                    }
                });
            }
        });
        (endpoint, seen, task)
    }

    const LOCAL_VECTOR: &str = r#"{"data":[{"index":0,"embedding":[0.1,0.2,0.3]}]}"#;

    fn indexed_database() -> (tempfile::TempDir, Arc<Db>) {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Arc::new(Db::init(directory.path()).unwrap());
        {
            let conn = db.conn.lock().unwrap();
            insert_chunk(&conn, "chunk", None);
            conn.execute(
                "INSERT INTO book_index_state
                (book_id, source_sha256, index_version, chunk_count, status, indexed_at)
                VALUES ('book', 'hash', 1, 1, 'ready', 1)",
                [],
            )
            .unwrap();
        }
        (directory, db)
    }

    #[tokio::test]
    async fn embedding_success_reads_the_complete_body() {
        let (endpoint, _, task) = local_embedding_server(
            vec![LocalReply::Json(LOCAL_VECTOR)],
            std::time::Duration::ZERO,
        )
        .await;
        let mut source = test_source("model");
        source.endpoint = endpoint;
        let vectors = embeddings_with_timeout(
            &source,
            vec!["input".into()],
            true,
            false,
            std::time::Duration::from_secs(2),
        )
        .await
        .unwrap();
        assert_eq!(vectors, vec![vec![0.1, 0.2, 0.3]]);
        task.abort();
    }

    #[tokio::test]
    async fn embedding_deadline_includes_a_stalled_200_body() {
        let (endpoint, _, task) =
            local_embedding_server(vec![LocalReply::Stall], std::time::Duration::ZERO).await;
        let mut source = test_source("model");
        source.endpoint = endpoint;
        let result = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            embeddings_with_timeout(
                &source,
                vec!["input".into()],
                true,
                false,
                std::time::Duration::from_millis(100),
            ),
        )
        .await
        .unwrap();
        assert!(matches!(result, Err(AppError::Ai(message)) if message == "AI_TOTAL_TIMEOUT"));
        task.abort();
    }

    #[tokio::test]
    async fn embedding_rejects_both_declared_and_chunked_oversized_bodies() {
        for reply in [LocalReply::OversizedLength, LocalReply::OversizedChunks] {
            let (endpoint, _, task) =
                local_embedding_server(vec![reply], std::time::Duration::ZERO).await;
            let mut source = test_source("model");
            source.endpoint = endpoint;
            let result = embeddings_with_timeout(
                &source,
                vec!["input".into()],
                true,
                false,
                std::time::Duration::from_secs(5),
            )
            .await;
            assert!(
                matches!(result, Err(AppError::Ai(message)) if message == "AI_EMBEDDING_RESPONSE_INVALID")
            );
            task.abort();
        }
    }

    #[tokio::test]
    async fn concurrent_embedding_backfills_wait_then_recheck_missing_chunks() {
        let (_directory, db) = indexed_database();
        let (endpoint, seen, task) = local_embedding_server(
            vec![
                LocalReply::Json(LOCAL_VECTOR),
                LocalReply::Json(LOCAL_VECTOR),
            ],
            std::time::Duration::from_millis(100),
        )
        .await;
        let mut source = test_source("model");
        source.endpoint = endpoint;
        let (first, second) = tokio::join!(
            ensure_embeddings(&db, "book", &source, None),
            ensure_embeddings(&db, "book", &source, None)
        );
        first.unwrap();
        second.unwrap();
        assert!(has_complete_embeddings(&db, "book", &source).unwrap());
        assert_eq!(seen.load(std::sync::atomic::Ordering::SeqCst), 1);
        task.abort();
    }

    #[tokio::test]
    async fn failed_embedding_backfill_releases_the_job_for_a_waiter_to_retry() {
        let (_directory, db) = indexed_database();
        let (endpoint, seen, task) = local_embedding_server(
            vec![LocalReply::Error, LocalReply::Json(LOCAL_VECTOR)],
            std::time::Duration::from_millis(30),
        )
        .await;
        let mut source = test_source("model");
        source.endpoint = endpoint;
        let (first, second) = tokio::join!(
            ensure_embeddings(&db, "book", &source, None),
            ensure_embeddings(&db, "book", &source, None)
        );
        assert!(first.is_err());
        second.unwrap();
        assert!(has_complete_embeddings(&db, "book", &source).unwrap());
        assert_eq!(seen.load(std::sync::atomic::Ordering::SeqCst), 2);
        task.abort();
    }

    #[tokio::test]
    async fn cancelling_embedding_backfill_releases_the_job_for_retry() {
        let (_directory, db) = indexed_database();
        let (endpoint, seen, server) = local_embedding_server(
            vec![LocalReply::Stall, LocalReply::Json(LOCAL_VECTOR)],
            std::time::Duration::ZERO,
        )
        .await;
        let mut source = test_source("model");
        source.endpoint = endpoint;
        let first_db = Arc::clone(&db);
        let first_source = source.clone();
        let first =
            tokio::spawn(
                async move { ensure_embeddings(&first_db, "book", &first_source, None).await },
            );
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            while seen.load(std::sync::atomic::Ordering::SeqCst) == 0 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        first.abort();
        let _ = first.await;
        tokio::time::timeout(
            std::time::Duration::from_secs(2),
            ensure_embeddings(&db, "book", &source, None),
        )
        .await
        .unwrap()
        .unwrap();
        assert!(has_complete_embeddings(&db, "book", &source).unwrap());
        assert_eq!(seen.load(std::sync::atomic::Ordering::SeqCst), 2);
        server.abort();
    }

    #[test]
    fn embedding_jobs_share_clones_but_isolate_database_book_and_source() {
        let (_first_directory, first) = indexed_database();
        let (_second_directory, second) = indexed_database();
        let source = test_source("model");
        let job = embedding_job(&first, "book", &source);
        assert!(Arc::ptr_eq(&job, &embedding_job(&first, "book", &source)));
        assert!(!Arc::ptr_eq(&job, &embedding_job(&second, "book", &source)));
        assert!(!Arc::ptr_eq(&job, &embedding_job(&first, "other", &source)));
        assert!(!Arc::ptr_eq(
            &job,
            &embedding_job(&first, "book", &test_source("other"))
        ));
    }
}
