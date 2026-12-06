//! A discussion answer, owned by the backend from the moment `ai_chat`
//! accepts the question until the answer settles.
//!
//! The webview used to hold a streaming answer and save it only once the
//! provider confirmed the end. A stream cut after some text left half an
//! answer on screen and nowhere else; closing the panel cancelled the
//! request; quitting lost everything written so far. Now:
//!
//! - each discussion has at most one live answer, kept in [`registry`];
//! - while it streams, what it has written goes to the local
//!   `chat_answer_drafts` table (migration 091) about every
//!   [`PERSIST_EVERY`], and never to the sync log;
//! - once it settles (finished, cut off, stopped, or found unfinished at the
//!   next launch) it becomes one `chat_messages` row and one sync event; a
//!   cut-off answer carries `metadata.incomplete` saying why;
//! - every chunk forwarded to the webview carries a sequence number, so a
//!   panel closed and opened again reads [`ai_chat_answer_snapshot`] and
//!   picks the stream up after it.
//!
//! Closing a panel is not stopping: only [`ai_chat_stop`] and deleting the
//! discussion end a live answer.
//!
//! A stream that breaks does not end the answer either ([`write_answer`]): a
//! service that ended the stream itself is asked once more at once; when the
//! network is out (or the whole service is down) the answer waits, says so,
//! and carries on from where it stopped once the service can be reached again.
//! Three attempts in a row that write nothing and it stops, saying why. See
//! docs/impls/chat-answer-resume.md.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use futures::future::BoxFuture;
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tauri::{AppHandle, Emitter, Manager, Runtime, State};
use tokio::sync::Notify;

use super::stream::{public_stream_error_code, AiStreamChunk};
use super::vocabulary::VocabularyScanPlan;
use super::ChatMessage;
use crate::ai::continuation::ASSISTANT_PREFIX;
use crate::ai::grounding::CitedSource;
use crate::ai::router::{AiRequestPurpose, AiRetryMode, ServiceFailure};
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::secrets::Secrets;
use crate::sync::events::{ChatMessagePayload, EventBody};
use crate::sync::writer::SyncWriter;

/// How far the draft row may fall behind the stream. What a crash or a quit
/// can lose is at most this much text.
const PERSIST_EVERY: Duration = Duration::from_millis(1_500);
/// The most of a continuation's opening that is held back, so that whatever
/// it repeats of the text it continues can be cut before anyone sees it. It
/// is let go sooner, as soon as no longer repeat is possible.
const OVERLAP_HOLD_CHARS: usize = 200;
/// A shorter match between the end of the old text and the start of the new
/// is treated as coincidence, not repetition.
const MIN_OVERLAP_CHARS: usize = 4;
/// A cut-off answer keeps the request it was written from this long, so
/// 接着写 can continue it against the same sources.
const SETTLED_DRAFT_TTL_MS: i64 = 30 * 24 * 60 * 60 * 1_000;
/// Peers refuse a `chat.message.replace` with larger metadata
/// (`sync::validation`); a long reasoning trace is what would get there.
const MAX_METADATA_BYTES: usize = 256 * 1024;

/// How a broken answer waits for its service and tries again.
#[derive(Debug, Clone, Copy)]
struct ResumePolicy {
    /// The first wait before looking at the service again; each wait doubles.
    first_wait: Duration,
    /// The longest wait between two looks.
    max_wait: Duration,
    /// Attempts in a row that write nothing before the answer stops.
    max_failures: u32,
}

const RESUME: ResumePolicy = ResumePolicy {
    first_wait: Duration::from_secs(2),
    max_wait: Duration::from_secs(30),
    max_failures: 3,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum AnswerKind {
    /// A new answer: a new `chat_messages` row once it settles.
    New,
    /// Asked again (another person, the whole book, after an error): the
    /// answer it replaces is rewritten in place.
    Replace,
    /// 接着写: a cut-off answer picked up where it stops.
    Continue,
}

impl AnswerKind {
    fn as_str(self) -> &'static str {
        match self {
            Self::New => "new",
            Self::Replace => "replace",
            Self::Continue => "continue",
        }
    }

    fn parse(value: &str) -> Self {
        match value {
            "replace" => Self::Replace,
            "continue" => Self::Continue,
            _ => Self::New,
        }
    }
}

/// Why an answer ended before the model finished it, stored as
/// `metadata.incomplete`. A key inside the metadata string, so the sync wire
/// does not change.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Incomplete {
    /// The stream failed after some text.
    Dropped,
    /// The reader pressed Stop.
    Stopped,
    /// The app quit while the answer was being written.
    Interrupted,
    /// More than a stored answer can sync was written; the rest was cut, and
    /// there is nothing to continue.
    TooLong,
}

impl Incomplete {
    fn as_str(self) -> &'static str {
        match self {
            Self::Dropped => "dropped",
            Self::Stopped => "stopped",
            Self::Interrupted => "interrupted",
            Self::TooLong => "too_long",
        }
    }

    /// Whether 接着写 can pick the answer up. One stored as long as an answer
    /// can be has no room left.
    fn can_continue(self) -> bool {
        self != Self::TooLong
    }
}

/// Why a live answer is being ended from outside its stream.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Halt {
    /// Stop: keep what was written.
    Stop,
    /// The discussion was deleted: keep nothing.
    Discard,
}

/// One event on `ai-stream-chunk-{request_id}` for a discussion answer: the
/// chunk every stream sends, plus where it falls in the answer. The last one
/// (`done`) says how the answer settled and what was saved.
#[derive(Debug, Clone, Default, Serialize)]
struct AnswerEvent {
    delta: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    reasoning_delta: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    sources: Option<Vec<CitedSource>>,
    done: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    seq: u64,
    /// `waiting` when the answer starts waiting for its service, `writing`
    /// when it carries on. Only on the event that changes it.
    #[serde(skip_serializing_if = "Option::is_none")]
    state: Option<&'static str>,
    /// With `waiting`: the failure naming the service it waits for, as
    /// `src/utils/aiFailure.ts` reads it.
    #[serde(skip_serializing_if = "Option::is_none")]
    failure: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    answer: Option<SettledAnswer>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct SettledAnswer {
    /// `finished`, `dropped`, `stopped` or `discarded`.
    outcome: &'static str,
    /// The message this request wrote, or `None` when it wrote nothing (the
    /// answer it replaced or continued, if any, is unchanged).
    message_id: Option<String>,
    content: String,
    metadata: Option<String>,
    /// Why the answer stopped before it was whole, when this device can say
    /// more than that it did: the failure the answer gave up on after trying
    /// again, or the one a continuation failed with before it wrote anything.
    /// Shown on this device only, never stored.
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<String>,
}

/// A live answer as it stands: what a reopened panel shows before it starts
/// applying events with a higher `seq`. Or, with `writing` false, a question
/// whose answer the app quit on before it wrote anything: the panel offers
/// 接着写 under it, and no event will come.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AnswerSnapshot {
    pub writing: bool,
    pub request_id: String,
    /// The message the answer becomes: a new id, or the one it replaces or
    /// continues.
    pub message_id: String,
    /// `new`, `replace` or `continue`.
    pub kind: &'static str,
    pub content: String,
    pub reasoning: String,
    pub metadata: Option<String>,
    pub seq: u64,
    /// While the answer waits for its service: the failure naming it.
    pub waiting: Option<String>,
}

/// The messages an answer was written from, kept with a cut-off answer so 接着写
/// asks the same question against the same sources.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub(super) struct StoredRequest {
    pub(super) messages: Vec<ChatMessage>,
    #[serde(default)]
    pub(super) cache_last_message: bool,
}

/// What the answer's stream runs.
pub(super) enum AnswerWork {
    Stream {
        messages: Vec<ChatMessage>,
        retry: AiRetryMode,
        cache_last_message: bool,
    },
    Vocabulary {
        plan: VocabularyScanPlan,
        language: String,
        question: String,
    },
}

/// How the world outside an answer's stream reaches its loop.
#[derive(Default)]
struct AnswerSignals {
    /// Look at the service now: the network came back, or the answer was
    /// stopped while it waits.
    wake: Notify,
    /// The network went away: give up the attempt in flight and wait.
    cut: Notify,
}

struct LiveAnswer {
    chat_id: String,
    message_id: String,
    request_id: String,
    kind: AnswerKind,
    /// The text a continuation continues; empty otherwise.
    base_content: String,
    base_reasoning: String,
    /// The answer's metadata apart from its text-dependent keys (`reasoning`,
    /// streamed `sources`, `incomplete`).
    metadata: Map<String, Value>,
    /// What this request has written and forwarded.
    written: String,
    reasoning: String,
    /// The text the attempt in flight carries on from: the answer as it stood
    /// when the attempt began. Empty for an answer's first words.
    continues: String,
    /// The opening of an attempt that carries text on, held back until the
    /// overlap with `continues` is known.
    held: String,
    holding: bool,
    /// A later attempt's reasoning starts after a blank line.
    reasoning_break: bool,
    /// While the answer waits for its service: the failure naming it.
    waiting: Option<String>,
    /// The loop gave up on a broken connection: the final event says why.
    gave_up: bool,
    signals: Arc<AnswerSignals>,
    /// Sources a stream sent itself (the vocabulary scan does).
    sources: Option<Vec<CitedSource>>,
    seq: u64,
    launched: bool,
    saw_done: bool,
    settled: bool,
    halt: Option<Halt>,
    persist_pending: bool,
    last_persist: Instant,
}

impl LiveAnswer {
    fn content(&self) -> String {
        format!("{}{}", self.base_content, self.written)
    }

    fn reasoning(&self) -> String {
        join_reasoning(&self.base_reasoning, &self.reasoning)
    }

    fn metadata_json(&self, incomplete: Option<Incomplete>) -> Option<String> {
        final_metadata(
            &self.metadata,
            &self.reasoning(),
            self.sources.as_deref(),
            incomplete,
        )
    }

    fn snapshot(&self) -> AnswerSnapshot {
        AnswerSnapshot {
            writing: true,
            request_id: self.request_id.clone(),
            message_id: self.message_id.clone(),
            kind: self.kind.as_str(),
            content: self.content(),
            reasoning: self.reasoning(),
            metadata: self.metadata_json(None),
            seq: self.seq,
            waiting: self.waiting.clone(),
        }
    }

    /// Readies the answer for its next attempt and returns the text that
    /// attempt carries on from (empty for the first words).
    fn begin_attempt(&mut self) -> String {
        self.continues = self.content();
        self.holding = !self.continues.is_empty();
        self.held.clear();
        self.reasoning_break = !self.reasoning.is_empty();
        self.continues.clone()
    }

    /// After an attempt that failed: what it held back may be half of a
    /// repeat, so it goes. The next attempt writes it again.
    fn drop_held(&mut self) {
        self.holding = false;
        self.held.clear();
    }

    /// Takes one text delta and returns what may be shown of it now.
    fn accept_delta(&mut self, delta: &str) -> String {
        if delta.is_empty() {
            return String::new();
        }
        if self.holding {
            self.held.push_str(delta);
            if self.held.chars().count() < OVERLAP_HOLD_CHARS
                && may_repeat_more(&self.continues, &self.held)
            {
                return String::new();
            }
            return self.release_held();
        }
        self.written.push_str(delta);
        delta.to_string()
    }

    /// Ends the hold: cuts whatever the opening repeats of the text it
    /// continues and returns the rest.
    fn release_held(&mut self) -> String {
        self.holding = false;
        let held = std::mem::take(&mut self.held);
        let rest = held[overlap_len(&self.continues, &held)..].to_string();
        self.written.push_str(&rest);
        rest
    }
}

type SharedAnswer = Arc<Mutex<LiveAnswer>>;

/// Live answers by discussion id.
fn registry() -> &'static Mutex<HashMap<String, SharedAnswer>> {
    static REGISTRY: OnceLock<Mutex<HashMap<String, SharedAnswer>>> = OnceLock::new();
    REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
}

/// The answer state holds nothing a panic could leave half-true that the
/// next reader could not live with, so a poisoned lock is recovered.
fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|poison| poison.into_inner())
}

fn release(chat_id: &str, answer: &SharedAnswer) {
    let mut registry = lock(registry());
    if registry
        .get(chat_id)
        .is_some_and(|current| Arc::ptr_eq(current, answer))
    {
        registry.remove(chat_id);
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as i64)
        .unwrap_or(0)
}

/// A discussion's claim on its one live answer, from the moment `ai_chat`
/// accepts the question. Dropped without [`launch`] — the command failed
/// before any stream began — it gives the claim back.
pub(super) struct AnswerSlot {
    answer: SharedAnswer,
    chat_id: String,
    stored_request: Option<StoredRequest>,
    launched: bool,
}

impl AnswerSlot {
    pub(super) fn kind(&self) -> AnswerKind {
        lock(&self.answer).kind
    }

    /// For 接着写: the request the cut-off answer was written from, when this
    /// device still has it.
    pub(super) fn take_stored_request(&mut self) -> Option<StoredRequest> {
        self.stored_request.take()
    }
}

impl Drop for AnswerSlot {
    fn drop(&mut self) {
        if !self.launched {
            release(&self.chat_id, &self.answer);
        }
    }
}

/// Claims `chat_id`'s live answer for `request_id`. Refused while another
/// answer in the same discussion is still being written: two answers to one
/// discussion at once would settle in the wrong order.
pub(super) fn begin(
    db: &Db,
    chat_id: &str,
    request_id: &str,
    replace_message_id: Option<&str>,
    continue_message_id: Option<&str>,
) -> AppResult<AnswerSlot> {
    crate::sync::validation::validate_entity_id(chat_id)?;
    let (kind, target) = match (continue_message_id, replace_message_id) {
        (Some(id), _) => (AnswerKind::Continue, Some(id)),
        (None, Some(id)) => (AnswerKind::Replace, Some(id)),
        (None, None) => (AnswerKind::New, None),
    };
    let mut base_content = String::new();
    let mut base_reasoning = String::new();
    let mut metadata = Map::new();
    let mut stored_request = None;
    let message_id = {
        let conn = db.reader();
        let chat_exists: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM chats WHERE id = ?1)",
            params![chat_id],
            |row| row.get(0),
        )?;
        if !chat_exists {
            return Err(AppError::Other("AI_CHAT_NOT_FOUND".to_string()));
        }
        match target {
            Some(id) => {
                crate::sync::validation::validate_entity_id(id)?;
                let row: Option<(String, String, String, Option<String>)> = conn
                    .query_row(
                        "SELECT chat_id, role, content, metadata FROM chat_messages WHERE id = ?1",
                        params![id],
                        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
                    )
                    .optional()?;
                let Some((owner, role, content, stored_metadata)) = row else {
                    return Err(AppError::Other("AI_CHAT_MESSAGE_NOT_FOUND".to_string()));
                };
                if owner != chat_id || role != "assistant" {
                    return Err(AppError::Other("AI_CHAT_MESSAGE_NOT_FOUND".to_string()));
                }
                if kind == AnswerKind::Continue {
                    metadata = parse_metadata(stored_metadata.as_deref());
                    base_reasoning = take_reasoning(&mut metadata);
                    metadata.remove("incomplete");
                    base_content = content;
                    stored_request = conn
                        .query_row(
                            "SELECT request FROM chat_answer_drafts WHERE message_id = ?1",
                            params![id],
                            |row| row.get::<_, Option<String>>(0),
                        )
                        .optional()?
                        .flatten()
                        .and_then(|json| serde_json::from_str::<StoredRequest>(&json).ok());
                }
                id.to_string()
            }
            None => uuid::Uuid::new_v4().to_string(),
        }
    };
    let holding = kind == AnswerKind::Continue && !base_content.is_empty();
    let answer = Arc::new(Mutex::new(LiveAnswer {
        chat_id: chat_id.to_string(),
        message_id,
        request_id: request_id.to_string(),
        kind,
        continues: base_content.clone(),
        base_content,
        base_reasoning,
        metadata,
        written: String::new(),
        reasoning: String::new(),
        held: String::new(),
        holding,
        reasoning_break: false,
        waiting: None,
        gave_up: false,
        signals: Arc::new(AnswerSignals::default()),
        sources: None,
        seq: 0,
        launched: false,
        saw_done: false,
        settled: false,
        halt: None,
        persist_pending: false,
        last_persist: Instant::now(),
    }));
    {
        let mut registry = lock(registry());
        if registry.contains_key(chat_id) {
            return Err(AppError::Other("AI_CHAT_ANSWER_BUSY".to_string()));
        }
        registry.insert(chat_id.to_string(), Arc::clone(&answer));
    }
    Ok(AnswerSlot {
        answer,
        chat_id: chat_id.to_string(),
        stored_request,
        launched: false,
    })
}

/// Starts the answer's stream. `route_metadata` is what `ai_chat` decided
/// about this turn (sources, route, reading protection, …); `None` when a
/// continuation reuses the request it was written from, whose metadata the
/// message already has.
pub(super) fn launch(
    app: AppHandle,
    db: Db,
    secrets: Secrets,
    mut slot: AnswerSlot,
    route_metadata: Option<Map<String, Value>>,
    work: AnswerWork,
) {
    slot.launched = true;
    let answer = Arc::clone(&slot.answer);
    drop(slot);
    let (request_id, halted, draft) = {
        let mut live = lock(&answer);
        if live.settled {
            // Stopped while the route was being chosen; already settled.
            return;
        }
        live.launched = true;
        let kind = live.kind;
        if let Some(route_metadata) = route_metadata {
            merge_route_metadata(&mut live.metadata, kind, route_metadata);
        }
        let request = match &work {
            AnswerWork::Stream {
                messages,
                cache_last_message,
                ..
            } => serde_json::to_string(&StoredRequest {
                messages: messages.clone(),
                cache_last_message: *cache_last_message,
            })
            .ok(),
            AnswerWork::Vocabulary { .. } => None,
        };
        let draft = DraftStart {
            message_id: live.message_id.clone(),
            chat_id: live.chat_id.clone(),
            kind: live.kind,
            request_id: live.request_id.clone(),
            metadata: final_metadata(&live.metadata, "", None, None),
            request,
        };
        (live.request_id.clone(), live.halt.is_some(), draft)
    };
    if let Err(error) = write_draft_start(&db, &draft) {
        // The answer still streams; only a quit in the middle of it would
        // now lose what it wrote.
        log::warn!("chat answer: could not start draft {}: {error}", draft.message_id);
    }
    let internal_event = format!("ai-answer-provider-{request_id}");
    let public_event = format!("ai-stream-chunk-{request_id}");
    // Registered before the task starts, as `spawn_routed_stream` does, so a
    // Stop landing now is honoured by the stream's first look.
    crate::ai::router::register_request(&request_id);
    let collector = {
        let app = app.clone();
        let db = db.clone();
        let answer = Arc::clone(&answer);
        crate::ai::chunk_sink::collect(&internal_event, move |chunk| {
            on_chunk(&app, &db, &answer, &public_event, chunk);
        })
    };
    tauri::async_runtime::spawn(async move {
        let result = if halted {
            crate::ai::router::finish_request(&request_id);
            Err(AppError::Ai("AI_REQUEST_CANCELLED".to_string()))
        } else {
            match work {
                AnswerWork::Stream {
                    messages,
                    retry,
                    cache_last_message,
                } => {
                    let mut transport = RoutedTransport {
                        app: app.clone(),
                        db: db.clone(),
                        secrets: secrets.clone(),
                        internal_event: internal_event.clone(),
                        request_id: request_id.clone(),
                        attempts: 0,
                    };
                    write_answer(
                        &app,
                        &db,
                        &answer,
                        &messages,
                        retry,
                        cache_last_message,
                        &mut transport,
                        RESUME,
                    )
                    .await
                }
                // Written whole: there is no half of a list to carry on.
                AnswerWork::Vocabulary {
                    plan,
                    language,
                    question,
                } => {
                    super::vocabulary::stream_vocabulary_scan(
                        &app,
                        &db,
                        &secrets,
                        &plan,
                        &language,
                        &question,
                        &request_id,
                        &internal_event,
                    )
                    .await
                }
            }
        };
        drop(collector);
        let settle_app = app.clone();
        let settled = tauri::async_runtime::spawn_blocking(move || {
            settle(&settle_app, &db, &answer, result);
        })
        .await;
        if let Err(error) = settled {
            log::error!("chat answer: settling failed: {error}");
        }
    });
}

/// The request with the text so far after it, for the model to carry on
/// from. Each service takes that text its own way (`ai::continuation`):
/// DeepSeek continues it as it stands, the others are asked to.
fn continuation_messages(mut messages: Vec<ChatMessage>, text: &str) -> Vec<ChatMessage> {
    messages.push(ChatMessage {
        role: ASSISTANT_PREFIX.to_string(),
        content: text.to_string(),
    });
    messages
}

/// What [`write_answer`] needs from outside: the stream, and a look at the
/// service. [`RoutedTransport`] in the app; a script in the tests.
trait Transport: Send {
    /// One attempt at the answer. Its chunks reach [`on_chunk`].
    fn attempt(
        &mut self,
        messages: Vec<ChatMessage>,
        retry: AiRetryMode,
        cache_last_message: bool,
    ) -> BoxFuture<'_, AppResult<()>>;
    /// The attempt in flight was dropped part-way (the network went away).
    fn abandon(&mut self);
    /// The service the next attempt goes to, named as a failure names it.
    fn next_service(&self) -> Option<ServiceFailure>;
    /// Whether the network reaches `service`.
    fn reachable(&mut self, service: Option<ServiceFailure>) -> BoxFuture<'_, bool>;
}

/// Attempts through the router, as any discussion answer streams.
struct RoutedTransport {
    app: AppHandle,
    db: Db,
    secrets: Secrets,
    internal_event: String,
    request_id: String,
    attempts: u32,
}

impl Transport for RoutedTransport {
    fn attempt(
        &mut self,
        messages: Vec<ChatMessage>,
        retry: AiRetryMode,
        cache_last_message: bool,
    ) -> BoxFuture<'_, AppResult<()>> {
        // `launch` registered the first attempt; each later one registers
        // again, and a Stop pressed in between stops it at once.
        if self.attempts > 0 {
            crate::ai::router::register_request(&self.request_id);
        }
        self.attempts += 1;
        Box::pin(async move {
            crate::ai::router::stream_with_failover_cached(
                &self.app,
                &self.db,
                &self.secrets,
                &messages,
                &self.internal_event,
                None,
                AiRequestPurpose::Chat,
                retry,
                Some(&self.request_id),
                "user",
                "chat",
                cache_last_message,
            )
            .await
        })
    }

    fn abandon(&mut self) {
        crate::ai::router::finish_request(&self.request_id);
    }

    fn next_service(&self) -> Option<ServiceFailure> {
        crate::ai::router::next_service(&self.db, AiRequestPurpose::Chat)
    }

    fn reachable(&mut self, service: Option<ServiceFailure>) -> BoxFuture<'_, bool> {
        Box::pin(async move {
            match service.and_then(|service| service.site) {
                Some(site) => crate::ai::router::site_answers(&site).await,
                // Nowhere to look: the next attempt is the look.
                None => true,
            }
        })
    }
}

fn cancelled() -> AppError {
    AppError::Ai("AI_REQUEST_CANCELLED".to_string())
}

/// Writes a streamed answer, attempt after attempt, until it is whole, stopped,
/// or broken past mending (docs/impls/chat-answer-resume.md#the-loop):
///
/// - an attempt that fails on anything but a broken connection ends it;
/// - after a broken connection, a service the network still reaches ended the
///   stream itself: it is asked again at once, once;
/// - a service the network does not reach (no network, or the service is
///   down) is waited for, and the answer carries on once it answers;
/// - [`ResumePolicy::max_failures`] attempts in a row that write nothing end
///   it, and the final event says why.
///
/// Each later attempt sends the request with the text so far after it.
#[allow(clippy::too_many_arguments)]
async fn write_answer<R: Runtime>(
    app: &AppHandle<R>,
    db: &Db,
    answer: &SharedAnswer,
    request: &[ChatMessage],
    retry: AiRetryMode,
    cache_last_message: bool,
    transport: &mut dyn Transport,
    policy: ResumePolicy,
) -> AppResult<()> {
    let (signals, public_event) = {
        let live = lock(answer);
        (
            Arc::clone(&live.signals),
            format!("ai-stream-chunk-{}", live.request_id),
        )
    };
    let mut retry = retry;
    let mut failures = 0;
    let mut retried = false;
    loop {
        let (continues, written_before) = {
            let mut live = lock(answer);
            if live.halt.is_some() {
                return Err(cancelled());
            }
            (live.begin_attempt(), live.written.len())
        };
        let messages = if continues.is_empty() {
            request.to_vec()
        } else {
            continuation_messages(request.to_vec(), &continues)
        };
        // A model on this machine or the local network works on when the
        // device goes offline: the word that the network is gone is not for it.
        let cuttable = !transport
            .next_service()
            .is_some_and(|service| crate::ai::router::is_local_service(&service));
        // Listening before the attempt starts, so a cut sent while it runs is
        // never missed.
        let cut = signals.cut.notified();
        tokio::pin!(cut);
        cut.as_mut().enable();
        let outcome = {
            let attempt = transport.attempt(
                messages,
                retry,
                // The text so far is the prefix this attempt shares with the
                // last one; caching it is what makes carrying on cheap.
                cache_last_message || !continues.is_empty(),
            );
            tokio::select! {
                result = attempt => Some(result),
                () = &mut cut, if cuttable => None,
            }
        };
        let (error, went_offline) = match outcome {
            Some(Ok(())) => return Ok(()),
            Some(Err(error)) => (error, false),
            None => {
                transport.abandon();
                (
                    crate::ai::router::unreachable_error(transport.next_service()),
                    true,
                )
            }
        };
        let progressed = {
            let mut live = lock(answer);
            live.drop_held();
            if live.halt.is_some() {
                return Err(cancelled());
            }
            if live.saw_done {
                // The provider said it was done; `settle` takes it as whole.
                return Err(error);
            }
            live.written.len() > written_before
        };
        if !went_offline && !crate::ai::router::is_connection_failure(&error) {
            return Err(error);
        }
        if progressed {
            // New text: the count of attempts that wrote nothing starts over,
            // and the service gets its one quick retry again.
            failures = 0;
            retried = false;
        } else {
            failures += 1;
            if failures >= policy.max_failures {
                lock(answer).gave_up = true;
                return Err(error);
            }
        }
        // Our own failure has just rested the service. Carrying on goes to
        // the reader's own route, as a retry they asked for would.
        retry = AiRetryMode::Manual;
        if !went_offline && transport.reachable(transport.next_service()).await {
            // The service ended the stream itself: once more, at once.
            if retried {
                lock(answer).gave_up = true;
                return Err(error);
            }
            retried = true;
            continue;
        }
        if !wait_for_service(app, db, answer, &public_event, transport, &signals, policy).await {
            return Err(cancelled());
        }
    }
}

/// Waits until the service the next attempt goes to can be reached: says so,
/// looks again after a wait that doubles up to [`ResumePolicy::max_wait`], and
/// at once when the network comes back. False when the answer was stopped or
/// its discussion deleted meanwhile.
async fn wait_for_service<R: Runtime>(
    app: &AppHandle<R>,
    db: &Db,
    answer: &SharedAnswer,
    public_event: &str,
    transport: &mut dyn Transport,
    signals: &AnswerSignals,
    policy: ResumePolicy,
) -> bool {
    if lock(answer).halt.is_some() {
        return false;
    }
    // A quit while waiting keeps every word written so far.
    {
        let (db, answer) = (db.clone(), Arc::clone(answer));
        let _ = tauri::async_runtime::spawn_blocking(move || persist(&db, &answer)).await;
    }
    let mut service = transport.next_service();
    announce(app, answer, public_event, Some(waiting_failure(&service)));
    let mut wait = policy.first_wait;
    loop {
        let woken = tokio::select! {
            () = tokio::time::sleep(wait) => false,
            () = signals.wake.notified() => true,
        };
        if lock(answer).halt.is_some() {
            return false;
        }
        // The reader may have changed the service meanwhile.
        let next = transport.next_service();
        if next != service {
            service = next;
            announce(app, answer, public_event, Some(waiting_failure(&service)));
        }
        if transport.reachable(service.clone()).await {
            break;
        }
        if lock(answer).halt.is_some() {
            return false;
        }
        wait = if woken {
            policy.first_wait
        } else {
            (wait * 2).min(policy.max_wait)
        };
    }
    announce(app, answer, public_event, None);
    true
}

fn waiting_failure(service: &Option<ServiceFailure>) -> String {
    public_stream_error_code(&crate::ai::router::unreachable_error(service.clone()))
}

/// Tells whoever follows the answer that it waits for its service
/// (`Some(failure)`), or that it carries on (`None`).
fn announce<R: Runtime>(
    app: &AppHandle<R>,
    answer: &SharedAnswer,
    public_event: &str,
    waiting: Option<String>,
) {
    let mut live = lock(answer);
    if live.settled || live.waiting == waiting {
        return;
    }
    live.waiting = waiting.clone();
    live.seq += 1;
    let event = AnswerEvent {
        seq: live.seq,
        state: Some(if waiting.is_some() { "waiting" } else { "writing" }),
        failure: waiting,
        ..AnswerEvent::default()
    };
    // Under the answer's lock, as every chunk is, so events leave in order.
    let _ = app.emit(public_event, &event);
}

/// For a new answer the route's metadata is the answer's. A continuation
/// routed afresh (on a device that does not have the original request) takes
/// the new route's sources and scope, since that is what its text cites, and
/// keeps what the reader added to the message (an alias decision).
fn merge_route_metadata(
    metadata: &mut Map<String, Value>,
    kind: AnswerKind,
    route_metadata: Map<String, Value>,
) {
    if kind != AnswerKind::Continue {
        *metadata = route_metadata;
        return;
    }
    for (key, value) in route_metadata {
        if key != "aliasResolution" || !metadata.contains_key(&key) {
            metadata.insert(key, value);
        }
    }
}

fn on_chunk<R: Runtime>(
    app: &AppHandle<R>,
    db: &Db,
    answer: &SharedAnswer,
    public_event: &str,
    chunk: &AiStreamChunk,
) {
    let mut live = lock(answer);
    if live.settled {
        return;
    }
    if chunk.done {
        // The final event comes from `settle`, once the answer is stored.
        live.saw_done = true;
        return;
    }
    let mut event = AnswerEvent::default();
    if let Some(sources) = chunk.sources.as_ref().filter(|sources| !sources.is_empty()) {
        live.sources = Some(sources.clone());
        event.sources = Some(sources.clone());
    }
    if let Some(reasoning) = chunk
        .reasoning_delta
        .as_deref()
        .filter(|reasoning| !reasoning.is_empty())
    {
        let reasoning = if std::mem::take(&mut live.reasoning_break) {
            format!("\n\n{reasoning}")
        } else {
            reasoning.to_string()
        };
        live.reasoning.push_str(&reasoning);
        event.reasoning_delta = Some(reasoning);
    }
    event.delta = live.accept_delta(&chunk.delta);
    if event.delta.is_empty() && event.reasoning_delta.is_none() && event.sources.is_none() {
        return;
    }
    live.seq += 1;
    event.seq = live.seq;
    // Emitted under the answer's lock, so events leave in `seq` order.
    let _ = app.emit(public_event, &event);
    if !live.persist_pending && live.last_persist.elapsed() >= PERSIST_EVERY {
        live.persist_pending = true;
        drop(live);
        let db = db.clone();
        let answer = Arc::clone(answer);
        tauri::async_runtime::spawn_blocking(move || persist(&db, &answer));
    }
}

fn persist(db: &Db, answer: &SharedAnswer) {
    let _permit = crate::lifecycle::gate().permit();
    let (message_id, request_id, written, reasoning) = {
        let live = lock(answer);
        (
            live.message_id.clone(),
            live.request_id.clone(),
            live.written.clone(),
            live.reasoning.clone(),
        )
    };
    if let Err(error) = write_draft_progress(db, &message_id, &request_id, &written, &reasoning) {
        log::warn!("chat answer: could not save draft {message_id}: {error}");
    }
    let mut live = lock(answer);
    live.persist_pending = false;
    live.last_persist = Instant::now();
}

/// Ends a live answer: stores it, gives the discussion back, and only then
/// sends the final event — so a panel that finds no live answer always finds
/// the stored one (see `useAiChat`'s reattach).
fn settle<R: Runtime>(
    app: &AppHandle<R>,
    db: &Db,
    answer: &SharedAnswer,
    result: AppResult<()>,
) {
    let _permit = crate::lifecycle::gate().permit();
    let (settlement, request_id, error, gave_up) = {
        let mut live = lock(answer);
        if live.settled {
            return;
        }
        if live.holding {
            live.release_held();
        }
        live.settled = true;
        live.waiting = None;
        let wrote_text = !live.written.trim().is_empty();
        let cancelled = matches!(
            &result,
            Err(error) if error.to_string().contains("AI_REQUEST_CANCELLED")
        );
        let (incomplete, error) = if result.is_ok() || live.saw_done {
            // A continuation that ends with nothing to add, or with only a
            // repeat of the end, finds the answer already whole.
            if wrote_text || live.kind == AnswerKind::Continue {
                (None, None)
            } else {
                (Some(Incomplete::Dropped), Some("AI_STREAM_FAILED".to_string()))
            }
        } else if cancelled {
            (Some(Incomplete::Stopped), None)
        } else {
            let error = result
                .as_ref()
                .err()
                .map(|error| {
                    log::error!("chat answer {} failed: {error}", live.request_id);
                    public_stream_error_code(error)
                })
                .unwrap_or_else(|| "AI_STREAM_FAILED".to_string());
            (Some(Incomplete::Dropped), Some(error))
        };
        // A stopped re-answer is not stored (the old answer stays), so it has
        // nothing to fit.
        let stored = !(live.kind == AnswerKind::Replace && incomplete == Some(Incomplete::Stopped));
        let mut content = live.content();
        let incomplete = if stored && fit_for_peers(&mut content, live.base_content.len()) {
            Some(Incomplete::TooLong)
        } else {
            incomplete
        };
        let settlement = Settlement {
            chat_id: live.chat_id.clone(),
            message_id: live.message_id.clone(),
            kind: live.kind,
            content,
            // A continuation that finds the answer whole still clears its mark.
            changed: wrote_text || (live.kind == AnswerKind::Continue && incomplete.is_none()),
            metadata: live.metadata_json(incomplete),
            incomplete,
            discard: live.halt == Some(Halt::Discard),
        };
        (settlement, live.request_id.clone(), error, live.gave_up)
    };
    let sync = app.state::<SyncWriter>();
    let saved = write_settlement(db, &sync, &settlement).unwrap_or_else(|error| {
        log::error!(
            "chat answer: could not store {}: {error}",
            settlement.message_id
        );
        Saved::Failed
    });
    release(&settlement.chat_id, answer);
    let seq = final_seq(answer);
    // Said on the cut-off row: why the answer gave up after trying again, or
    // why a continuation wrote nothing. A stream that broke once without
    // being tried again (a vocabulary list) keeps F1's plain row.
    let reason = error
        .clone()
        .filter(|_| gave_up || (saved == Saved::Unchanged && settlement.kind == AnswerKind::Continue));
    let (outcome, message_id, error) = match saved {
        Saved::Message => (
            settlement.incomplete.map_or("finished", Incomplete::as_str),
            Some(settlement.message_id.clone()),
            error,
        ),
        Saved::Unchanged => (
            settlement.incomplete.map_or("dropped", Incomplete::as_str),
            None,
            error,
        ),
        Saved::Discarded => ("discarded", None, None),
        Saved::Failed => (
            "dropped",
            None,
            Some(error.unwrap_or_else(|| "AI_STREAM_FAILED".to_string())),
        ),
    };
    let event = AnswerEvent {
        done: true,
        error,
        seq,
        answer: Some(SettledAnswer {
            outcome,
            message_id,
            content: settlement.content,
            metadata: settlement.metadata,
            reason,
        }),
        ..AnswerEvent::default()
    };
    let _ = app.emit(&format!("ai-stream-chunk-{request_id}"), &event);
}

/// Stop: the answer keeps what it wrote. Before its stream has started there
/// is nothing to keep, and it ends here.
fn halt<R: Runtime>(app: &AppHandle<R>, answer: &SharedAnswer, reason: Halt) {
    let (chat_id, request_id, event) = {
        let mut live = lock(answer);
        if live.settled {
            return;
        }
        if live.halt.is_none() {
            live.halt = Some(reason);
        }
        if live.launched {
            // A stream in flight ends through its cancel; a wait, here.
            live.signals.wake.notify_one();
            return;
        }
        live.settled = true;
        let event = AnswerEvent {
            done: true,
            answer: Some(SettledAnswer {
                outcome: match reason {
                    Halt::Stop => "stopped",
                    Halt::Discard => "discarded",
                },
                message_id: None,
                content: live.base_content.clone(),
                metadata: None,
                reason: None,
            }),
            ..AnswerEvent::default()
        };
        (live.chat_id.clone(), live.request_id.clone(), event)
    };
    release(&chat_id, answer);
    let event = AnswerEvent {
        seq: final_seq(answer),
        ..event
    };
    let _ = app.emit(&format!("ai-stream-chunk-{request_id}"), &event);
}

/// Numbers an answer's final event, once the answer has left the registry.
/// A look taken while it was being stored (`ai_chat_answer_snapshot`) reports
/// the last event already sent, so whoever picked the answer up from that look
/// still takes this one.
fn final_seq(answer: &SharedAnswer) -> u64 {
    let mut live = lock(answer);
    live.seq += 1;
    live.seq
}

fn find_by_request(request_id: &str) -> Option<SharedAnswer> {
    lock(registry())
        .values()
        .find(|answer| lock(answer).request_id == request_id)
        .cloned()
}

/// Ends the discussions' live answers without keeping anything — they are
/// being deleted. An answer whose stream has started settles once the cancel
/// reaches it; one still choosing its route ends when it would have started.
pub(crate) fn discard_chat_answers(chat_ids: &[String]) {
    let answers: Vec<SharedAnswer> = {
        let registry = lock(registry());
        chat_ids
            .iter()
            .filter_map(|chat_id| registry.get(chat_id).cloned())
            .collect()
    };
    for answer in answers {
        let request_id = {
            let mut live = lock(&answer);
            if live.settled {
                continue;
            }
            live.halt = Some(Halt::Discard);
            live.signals.wake.notify_one();
            live.request_id.clone()
        };
        crate::ai::router::cancel_request(&request_id);
    }
}

/// The answer being written in this discussion, if there is one; otherwise
/// the mark of a question the app quit on before its answer wrote anything.
#[tauri::command]
pub fn ai_chat_answer_snapshot(
    chat_id: String,
    db: State<'_, Db>,
) -> AppResult<Option<AnswerSnapshot>> {
    answer_snapshot(&db, &chat_id)
}

fn answer_snapshot(db: &Db, chat_id: &str) -> AppResult<Option<AnswerSnapshot>> {
    let live = lock(registry()).get(chat_id).cloned();
    if let Some(answer) = live {
        return Ok(Some(lock(&answer).snapshot()));
    }
    let unanswered: Option<(String, String)> = db
        .reader()
        .query_row(
            "SELECT message_id, request_id FROM chat_answer_drafts
             WHERE chat_id = ?1 AND state = 'unanswered'
             ORDER BY created_at DESC LIMIT 1",
            params![chat_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    Ok(unanswered.map(|(message_id, request_id)| AnswerSnapshot {
        writing: false,
        request_id,
        message_id,
        kind: AnswerKind::New.as_str(),
        content: String::new(),
        reasoning: String::new(),
        metadata: Some(
            serde_json::json!({ "incomplete": Incomplete::Interrupted.as_str() }).to_string(),
        ),
        seq: 0,
        waiting: None,
    }))
}

/// Stop: the only way, besides deleting the discussion, to end an answer
/// before the model does. What was written is kept and marked stopped.
#[tauri::command]
pub fn ai_chat_stop(request_id: String, app: AppHandle) -> bool {
    if let Some(answer) = find_by_request(&request_id) {
        halt(&app, &answer, Halt::Stop);
    }
    crate::ai::router::cancel_request(&request_id)
}

/// The webview's word on the network (`online` / `offline` on the window).
/// Back online: every answer waiting for its service looks again now. Gone:
/// every attempt in flight is given up at once, so its answer says it is
/// waiting instead of sitting still until the stream times out. Neither is
/// trusted further: an answer never skips an attempt or a look because the
/// webview thinks the network is gone.
#[tauri::command]
pub fn ai_network_changed(online: bool) {
    let answers: Vec<SharedAnswer> = lock(registry()).values().cloned().collect();
    for answer in answers {
        let signals = Arc::clone(&lock(&answer).signals);
        if online {
            signals.wake.notify_one();
        } else {
            signals.cut.notify_waiters();
        }
    }
}

/// At launch: answers the app quit in the middle of become messages marked
/// 「上次没写完」, and drafts nobody can continue any more are cleared.
pub fn resume_interrupted_chat_answers<R: Runtime>(app: AppHandle<R>) {
    let db = app.state::<Db>().inner().clone();
    let sync = app.state::<SyncWriter>();
    match settle_interrupted_answers(&db, &sync) {
        Ok(0) => {}
        Ok(count) => log::info!("chat answer: kept {count} answer(s) cut off by the last quit"),
        Err(error) => log::warn!("chat answer: startup recovery failed: {error}"),
    }
}

pub(crate) fn settle_interrupted_answers(db: &Db, sync: &SyncWriter) -> AppResult<usize> {
    sweep_settled_drafts(db)?;
    struct Draft {
        message_id: String,
        chat_id: String,
        kind: AnswerKind,
        content: String,
        reasoning: String,
        metadata: Option<String>,
    }
    let drafts: Vec<Draft> = {
        let conn = db.reader();
        let mut stmt = conn.prepare(
            "SELECT message_id, chat_id, kind, content, reasoning, metadata
             FROM chat_answer_drafts WHERE state = 'writing'",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(Draft {
                message_id: row.get(0)?,
                chat_id: row.get(1)?,
                kind: AnswerKind::parse(&row.get::<_, String>(2)?),
                content: row.get(3)?,
                reasoning: row.get(4)?,
                metadata: row.get(5)?,
            })
        })?;
        rows.collect::<Result<_, _>>()?
    };
    let mut kept = 0;
    for draft in drafts {
        let (base_content, base_reasoning, metadata) = if draft.kind == AnswerKind::Continue {
            let stored: Option<(String, Option<String>)> = db
                .reader()
                .query_row(
                    "SELECT content, metadata FROM chat_messages WHERE id = ?1",
                    params![draft.message_id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()?;
            match stored {
                Some((content, metadata)) => {
                    let mut metadata = parse_metadata(metadata.as_deref());
                    let reasoning = take_reasoning(&mut metadata);
                    (content, reasoning, metadata)
                }
                None => (String::new(), String::new(), Map::new()),
            }
        } else {
            (
                String::new(),
                String::new(),
                parse_metadata(draft.metadata.as_deref()),
            )
        };
        let mut content = format!("{base_content}{}", draft.content);
        let incomplete = if fit_for_peers(&mut content, base_content.len()) {
            Incomplete::TooLong
        } else {
            Incomplete::Interrupted
        };
        let settlement = Settlement {
            chat_id: draft.chat_id,
            message_id: draft.message_id,
            kind: draft.kind,
            content,
            changed: !draft.content.trim().is_empty(),
            metadata: final_metadata(
                &metadata,
                &join_reasoning(&base_reasoning, &draft.reasoning),
                None,
                Some(incomplete),
            ),
            incomplete: Some(incomplete),
            discard: false,
        };
        match write_settlement(db, sync, &settlement) {
            Ok(Saved::Message) => kept += 1,
            Ok(_) => {}
            Err(error) => {
                log::warn!(
                    "chat answer: could not keep interrupted {}: {error}",
                    settlement.message_id
                );
                db.conn
                    .lock()
                    .unwrap_or_else(|poison| poison.into_inner())
                    .execute(
                        "DELETE FROM chat_answer_drafts WHERE message_id = ?1",
                        params![settlement.message_id],
                    )?;
            }
        }
    }
    Ok(kept)
}

/// Clears drafts that can no longer be used: a cut-off answer's once its
/// message is gone or finished (here or by a peer), a question's mark once its
/// discussion is gone, and any too old to be worth the space its request
/// takes.
fn sweep_settled_drafts(db: &Db) -> AppResult<usize> {
    let cutoff = now_ms() - SETTLED_DRAFT_TTL_MS;
    let rows: Vec<(String, String, Option<String>, i64, bool, bool)> = {
        let conn = db.reader();
        let mut stmt = conn.prepare(
            "SELECT d.message_id, d.state, m.metadata, d.updated_at, m.id IS NOT NULL,
                    EXISTS(SELECT 1 FROM chats c WHERE c.id = d.chat_id)
             FROM chat_answer_drafts d
             LEFT JOIN chat_messages m ON m.id = d.message_id
             WHERE d.state != 'writing'",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get(0)?,
                row.get(1)?,
                row.get(2)?,
                row.get(3)?,
                row.get(4)?,
                row.get(5)?,
            ))
        })?;
        rows.collect::<Result<_, _>>()?
    };
    let stale: Vec<String> = rows
        .into_iter()
        .filter(|(_, state, metadata, updated_at, message_exists, chat_exists)| {
            *updated_at < cutoff
                || if state == "unanswered" {
                    *message_exists || !chat_exists
                } else {
                    !message_exists
                        || !parse_metadata(metadata.as_deref()).contains_key("incomplete")
                }
        })
        .map(|(message_id, ..)| message_id)
        .collect();
    if stale.is_empty() {
        return Ok(0);
    }
    let conn = db.conn.lock().unwrap_or_else(|poison| poison.into_inner());
    for message_id in &stale {
        conn.execute(
            "DELETE FROM chat_answer_drafts WHERE message_id = ?1 AND state != 'writing'",
            params![message_id],
        )?;
    }
    Ok(stale.len())
}

struct DraftStart {
    message_id: String,
    chat_id: String,
    kind: AnswerKind,
    request_id: String,
    metadata: Option<String>,
    request: Option<String>,
}

fn write_draft_start(db: &Db, draft: &DraftStart) -> AppResult<()> {
    let _permit = crate::lifecycle::gate().permit();
    let now = now_ms();
    let conn = db.conn.lock().unwrap_or_else(|poison| poison.into_inner());
    // Any answer starting in the discussion replaces the offer to ask again.
    conn.execute(
        "DELETE FROM chat_answer_drafts
         WHERE chat_id = ?1 AND state = 'unanswered' AND message_id != ?2",
        params![draft.chat_id, draft.message_id],
    )?;
    conn.execute(
            "INSERT INTO chat_answer_drafts
             (message_id, chat_id, kind, request_id, content, reasoning, metadata, request,
              state, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, '', '', ?5, ?6, 'writing', ?7, ?7)
             ON CONFLICT(message_id) DO UPDATE SET
                chat_id = excluded.chat_id,
                kind = excluded.kind,
                request_id = excluded.request_id,
                content = '',
                reasoning = '',
                metadata = excluded.metadata,
                request = COALESCE(excluded.request, chat_answer_drafts.request),
                state = 'writing',
                updated_at = excluded.updated_at",
            params![
                draft.message_id,
                draft.chat_id,
                draft.kind.as_str(),
                draft.request_id,
                draft.metadata,
                draft.request,
                now
            ],
        )?;
    Ok(())
}

fn write_draft_progress(
    db: &Db,
    message_id: &str,
    request_id: &str,
    content: &str,
    reasoning: &str,
) -> AppResult<()> {
    db.conn
        .lock()
        .unwrap_or_else(|poison| poison.into_inner())
        .execute(
            "UPDATE chat_answer_drafts SET content = ?1, reasoning = ?2, updated_at = ?3
             WHERE message_id = ?4 AND request_id = ?5 AND state = 'writing'",
            params![content, reasoning, now_ms(), message_id, request_id],
        )?;
    Ok(())
}

/// An answer that has ended, ready to be stored.
struct Settlement {
    chat_id: String,
    message_id: String,
    kind: AnswerKind,
    /// The whole text: the continued text, if any, and what this request wrote.
    content: String,
    /// Whether the stored message changes: this request wrote something, or
    /// it found a cut-off answer already whole (its mark goes).
    changed: bool,
    metadata: Option<String>,
    incomplete: Option<Incomplete>,
    discard: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Saved {
    /// The message was added or rewritten (one sync event).
    Message,
    /// Nothing new to store; the message, if any, is as it was.
    Unchanged,
    /// The discussion or the message is gone, or it was deleted on purpose.
    Discarded,
    /// The write failed.
    Failed,
}

/// Stores a settled answer: one `chat_messages` write and its one sync event,
/// in the same transaction as the draft row's end.
fn write_settlement(db: &Db, sync: &SyncWriter, settlement: &Settlement) -> AppResult<Saved> {
    let device = sync.self_device().to_string();
    sync.with_tx_now(db, |tx, now, events| {
        let drop_draft = |tx: &rusqlite::Transaction| -> rusqlite::Result<usize> {
            tx.execute(
                "DELETE FROM chat_answer_drafts WHERE message_id = ?1",
                params![settlement.message_id],
            )
        };
        let keep_draft = |tx: &rusqlite::Transaction, state: &str| -> rusqlite::Result<usize> {
            tx.execute(
                "UPDATE chat_answer_drafts
                 SET state = ?3, content = '', reasoning = '', updated_at = ?2
                 WHERE message_id = ?1",
                params![settlement.message_id, now, state],
            )
        };
        let chat_exists: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM chats WHERE id = ?1)",
            params![settlement.chat_id],
            |row| row.get(0),
        )?;
        if settlement.discard || !chat_exists {
            drop_draft(tx)?;
            return Ok(Saved::Discarded);
        }
        // Nothing new was written, or a re-answer was stopped: whatever the
        // discussion showed before this request stays as it was. A new answer
        // the app quit on before its first word leaves only a local mark, so
        // the question it was for can be asked again (`chat_answer_drafts`).
        if !settlement.changed
            || (settlement.kind == AnswerKind::Replace
                && settlement.incomplete == Some(Incomplete::Stopped))
        {
            match settlement.kind {
                AnswerKind::Continue => keep_draft(tx, "cut")?,
                AnswerKind::New if settlement.incomplete == Some(Incomplete::Interrupted) => {
                    keep_draft(tx, "unanswered")?
                }
                _ => drop_draft(tx)?,
            };
            return Ok(Saved::Unchanged);
        }
        let existing_role: Option<String> = tx
            .query_row(
                "SELECT role FROM chat_messages WHERE id = ?1 AND chat_id = ?2",
                params![settlement.message_id, settlement.chat_id],
                |row| row.get(0),
            )
            .optional()?;
        let payload = ChatMessagePayload {
            id: settlement.message_id.clone(),
            chat_id: settlement.chat_id.clone(),
            role: "assistant".to_string(),
            content: settlement.content.clone(),
            context: None,
            metadata: settlement.metadata.clone(),
        };
        match (settlement.kind, existing_role.as_deref()) {
            (AnswerKind::New, None) => {
                tx.execute(
                    "INSERT INTO chat_messages
                     (id, chat_id, role, content, context, metadata, created_at, updated_at,
                      updated_by_device)
                     VALUES (?1, ?2, 'assistant', ?3, NULL, ?4, ?5, ?5, ?6)",
                    params![
                        payload.id,
                        payload.chat_id,
                        payload.content,
                        payload.metadata,
                        now,
                        device
                    ],
                )?;
                // As `save_chat_message_inner`: the guard keeps a replayed
                // older event from dragging the discussion back.
                tx.execute(
                    "UPDATE chats SET updated_at = ?1, updated_by_device = ?2
                     WHERE id = ?3
                       AND (updated_at < ?1 OR (updated_at = ?1 AND updated_by_device < ?2))",
                    params![now, device, payload.chat_id],
                )?;
                events.push(EventBody::ChatMessageAdd(payload));
            }
            (_, Some("assistant")) => {
                // Peers refuse a replace they cannot store, and one refused
                // event drops this device's whole log there.
                crate::sync::validation::validate_chat_message_replace_payload(&payload)?;
                tx.execute(
                    "UPDATE chat_messages
                     SET content = ?1, metadata = ?2, updated_at = ?3, updated_by_device = ?4
                     WHERE id = ?5",
                    params![payload.content, payload.metadata, now, device, payload.id],
                )?;
                tx.execute(
                    "UPDATE chats SET updated_at = ?1, updated_by_device = ?2 WHERE id = ?3",
                    params![now, device, payload.chat_id],
                )?;
                events.push(EventBody::ChatMessageReplace(payload));
            }
            _ => {
                drop_draft(tx)?;
                return Ok(Saved::Discarded);
            }
        }
        if settlement.incomplete.is_some_and(Incomplete::can_continue) {
            keep_draft(tx, "cut")?;
        } else {
            drop_draft(tx)?;
        }
        Ok(Saved::Message)
    })
}

/// Peers refuse a `chat.message.replace` whose text is longer than
/// `MAX_CHAT_MESSAGE_BYTES` (`sync::validation`), and any stored answer may
/// later be continued or asked again: so none is stored longer. What an answer
/// wrote past that is cut — never the text it continues, which is stored
/// already — and the caller marks it `too_long`. Returns whether it cut.
fn fit_for_peers(content: &mut String, base_len: usize) -> bool {
    let limit = crate::sync::validation::MAX_CHAT_MESSAGE_BYTES;
    if content.len() <= limit {
        return false;
    }
    let mut cut = limit.max(base_len);
    while !content.is_char_boundary(cut) {
        cut -= 1;
    }
    content.truncate(cut);
    true
}

fn parse_metadata(metadata: Option<&str>) -> Map<String, Value> {
    metadata
        .and_then(|metadata| serde_json::from_str::<Value>(metadata).ok())
        .and_then(|value| match value {
            Value::Object(map) => Some(map),
            _ => None,
        })
        .unwrap_or_default()
}

fn take_reasoning(metadata: &mut Map<String, Value>) -> String {
    match metadata.remove("reasoning") {
        Some(Value::String(reasoning)) => reasoning,
        _ => String::new(),
    }
}

fn join_reasoning(before: &str, after: &str) -> String {
    match (before.is_empty(), after.is_empty()) {
        (true, _) => after.to_string(),
        (_, true) => before.to_string(),
        _ => format!("{before}\n\n{after}"),
    }
}

/// The metadata string a settled answer is stored with.
fn final_metadata(
    base: &Map<String, Value>,
    reasoning: &str,
    sources: Option<&[CitedSource]>,
    incomplete: Option<Incomplete>,
) -> Option<String> {
    let mut metadata = base.clone();
    metadata.remove("incomplete");
    metadata.remove("reasoning");
    if !reasoning.is_empty() {
        metadata.insert("reasoning".to_string(), Value::String(reasoning.to_string()));
    }
    if let Some(sources) = sources.filter(|sources| !sources.is_empty()) {
        if let Ok(sources) = serde_json::to_value(sources) {
            metadata.insert("sources".to_string(), sources);
        }
    }
    if let Some(incomplete) = incomplete {
        metadata.insert(
            "incomplete".to_string(),
            Value::String(incomplete.as_str().to_string()),
        );
    }
    if metadata.is_empty() {
        return None;
    }
    let text = Value::Object(metadata.clone()).to_string();
    if text.len() <= MAX_METADATA_BYTES {
        return Some(text);
    }
    metadata.remove("reasoning");
    Some(Value::Object(metadata).to_string())
}

/// Whether more of `next` could still turn out to repeat a longer end of
/// `base`: `base` holds all of `next` somewhere with text after it. Until it
/// does not, the overlap is not known yet.
fn may_repeat_more(base: &str, next: &str) -> bool {
    base.find(next)
        .is_some_and(|at| at + next.len() < base.len())
}

/// Where `next` stops repeating the end of `base`: the byte length of the
/// longest start of `next` that `base` ends with, when that is long enough to
/// be repetition rather than coincidence.
fn overlap_len(base: &str, next: &str) -> usize {
    let mut best = 0;
    for (end, _) in next
        .char_indices()
        .skip(1)
        .chain(std::iter::once((next.len(), ' ')))
    {
        if base.ends_with(&next[..end]) {
            best = end;
        }
    }
    let chars = next[..best].chars().count();
    if chars >= MIN_OVERLAP_CHARS || (best > 0 && best == base.len()) {
        best
    } else {
        0
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sync::events::EventBody;
    use tauri::Listener;

    fn setup() -> (tempfile::TempDir, Db) {
        let dir = tempfile::tempdir().unwrap();
        let db = Db::init(dir.path()).unwrap();
        (dir, db)
    }

    fn insert_chat(db: &Db, chat_id: &str) {
        db.conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO chats (id, book_id, title, pinned, created_at, updated_at)
                 VALUES (?1, 'book1', 'Chat', 0, 1, 1)",
                params![chat_id],
            )
            .unwrap();
    }

    fn insert_answer(db: &Db, chat_id: &str, id: &str, content: &str, metadata: Option<&str>) {
        db.conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO chat_messages
                 (id, chat_id, role, content, context, metadata, created_at, updated_at)
                 VALUES (?1, ?2, 'assistant', ?3, NULL, ?4, 2, 2)",
                params![id, chat_id, content, metadata],
            )
            .unwrap();
    }

    fn queued(db: &Db) -> Vec<EventBody> {
        let conn = db.reader();
        let mut stmt = conn
            .prepare("SELECT body_json FROM _pending_publish ORDER BY ts")
            .unwrap();
        stmt.query_map([], |row| row.get::<_, String>(0))
            .unwrap()
            .map(|json| serde_json::from_str::<EventBody>(&json.unwrap()).unwrap())
            .collect()
    }

    fn message(db: &Db, id: &str) -> Option<(String, Option<String>)> {
        db.reader()
            .query_row(
                "SELECT content, metadata FROM chat_messages WHERE id = ?1",
                params![id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .unwrap()
    }

    fn draft(db: &Db, id: &str) -> Option<(String, String, Option<String>)> {
        db.reader()
            .query_row(
                "SELECT state, content, request FROM chat_answer_drafts WHERE message_id = ?1",
                params![id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()
            .unwrap()
    }

    fn incomplete_of(metadata: Option<&str>) -> Option<String> {
        parse_metadata(metadata)
            .get("incomplete")
            .and_then(Value::as_str)
            .map(str::to_string)
    }

    fn writer() -> SyncWriter {
        let sync = SyncWriter::new("dev-A".to_string());
        sync.set_should_queue(true);
        sync
    }

    fn chunk(delta: &str) -> AiStreamChunk {
        AiStreamChunk {
            delta: delta.to_string(),
            reasoning_delta: None,
            sources: None,
            done: false,
            error: None,
        }
    }

    fn start(db: &Db, draft: DraftStart) {
        write_draft_start(db, &draft).unwrap();
    }

    fn draft_start(message_id: &str, chat_id: &str, kind: AnswerKind) -> DraftStart {
        DraftStart {
            message_id: message_id.to_string(),
            chat_id: chat_id.to_string(),
            kind,
            request_id: format!("req-{message_id}"),
            metadata: Some(r#"{"route":"whole_book"}"#.to_string()),
            request: Some(r#"{"messages":[]}"#.to_string()),
        }
    }

    #[test]
    fn overlap_cuts_what_the_continuation_repeats() {
        assert_eq!(overlap_len("He walked into the", "walked into the room"), "walked into the".len());
        assert_eq!(overlap_len("他走进了房间，看见", "看见一张桌子"), 0, "two characters can be coincidence");
        assert_eq!(overlap_len("他走进了房间，看见", "房间，看见一张桌子"), "房间，看见".len());
        assert_eq!(overlap_len("The end of", " the story"), 0);
        assert_eq!(overlap_len("ab", "ab cd"), 2, "all of a short text repeated");
        assert_eq!(overlap_len("", "anything"), 0);
        assert_eq!(overlap_len("text", ""), 0);
    }

    #[test]
    fn continuation_holds_its_opening_until_the_overlap_is_known() {
        let (_dir, db) = setup();
        insert_chat(&db, "hold-chat");
        insert_answer(&db, "hold-chat", "m1", "The first half ends here and", Some(r#"{"incomplete":"dropped","route":"whole_book"}"#));
        let mut slot = begin(&db, "hold-chat", "r1", None, Some("m1")).unwrap();
        assert_eq!(slot.kind(), AnswerKind::Continue);
        assert!(slot.take_stored_request().is_none());
        let mut live = lock(&slot.answer);
        assert!(live.holding);
        // "ends here" could still be the start of a repeat of the old end.
        assert_eq!(live.accept_delta("ends here"), "");
        // Once it cannot be, the repeat is cut and the rest shows at once.
        assert_eq!(live.accept_delta(" and then"), " then");
        assert!(!live.holding);
        assert_eq!(live.content(), "The first half ends here and then");
        assert_eq!(live.accept_delta(" more"), " more");
        let metadata = live.metadata_json(None).unwrap();
        assert_eq!(incomplete_of(Some(&metadata)), None, "a continuation that finishes drops the marker");
        drop(live);
    }

    #[test]
    fn a_continuation_that_repeats_nothing_shows_at_once() {
        assert!(!may_repeat_more("这是一个测试", "回"));
        assert!(may_repeat_more("这是一个测试", "这是一个"), "may still be the whole text again");
        assert!(!may_repeat_more("这是一个测试", "这是一个测试"), "all of it repeated: nothing longer is possible");
        assert!(may_repeat_more("He said no. He", " "), "a space may start a repeat");
        assert!(!may_repeat_more("He said no. He", " went"));

        let (_dir, db) = setup();
        insert_chat(&db, "seamless-chat");
        insert_answer(&db, "seamless-chat", "m1", "这是一个测试", Some(r#"{"incomplete":"dropped"}"#));
        let slot = begin(&db, "seamless-chat", "r1", None, Some("m1")).unwrap();
        let mut live = lock(&slot.answer);
        assert_eq!(live.accept_delta("回答。"), "回答。");
        assert_eq!(live.content(), "这是一个测试回答。");
        drop(live);
    }

    #[test]
    fn a_continuation_that_starts_over_has_its_repeat_cut() {
        let (_dir, db) = setup();
        insert_chat(&db, "restart-chat");
        insert_answer(&db, "restart-chat", "m1", "这是一个测试", Some(r#"{"incomplete":"dropped"}"#));
        let slot = begin(&db, "restart-chat", "r1", None, Some("m1")).unwrap();
        let mut live = lock(&slot.answer);
        for piece in ["这", "是一", "个测"] {
            assert_eq!(live.accept_delta(piece), "", "{piece} is held: it may be a repeat");
        }
        assert_eq!(live.accept_delta("试"), "", "the whole text repeated is cut");
        assert!(!live.holding);
        assert_eq!(live.accept_delta("回答。"), "回答。");
        assert_eq!(live.content(), "这是一个测试回答。");
        drop(live);
    }

    #[test]
    fn one_answer_per_discussion_and_a_failed_command_gives_the_claim_back() {
        let (_dir, db) = setup();
        insert_chat(&db, "busy-chat");
        let slot = begin(&db, "busy-chat", "r1", None, None).unwrap();
        assert!(matches!(
            begin(&db, "busy-chat", "r2", None, None),
            Err(AppError::Other(code)) if code == "AI_CHAT_ANSWER_BUSY"
        ));
        assert!(answer_snapshot(&db, "busy-chat").unwrap().is_some());
        drop(slot);
        assert!(answer_snapshot(&db, "busy-chat").unwrap().is_none());
        let again = begin(&db, "busy-chat", "r3", None, None).unwrap();
        drop(again);
        assert!(matches!(
            begin(&db, "no-such-chat", "r4", None, None),
            Err(AppError::Other(code)) if code == "AI_CHAT_NOT_FOUND"
        ));
    }

    #[test]
    fn a_finished_answer_is_one_message_and_one_add_event() {
        let (_dir, db) = setup();
        let sync = writer();
        insert_chat(&db, "c1");
        start(&db, draft_start("m1", "c1", AnswerKind::New));
        let saved = write_settlement(
            &db,
            &sync,
            &Settlement {
                chat_id: "c1".to_string(),
                message_id: "m1".to_string(),
                kind: AnswerKind::New,
                content: "A whole answer.".to_string(),
                changed: true,
                metadata: Some(r#"{"route":"whole_book"}"#.to_string()),
                incomplete: None,
                discard: false,
            },
        )
        .unwrap();
        assert_eq!(saved, Saved::Message);
        assert_eq!(message(&db, "m1").unwrap().0, "A whole answer.");
        assert!(draft(&db, "m1").is_none(), "a finished answer needs no draft");
        let events = queued(&db);
        assert_eq!(events.len(), 1);
        assert!(matches!(&events[0], EventBody::ChatMessageAdd(payload) if payload.id == "m1"));
    }

    #[test]
    fn a_dropped_answer_keeps_its_text_marked_and_its_request() {
        let (_dir, db) = setup();
        let sync = writer();
        insert_chat(&db, "c1");
        start(&db, draft_start("m1", "c1", AnswerKind::New));
        let saved = write_settlement(
            &db,
            &sync,
            &Settlement {
                chat_id: "c1".to_string(),
                message_id: "m1".to_string(),
                kind: AnswerKind::New,
                content: "Half an".to_string(),
                changed: true,
                metadata: final_metadata(&Map::new(), "", None, Some(Incomplete::Dropped)),
                incomplete: Some(Incomplete::Dropped),
                discard: false,
            },
        )
        .unwrap();
        assert_eq!(saved, Saved::Message);
        let (content, metadata) = message(&db, "m1").unwrap();
        assert_eq!(content, "Half an");
        assert_eq!(incomplete_of(metadata.as_deref()).as_deref(), Some("dropped"));
        let (state, _, request) = draft(&db, "m1").unwrap();
        assert_eq!(state, "cut");
        assert!(request.is_some(), "接着写 needs the request it was written from");
        assert_eq!(queued(&db).len(), 1);
    }

    #[test]
    fn a_stopped_re_answer_leaves_the_old_answer() {
        let (_dir, db) = setup();
        let sync = writer();
        insert_chat(&db, "c1");
        insert_answer(&db, "c1", "m1", "Old answer", None);
        start(&db, draft_start("m1", "c1", AnswerKind::Replace));
        let saved = write_settlement(
            &db,
            &sync,
            &Settlement {
                chat_id: "c1".to_string(),
                message_id: "m1".to_string(),
                kind: AnswerKind::Replace,
                content: "New but".to_string(),
                changed: true,
                metadata: None,
                incomplete: Some(Incomplete::Stopped),
                discard: false,
            },
        )
        .unwrap();
        assert_eq!(saved, Saved::Unchanged);
        assert_eq!(message(&db, "m1").unwrap().0, "Old answer");
        assert!(draft(&db, "m1").is_none());
        assert!(queued(&db).is_empty());
    }

    #[test]
    fn a_finished_continuation_replaces_the_text_and_clears_the_mark() {
        let (_dir, db) = setup();
        let sync = writer();
        insert_chat(&db, "c1");
        insert_answer(&db, "c1", "m1", "First half", Some(r#"{"incomplete":"dropped"}"#));
        start(&db, draft_start("m1", "c1", AnswerKind::Continue));
        let saved = write_settlement(
            &db,
            &sync,
            &Settlement {
                chat_id: "c1".to_string(),
                message_id: "m1".to_string(),
                kind: AnswerKind::Continue,
                content: "First half, second half.".to_string(),
                changed: true,
                metadata: final_metadata(&Map::new(), "", None, None),
                incomplete: None,
                discard: false,
            },
        )
        .unwrap();
        assert_eq!(saved, Saved::Message);
        let (content, metadata) = message(&db, "m1").unwrap();
        assert_eq!(content, "First half, second half.");
        assert_eq!(incomplete_of(metadata.as_deref()), None);
        assert!(draft(&db, "m1").is_none());
        let events = queued(&db);
        assert_eq!(events.len(), 1);
        let EventBody::ChatMessageReplace(payload) = &events[0] else {
            panic!("a continuation rewrites the message");
        };
        crate::sync::validation::validate_chat_message_replace_payload(payload)
            .expect("a peer must accept the replace this device publishes");
    }

    #[test]
    fn a_deleted_discussion_keeps_nothing() {
        let (_dir, db) = setup();
        let sync = writer();
        start(&db, draft_start("m1", "gone", AnswerKind::New));
        let saved = write_settlement(
            &db,
            &sync,
            &Settlement {
                chat_id: "gone".to_string(),
                message_id: "m1".to_string(),
                kind: AnswerKind::New,
                content: "Text".to_string(),
                changed: true,
                metadata: None,
                incomplete: None,
                discard: false,
            },
        )
        .unwrap();
        assert_eq!(saved, Saved::Discarded);
        assert!(message(&db, "m1").is_none());
        assert!(draft(&db, "m1").is_none());
        assert!(queued(&db).is_empty());
    }

    #[test]
    fn launch_after_a_quit_keeps_what_was_written_as_interrupted() {
        let (_dir, db) = setup();
        let sync = writer();
        insert_chat(&db, "quit-chat");
        // A new answer that had written some text.
        start(&db, draft_start("m1", "quit-chat", AnswerKind::New));
        write_draft_progress(&db, "m1", "req-m1", "Written before the quit", "thinking").unwrap();
        // A new answer that had written nothing yet.
        start(&db, draft_start("m2", "quit-chat", AnswerKind::New));
        // A continuation of an earlier cut-off answer.
        insert_answer(&db, "quit-chat", "m3", "Earlier text", Some(r#"{"incomplete":"dropped","reasoning":"first"}"#));
        start(&db, draft_start("m3", "quit-chat", AnswerKind::Continue));
        write_draft_progress(&db, "m3", "req-m3", " and more", "second").unwrap();
        // A kept draft whose message has since finished elsewhere.
        insert_answer(&db, "quit-chat", "m4", "Finished on another device", None);
        start(&db, draft_start("m4", "quit-chat", AnswerKind::New));
        db.conn
            .lock()
            .unwrap()
            .execute("UPDATE chat_answer_drafts SET state = 'cut' WHERE message_id = 'm4'", [])
            .unwrap();

        assert_eq!(settle_interrupted_answers(&db, &sync).unwrap(), 2);

        let (content, metadata) = message(&db, "m1").unwrap();
        assert_eq!(content, "Written before the quit");
        let metadata = parse_metadata(metadata.as_deref());
        assert_eq!(metadata.get("incomplete").and_then(Value::as_str), Some("interrupted"));
        assert_eq!(metadata.get("reasoning").and_then(Value::as_str), Some("thinking"));
        assert_eq!(metadata.get("route").and_then(Value::as_str), Some("whole_book"));
        assert_eq!(draft(&db, "m1").unwrap().0, "cut");

        // Nothing to store, and nothing synced: only this device offers to
        // ask again.
        assert!(message(&db, "m2").is_none());
        assert_eq!(draft(&db, "m2").unwrap().0, "unanswered");
        let mark = answer_snapshot(&db, "quit-chat").unwrap().unwrap();
        assert!(!mark.writing);
        assert_eq!(mark.message_id, "m2");
        assert_eq!(mark.kind, "new");
        assert_eq!(incomplete_of(mark.metadata.as_deref()).as_deref(), Some("interrupted"));

        let (content, metadata) = message(&db, "m3").unwrap();
        assert_eq!(content, "Earlier text and more");
        let metadata = parse_metadata(metadata.as_deref());
        assert_eq!(metadata.get("incomplete").and_then(Value::as_str), Some("interrupted"));
        assert_eq!(metadata.get("reasoning").and_then(Value::as_str), Some("first\n\nsecond"));

        assert!(draft(&db, "m4").is_none(), "a finished message needs no draft");

        // Settling again finds nothing left to do, and the mark stays.
        assert_eq!(settle_interrupted_answers(&db, &sync).unwrap(), 0);
        assert_eq!(queued(&db).len(), 2);
        assert_eq!(draft(&db, "m2").unwrap().0, "unanswered");

        // The next answer in the discussion takes the offer away.
        start(&db, draft_start("m5", "quit-chat", AnswerKind::New));
        assert!(draft(&db, "m2").is_none());
        assert!(answer_snapshot(&db, "quit-chat").unwrap().is_none(), "m5 is a draft, not a live answer");
    }

    #[test]
    fn a_question_mark_goes_with_its_discussion() {
        let (_dir, db) = setup();
        let sync = writer();
        insert_chat(&db, "mark-chat");
        start(&db, draft_start("m1", "mark-chat", AnswerKind::New));
        settle_interrupted_answers(&db, &sync).unwrap();
        assert_eq!(draft(&db, "m1").unwrap().0, "unanswered");
        db.conn.lock().unwrap().execute("DELETE FROM chats WHERE id = 'mark-chat'", []).unwrap();
        settle_interrupted_answers(&db, &sync).unwrap();
        assert!(draft(&db, "m1").is_none());
        assert!(queued(&db).is_empty());
    }

    #[test]
    fn chunks_carry_a_sequence_and_the_final_event_comes_after_the_store() {
        let app = tauri::test::mock_app();
        let (_dir, db) = setup();
        app.manage(writer());
        insert_chat(&db, "seq-chat");
        let slot = begin(&db, "seq-chat", "seq-request", None, None).unwrap();
        let answer = Arc::clone(&slot.answer);
        {
            let mut live = lock(&answer);
            live.launched = true;
            live.metadata = parse_metadata(Some(r#"{"route":"whole_book"}"#));
        }
        let mut slot = slot;
        slot.launched = true;
        drop(slot);
        let seen = Arc::new(Mutex::new(Vec::<Value>::new()));
        let sink = Arc::clone(&seen);
        app.listen_any("ai-stream-chunk-seq-request", move |event| {
            sink.lock()
                .unwrap()
                .push(serde_json::from_str(event.payload()).unwrap());
        });
        let handle = app.handle().clone();
        let public = "ai-stream-chunk-seq-request";
        on_chunk(&handle, &db, &answer, public, &chunk("Hello"));
        on_chunk(&handle, &db, &answer, public, &chunk(", world"));
        let snapshot = answer_snapshot(&db, "seq-chat").unwrap().unwrap();
        assert_eq!(snapshot.content, "Hello, world");
        assert_eq!(snapshot.seq, 2);
        on_chunk(
            &handle,
            &db,
            &answer,
            public,
            &AiStreamChunk {
                done: true,
                ..chunk("")
            },
        );
        settle(&handle, &db, &answer, Ok(()));
        assert!(answer_snapshot(&db, "seq-chat").unwrap().is_none());

        let events = seen.lock().unwrap().clone();
        let seqs: Vec<u64> = events.iter().map(|e| e["seq"].as_u64().unwrap()).collect();
        assert_eq!(seqs, vec![1, 2, 3]);
        let last = &events[2];
        assert_eq!(last["done"], Value::Bool(true));
        assert_eq!(last["answer"]["outcome"], "finished");
        let message_id = last["answer"]["messageId"].as_str().unwrap().to_string();
        assert_eq!(message(&db, &message_id).unwrap().0, "Hello, world");
    }

    /// Follows `ai-stream-chunk-{request_id}` on a mock app.
    fn follow(app: &tauri::App<tauri::test::MockRuntime>, request_id: &str) -> Arc<Mutex<Vec<Value>>> {
        let seen = Arc::new(Mutex::new(Vec::<Value>::new()));
        let sink = Arc::clone(&seen);
        app.listen_any(format!("ai-stream-chunk-{request_id}"), move |event| {
            sink.lock()
                .unwrap()
                .push(serde_json::from_str(event.payload()).unwrap());
        });
        seen
    }

    /// An answer whose stream has started, as `launch` leaves it.
    fn launched(
        db: &Db,
        chat_id: &str,
        request_id: &str,
        replace_message_id: Option<&str>,
        continue_message_id: Option<&str>,
    ) -> SharedAnswer {
        let mut slot =
            begin(db, chat_id, request_id, replace_message_id, continue_message_id).unwrap();
        let answer = Arc::clone(&slot.answer);
        lock(&answer).launched = true;
        slot.launched = true;
        answer
    }

    /// What a provider sends, then the end of the stream.
    fn stream<R: Runtime>(app: &AppHandle<R>, db: &Db, answer: &SharedAnswer, deltas: &[&str]) {
        let public = format!("ai-stream-chunk-{}", lock(answer).request_id);
        for delta in deltas {
            on_chunk(app, db, answer, &public, &chunk(delta));
        }
        on_chunk(
            app,
            db,
            answer,
            &public,
            &AiStreamChunk {
                done: true,
                ..chunk("")
            },
        );
    }

    #[test]
    fn a_look_taken_while_the_answer_is_stored_still_takes_its_last_event() {
        let app = tauri::test::mock_app();
        let (_dir, db) = setup();
        app.manage(writer());
        insert_chat(&db, "race-chat");
        let answer = launched(&db, "race-chat", "race-request", None, None);
        let seen = follow(&app, "race-request");
        let handle = app.handle().clone();
        stream(&handle, &db, &answer, &["Hello"]);
        // Hold the store while the answer settles, and look in that window:
        // the answer has ended but is not stored yet, so it is still live.
        let store = db.conn.lock().unwrap();
        let settling = {
            let (handle, db, answer) = (handle.clone(), db.clone(), Arc::clone(&answer));
            std::thread::spawn(move || settle(&handle, &db, &answer, Ok(())))
        };
        while !lock(&answer).settled {
            std::thread::sleep(Duration::from_millis(1));
        }
        let look = answer_snapshot(&db, "race-chat").unwrap().unwrap();
        drop(store);
        settling.join().unwrap();

        assert!(look.writing);
        assert_eq!(look.content, "Hello");
        let events = seen.lock().unwrap().clone();
        let last = events.last().unwrap();
        assert_eq!(last["done"], Value::Bool(true));
        assert_eq!(last["answer"]["outcome"], "finished");
        // A panel that picked the answer up from that look takes this event.
        assert!(last["seq"].as_u64().unwrap() > look.seq);
    }

    #[test]
    fn a_continuation_that_finds_the_answer_whole_clears_its_mark() {
        let app = tauri::test::mock_app();
        let (_dir, db) = setup();
        app.manage(writer());
        let handle = app.handle().clone();
        // Nothing comes, or only a repeat of how the answer ends.
        for (chat_id, deltas) in [("whole-chat-a", &[][..]), ("whole-chat-b", &["here."][..])] {
            let message_id = format!("{chat_id}-m");
            insert_chat(&db, chat_id);
            insert_answer(
                &db,
                chat_id,
                &message_id,
                "It ends here.",
                Some(r#"{"incomplete":"dropped","route":"whole_book"}"#),
            );
            start(&db, draft_start(&message_id, chat_id, AnswerKind::Continue));
            let request_id = format!("{chat_id}-request");
            let answer = launched(&db, chat_id, &request_id, None, Some(&message_id));
            let seen = follow(&app, &request_id);
            stream(&handle, &db, &answer, deltas);
            settle(&handle, &db, &answer, Ok(()));

            let (content, metadata) = message(&db, &message_id).unwrap();
            assert_eq!(content, "It ends here.");
            assert_eq!(incomplete_of(metadata.as_deref()), None, "{chat_id}");
            assert_eq!(parse_metadata(metadata.as_deref())["route"], "whole_book");
            assert!(draft(&db, &message_id).is_none());
            let events = seen.lock().unwrap().clone();
            let last = events.last().unwrap();
            assert_eq!(last["answer"]["outcome"], "finished");
            assert_eq!(last["answer"]["messageId"], Value::String(message_id.clone()));
        }
        let events = queued(&db);
        assert_eq!(events.len(), 2);
        for event in &events {
            let EventBody::ChatMessageReplace(payload) = event else {
                panic!("the mark goes with a replace");
            };
            crate::sync::validation::validate_chat_message_replace_payload(payload)
                .expect("a peer must accept the replace this device publishes");
        }
    }

    #[test]
    fn an_answer_too_long_for_peers_keeps_what_fits_and_says_so() {
        let app = tauri::test::mock_app();
        let (_dir, db) = setup();
        let sync = writer();
        app.manage(writer());
        let handle = app.handle().clone();
        let limit = crate::sync::validation::MAX_CHAT_MESSAGE_BYTES;
        // Three bytes a character, so the limit falls inside one.
        let kept = "长".repeat(limit / 3);
        assert_ne!(limit % 3, 0);

        // A new answer.
        insert_chat(&db, "long-chat");
        let answer = launched(&db, "long-chat", "long-request", None, None);
        let seen = follow(&app, "long-request");
        let written = "长".repeat(limit / 3 + 100);
        stream(&handle, &db, &answer, &[written.as_str()]);
        settle(&handle, &db, &answer, Ok(()));
        let events = seen.lock().unwrap().clone();
        let last = events.last().unwrap();
        assert_eq!(last["answer"]["outcome"], "too_long");
        assert_eq!(last["answer"]["content"], Value::String(kept.clone()));
        let message_id = last["answer"]["messageId"].as_str().unwrap().to_string();
        let (content, metadata) = message(&db, &message_id).unwrap();
        assert_eq!(content, kept);
        assert_eq!(incomplete_of(metadata.as_deref()).as_deref(), Some("too_long"));
        assert!(draft(&db, &message_id).is_none(), "there is nothing to continue");

        // A continuation: the text it continues stays whole.
        insert_chat(&db, "long-chat-2");
        let base = "a".repeat(limit - 10);
        insert_answer(&db, "long-chat-2", "long-m2", &base, Some(r#"{"incomplete":"dropped"}"#));
        start(&db, draft_start("long-m2", "long-chat-2", AnswerKind::Continue));
        let answer = launched(&db, "long-chat-2", "long-request-2", None, Some("long-m2"));
        stream(&handle, &db, &answer, &[&"b".repeat(100)]);
        settle(&handle, &db, &answer, Err(AppError::Other("AI_STREAM_FAILED".to_string())));
        let (content, metadata) = message(&db, "long-m2").unwrap();
        assert_eq!(content, format!("{base}{}", "b".repeat(10)));
        assert_eq!(incomplete_of(metadata.as_deref()).as_deref(), Some("too_long"));
        assert!(draft(&db, "long-m2").is_none());

        // An answer the app quit on.
        insert_chat(&db, "long-chat-3");
        start(&db, draft_start("long-m3", "long-chat-3", AnswerKind::New));
        write_draft_progress(&db, "long-m3", "req-long-m3", &written, "").unwrap();
        settle_interrupted_answers(&db, &sync).unwrap();
        let (content, metadata) = message(&db, "long-m3").unwrap();
        assert_eq!(content, kept);
        assert_eq!(incomplete_of(metadata.as_deref()).as_deref(), Some("too_long"));
        assert!(draft(&db, "long-m3").is_none());

        // A stopped re-answer is not stored however long it got: the old
        // answer stays.
        insert_chat(&db, "long-chat-4");
        insert_answer(&db, "long-chat-4", "long-m4", "The old answer", None);
        let answer = launched(&db, "long-chat-4", "long-request-4", Some("long-m4"), None);
        on_chunk(&handle, &db, &answer, "ai-stream-chunk-long-request-4", &chunk(&written));
        settle(&handle, &db, &answer, Err(AppError::Other("AI_REQUEST_CANCELLED".to_string())));
        assert_eq!(message(&db, "long-m4").unwrap(), ("The old answer".to_string(), None));

        let events = queued(&db);
        assert_eq!(events.len(), 3);
        let EventBody::ChatMessageReplace(payload) = &events[1] else {
            panic!("a continuation rewrites the message");
        };
        crate::sync::validation::validate_chat_message_replace_payload(payload)
            .expect("a peer must accept the replace this device publishes");
    }

    #[test]
    fn stop_before_the_stream_starts_ends_the_answer_at_once() {
        let app = tauri::test::mock_app();
        let (_dir, db) = setup();
        insert_chat(&db, "stop-chat");
        let slot = begin(&db, "stop-chat", "stop-request", None, None).unwrap();
        let seen = Arc::new(Mutex::new(Vec::<Value>::new()));
        let sink = Arc::clone(&seen);
        app.listen_any("ai-stream-chunk-stop-request", move |event| {
            sink.lock()
                .unwrap()
                .push(serde_json::from_str(event.payload()).unwrap());
        });
        let answer = find_by_request("stop-request").unwrap();
        halt(app.handle(), &answer, Halt::Stop);
        assert!(answer_snapshot(&db, "stop-chat").unwrap().is_none());
        let events = seen.lock().unwrap().clone();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0]["answer"]["outcome"], "stopped");
        assert!(lock(&slot.answer).settled);
        drop(slot);
        // The discussion is free for the next question.
        drop(begin(&db, "stop-chat", "next-request", None, None).unwrap());
    }

    // ---- F2: a broken answer waits for its service and carries on ----

    enum End {
        Finish,
        Fail(AppError),
        /// Never ends by itself: only a cut gives it up.
        Hang,
        /// Finishes once the test lets it.
        FinishWhen(Arc<tokio::sync::Notify>),
    }

    struct Step {
        chunks: Vec<AiStreamChunk>,
        end: End,
    }

    fn step(deltas: &[&str], end: End) -> Step {
        Step {
            chunks: deltas.iter().map(|delta| chunk(delta)).collect(),
            end,
        }
    }

    fn thinking(reasoning: &str) -> AiStreamChunk {
        AiStreamChunk {
            reasoning_delta: Some(reasoning.to_string()),
            ..chunk("")
        }
    }

    /// The router's word for a request that never reached its service.
    fn unreachable() -> AppError {
        crate::ai::router::unreachable_error(None)
    }

    /// A route that ended because the stream broke part-way.
    fn broke() -> AppError {
        AppError::Ai(r#"AI_ROUTE_FAILED {"kind":"interrupted","services":[]}"#.to_string())
    }

    #[derive(Default)]
    struct ScriptLog {
        sent: Vec<Vec<ChatMessage>>,
        retries: Vec<AiRetryMode>,
        caches: Vec<bool>,
        looks: usize,
        abandoned: usize,
        /// The stored draft's text each time the service was looked at.
        drafts: Vec<Option<String>>,
    }

    /// Attempts and looks at the service, played from a script.
    struct Script {
        app: AppHandle<tauri::test::MockRuntime>,
        db: Db,
        answer: SharedAnswer,
        steps: std::collections::VecDeque<Step>,
        looks: std::collections::VecDeque<bool>,
        /// The service the next attempt goes to, as the route names it.
        service: Option<ServiceFailure>,
        log: Arc<Mutex<ScriptLog>>,
    }

    impl Script {
        fn new(
            app: &tauri::App<tauri::test::MockRuntime>,
            db: &Db,
            answer: &SharedAnswer,
            steps: Vec<Step>,
            looks: &[bool],
        ) -> (Self, Arc<Mutex<ScriptLog>>) {
            let log = Arc::new(Mutex::new(ScriptLog::default()));
            (
                Script {
                    app: app.handle().clone(),
                    db: db.clone(),
                    answer: Arc::clone(answer),
                    steps: steps.into(),
                    looks: looks.iter().copied().collect(),
                    service: None,
                    log: Arc::clone(&log),
                },
                log,
            )
        }
    }

    impl Transport for Script {
        fn attempt(
            &mut self,
            messages: Vec<ChatMessage>,
            retry: AiRetryMode,
            cache_last_message: bool,
        ) -> BoxFuture<'_, AppResult<()>> {
            {
                let mut log = self.log.lock().unwrap();
                log.sent.push(messages);
                log.retries.push(retry);
                log.caches.push(cache_last_message);
            }
            let step = self.steps.pop_front().expect("an attempt the script did not plan");
            let public = format!("ai-stream-chunk-{}", lock(&self.answer).request_id);
            for chunk in &step.chunks {
                on_chunk(&self.app, &self.db, &self.answer, &public, chunk);
            }
            Box::pin(async move {
                match step.end {
                    End::Finish => {
                        let done = AiStreamChunk {
                            done: true,
                            ..chunk("")
                        };
                        on_chunk(&self.app, &self.db, &self.answer, &public, &done);
                        Ok(())
                    }
                    End::Fail(error) => Err(error),
                    End::Hang => std::future::pending().await,
                    End::FinishWhen(gate) => {
                        gate.notified().await;
                        let done = AiStreamChunk {
                            done: true,
                            ..chunk("")
                        };
                        on_chunk(&self.app, &self.db, &self.answer, &public, &done);
                        Ok(())
                    }
                }
            })
        }

        fn abandon(&mut self) {
            self.log.lock().unwrap().abandoned += 1;
        }

        fn next_service(&self) -> Option<ServiceFailure> {
            self.service.clone()
        }

        fn reachable(&mut self, _service: Option<ServiceFailure>) -> BoxFuture<'_, bool> {
            let message_id = lock(&self.answer).message_id.clone();
            {
                let mut log = self.log.lock().unwrap();
                log.looks += 1;
                log.drafts
                    .push(draft(&self.db, &message_id).map(|(_, content, _)| content));
            }
            let reachable = self.looks.pop_front().unwrap_or(false);
            Box::pin(async move { reachable })
        }
    }

    const QUICK: ResumePolicy = ResumePolicy {
        first_wait: Duration::from_millis(1),
        max_wait: Duration::from_millis(4),
        max_failures: 3,
    };

    fn question() -> Vec<ChatMessage> {
        vec![ChatMessage {
            role: "user".to_string(),
            content: "Why?".to_string(),
        }]
    }

    /// Runs the loop to its end on `script`, then settles the answer as
    /// `launch` does.
    fn write_and_settle(
        app: &tauri::App<tauri::test::MockRuntime>,
        db: &Db,
        answer: &SharedAnswer,
        mut script: Script,
        policy: ResumePolicy,
    ) -> AppResult<()> {
        let handle = app.handle().clone();
        let result = tauri::async_runtime::block_on(write_answer(
            &handle,
            db,
            answer,
            &question(),
            AiRetryMode::Automatic,
            false,
            &mut script,
            policy,
        ));
        let kept = result.as_ref().map(|_| ()).map_err(|error| AppError::Ai(error.to_string()));
        settle(&handle, db, answer, result);
        kept
    }

    fn states(events: &[Value]) -> Vec<String> {
        events
            .iter()
            .map(|event| {
                if event["done"] == Value::Bool(true) {
                    format!("done:{}", event["answer"]["outcome"].as_str().unwrap_or(""))
                } else if let Some(state) = event["state"].as_str() {
                    state.to_string()
                } else {
                    format!("text:{}", event["delta"].as_str().unwrap_or(""))
                }
            })
            .collect()
    }

    #[test]
    fn a_lost_network_is_waited_for_and_the_answer_carries_on_without_repeating() {
        let app = tauri::test::mock_app();
        let (_dir, db) = setup();
        app.manage(writer());
        insert_chat(&db, "net-chat");
        let answer = launched(&db, "net-chat", "net-request", None, None);
        start(&db, DraftStart {
            request_id: "net-request".to_string(),
            ..draft_start(&lock(&answer).message_id.clone(), "net-chat", AnswerKind::New)
        });
        let seen = follow(&app, "net-request");
        let (script, log) = Script::new(
            &app,
            &db,
            &answer,
            vec![
                step(&["The first half "], End::Fail(unreachable())),
                // Asked to carry on, the model starts over: the repeat is cut.
                step(&["The first half and the rest."], End::Finish),
            ],
            // Not reachable after the cut, nor at the first look; then back.
            &[false, false, true],
        );
        assert!(queued(&db).is_empty());

        write_and_settle(&app, &db, &answer, script, QUICK).unwrap();

        let events = seen.lock().unwrap().clone();
        assert_eq!(
            states(&events),
            ["text:The first half ", "waiting", "writing", "text:and the rest.", "done:finished"]
        );
        let seqs: Vec<u64> = events.iter().map(|event| event["seq"].as_u64().unwrap()).collect();
        assert_eq!(seqs, [1, 2, 3, 4, 5]);
        let waiting = events[1]["failure"].as_str().unwrap();
        assert!(waiting.starts_with("AI_ROUTE_FAILED"), "{waiting}");
        assert!(waiting.contains(r#""kind":"network""#), "{waiting}");

        let message_id = events[4]["answer"]["messageId"].as_str().unwrap().to_string();
        let (content, metadata) = message(&db, &message_id).unwrap();
        assert_eq!(content, "The first half and the rest.");
        assert_eq!(incomplete_of(metadata.as_deref()), None);
        assert!(events[4]["answer"].get("reason").is_none());
        assert_eq!(queued(&db).len(), 1, "one sync event, when the answer is whole");

        let log = log.lock().unwrap();
        assert_eq!(log.retries, [AiRetryMode::Automatic, AiRetryMode::Manual]);
        assert_eq!(log.caches, [false, true]);
        let carried = log.sent[1].last().unwrap();
        assert_eq!(carried.role, ASSISTANT_PREFIX);
        assert_eq!(carried.content, "The first half ");
        assert_eq!(log.sent[1].len(), 2, "the question, then the text so far");
        assert_eq!(log.sent[1][0].content, question()[0].content);
        // Stored as soon as it began to wait: a quit then loses nothing.
        assert_eq!(log.drafts[1].as_deref(), Some("The first half "));
    }

    #[test]
    fn a_service_that_ends_the_stream_is_asked_once_more_then_the_answer_says_why() {
        let app = tauri::test::mock_app();
        let (_dir, db) = setup();
        app.manage(writer());
        insert_chat(&db, "cut-chat");
        let answer = launched(&db, "cut-chat", "cut-request", None, None);
        let seen = follow(&app, "cut-request");
        let (script, log) = Script::new(
            &app,
            &db,
            &answer,
            vec![step(&["Half "], End::Fail(broke())), step(&[], End::Fail(broke()))],
            &[true, true],
        );

        assert!(write_and_settle(&app, &db, &answer, script, QUICK).is_err());

        let log = log.lock().unwrap();
        assert_eq!(log.sent.len(), 2, "asked once more, then no more");
        // Looked at after each cut: reachable both times, so never a wait.
        assert_eq!(log.looks, 2);
        let events = seen.lock().unwrap().clone();
        assert_eq!(states(&events), ["text:Half ", "done:dropped"], "no wait: the network was fine");
        let last = events.last().unwrap();
        let reason = last["answer"]["reason"].as_str().unwrap();
        assert!(reason.contains(r#""kind":"interrupted""#), "{reason}");
        let message_id = last["answer"]["messageId"].as_str().unwrap().to_string();
        let (content, metadata) = message(&db, &message_id).unwrap();
        assert_eq!(content, "Half ");
        assert_eq!(incomplete_of(metadata.as_deref()).as_deref(), Some("dropped"));
        assert!(!metadata.unwrap_or_default().contains("AI_ROUTE_FAILED"), "the reason is not stored");
    }

    #[test]
    fn three_attempts_that_write_nothing_stop_it_and_new_text_starts_the_count_again() {
        let app = tauri::test::mock_app();
        let (_dir, db) = setup();
        app.manage(writer());
        insert_chat(&db, "count-chat");
        let answer = launched(&db, "count-chat", "count-request", None, None);
        let seen = follow(&app, "count-request");
        let (script, log) = Script::new(
            &app,
            &db,
            &answer,
            vec![
                step(&["a"], End::Fail(unreachable())),
                step(&[], End::Fail(unreachable())),
                step(&["b"], End::Fail(unreachable())),
                step(&[], End::Fail(unreachable())),
                step(&[], End::Fail(unreachable())),
                step(&[], End::Fail(unreachable())),
            ],
            // Each failure: not reachable, then back at the next look.
            &[false, true, false, true, false, true, false, true, false, true],
        );

        assert!(write_and_settle(&app, &db, &answer, script, QUICK).is_err());

        // "b" came after one attempt that wrote nothing; three more in a row
        // after it end the answer.
        assert_eq!(log.lock().unwrap().sent.len(), 6);
        let events = seen.lock().unwrap().clone();
        let last = events.last().unwrap();
        assert_eq!(last["answer"]["outcome"], "dropped");
        assert_eq!(last["answer"]["content"], "ab");
        assert!(last["answer"]["reason"].as_str().unwrap().contains("network"));
    }

    #[test]
    fn stop_or_delete_while_waiting_ends_the_wait_at_once() {
        for (chat_id, how) in [("wait-stop-chat", Halt::Stop), ("wait-delete-chat", Halt::Discard)] {
            let app = tauri::test::mock_app();
            let (_dir, db) = setup();
            app.manage(writer());
            insert_chat(&db, chat_id);
            let request_id = format!("{chat_id}-request");
            let answer = launched(&db, chat_id, &request_id, None, None);
            let seen = follow(&app, &request_id);
            let (mut script, _log) = Script::new(
                &app,
                &db,
                &answer,
                vec![step(&["Kept "], End::Fail(unreachable()))],
                &[],
            );
            let task = {
                let (handle, db, answer) = (app.handle().clone(), db.clone(), Arc::clone(&answer));
                let slow = ResumePolicy {
                    first_wait: Duration::from_secs(60),
                    ..QUICK
                };
                tauri::async_runtime::spawn(async move {
                    write_answer(
                        &handle,
                        &db,
                        &answer,
                        &question(),
                        AiRetryMode::Automatic,
                        false,
                        &mut script,
                        slow,
                    )
                    .await
                })
            };
            while lock(&answer).waiting.is_none() {
                std::thread::sleep(Duration::from_millis(1));
            }
            let look = answer_snapshot(&db, chat_id).unwrap().unwrap();
            assert!(look.writing);
            assert_eq!(look.content, "Kept ");
            assert!(look.waiting.as_deref().unwrap().contains("network"));
            match how {
                Halt::Stop => halt(app.handle(), &answer, Halt::Stop),
                Halt::Discard => discard_chat_answers(&[chat_id.to_string()]),
            }
            // A minute's wait, ended by the stop.
            let result = tauri::async_runtime::block_on(task).unwrap();
            assert!(result.as_ref().is_err_and(|error| error.to_string().contains("AI_REQUEST_CANCELLED")));
            settle(app.handle(), &db, &answer, result);
            let events = seen.lock().unwrap().clone();
            let last = events.last().unwrap();
            match how {
                Halt::Stop => {
                    assert_eq!(last["answer"]["outcome"], "stopped");
                    let message_id = last["answer"]["messageId"].as_str().unwrap().to_string();
                    assert_eq!(message(&db, &message_id).unwrap().0, "Kept ");
                }
                Halt::Discard => {
                    assert_eq!(last["answer"]["outcome"], "discarded");
                    assert!(queued(&db).is_empty());
                }
            }
        }
    }

    #[test]
    fn going_offline_gives_up_the_attempt_in_flight_and_coming_back_carries_on() {
        let app = tauri::test::mock_app();
        let (_dir, db) = setup();
        app.manage(writer());
        insert_chat(&db, "offline-chat");
        let answer = launched(&db, "offline-chat", "offline-request", None, None);
        let seen = follow(&app, "offline-request");
        let (mut script, log) = Script::new(
            &app,
            &db,
            &answer,
            vec![step(&["Before "], End::Hang), step(&["after."], End::Finish)],
            &[true],
        );
        let task = {
            let (handle, db, answer) = (app.handle().clone(), db.clone(), Arc::clone(&answer));
            // Only the network coming back can end this wait in time.
            let slow = ResumePolicy {
                first_wait: Duration::from_secs(60),
                ..QUICK
            };
            tauri::async_runtime::spawn(async move {
                write_answer(
                    &handle,
                    &db,
                    &answer,
                    &question(),
                    AiRetryMode::Automatic,
                    false,
                    &mut script,
                    slow,
                )
                .await
            })
        };
        while lock(&answer).written.is_empty() {
            std::thread::sleep(Duration::from_millis(1));
        }
        let signals = Arc::clone(&lock(&answer).signals);
        signals.cut.notify_waiters();
        while lock(&answer).waiting.is_none() {
            std::thread::sleep(Duration::from_millis(1));
        }
        assert_eq!(log.lock().unwrap().looks, 0, "gone offline: no look before waiting");
        signals.wake.notify_one();
        let result = tauri::async_runtime::block_on(task).unwrap();
        assert!(result.is_ok());
        settle(app.handle(), &db, &answer, result);

        assert_eq!(log.lock().unwrap().abandoned, 1);
        let events = seen.lock().unwrap().clone();
        assert_eq!(
            states(&events),
            ["text:Before ", "waiting", "writing", "text:after.", "done:finished"]
        );
        assert_eq!(events.last().unwrap()["answer"]["content"], "Before after.");
    }

    #[test]
    fn going_offline_leaves_a_model_on_the_local_network_alone() {
        let app = tauri::test::mock_app();
        let (_dir, db) = setup();
        app.manage(writer());
        insert_chat(&db, "local-chat");
        let answer = launched(&db, "local-chat", "local-request", None, None);
        let seen = follow(&app, "local-request");
        let gate = Arc::new(tokio::sync::Notify::new());
        let (mut script, log) = Script::new(
            &app,
            &db,
            &answer,
            vec![step(&["Whole."], End::FinishWhen(Arc::clone(&gate)))],
            &[],
        );
        script.service = Some(ServiceFailure {
            profile_id: "lan".to_string(),
            label: "LAN".to_string(),
            provider: "custom".to_string(),
            model: "m".to_string(),
            site: Some("http://192.168.1.20:11434".to_string()),
            kind: "network".to_string(),
            status: None,
            retry_at: None,
        });
        let task = {
            let (handle, db, answer) = (app.handle().clone(), db.clone(), Arc::clone(&answer));
            tauri::async_runtime::spawn(async move {
                write_answer(
                    &handle,
                    &db,
                    &answer,
                    &question(),
                    AiRetryMode::Automatic,
                    false,
                    &mut script,
                    QUICK,
                )
                .await
            })
        };
        while lock(&answer).written.is_empty() {
            std::thread::sleep(Duration::from_millis(1));
        }
        let signals = Arc::clone(&lock(&answer).signals);
        signals.cut.notify_waiters();
        std::thread::sleep(Duration::from_millis(50));
        assert!(lock(&answer).waiting.is_none(), "still writing, not waiting");
        assert_eq!(log.lock().unwrap().abandoned, 0);
        gate.notify_one();
        let result = tauri::async_runtime::block_on(task).unwrap();
        assert!(result.is_ok());
        settle(app.handle(), &db, &answer, result);

        assert_eq!(log.lock().unwrap().sent.len(), 1);
        let events = seen.lock().unwrap().clone();
        assert_eq!(states(&events), ["text:Whole.", "done:finished"]);
        assert_eq!(events.last().unwrap()["answer"]["content"], "Whole.");
    }

    #[test]
    fn what_a_failed_attempt_held_back_is_dropped_and_reasoning_runs_on() {
        let app = tauri::test::mock_app();
        let (_dir, db) = setup();
        app.manage(writer());
        insert_chat(&db, "held-chat");
        let answer = launched(&db, "held-chat", "held-request", None, None);
        let seen = follow(&app, "held-request");
        let (script, _log) = Script::new(
            &app,
            &db,
            &answer,
            vec![
                Step {
                    chunks: vec![thinking("first thought"), chunk("Say hello world")],
                    end: End::Fail(unreachable()),
                },
                // Half of a repeat, then the stream breaks again.
                Step {
                    chunks: vec![thinking("second thought"), chunk("hello wor")],
                    end: End::Fail(broke()),
                },
            ],
            &[true, true],
        );

        assert!(write_and_settle(&app, &db, &answer, script, QUICK).is_err());

        let events = seen.lock().unwrap().clone();
        let last = events.last().unwrap();
        assert_eq!(last["answer"]["content"], "Say hello world");
        let metadata = last["answer"]["metadata"].as_str().unwrap();
        assert_eq!(
            parse_metadata(Some(metadata))["reasoning"],
            "first thought\n\nsecond thought"
        );
    }

    #[test]
    fn a_failure_that_is_not_a_broken_connection_ends_the_answer_at_once() {
        let app = tauri::test::mock_app();
        let (_dir, db) = setup();
        app.manage(writer());
        insert_chat(&db, "quota-chat");
        let answer = launched(&db, "quota-chat", "quota-request", None, None);
        let seen = follow(&app, "quota-request");
        let quota =
            AppError::Ai(r#"AI_ROUTE_FAILED {"kind":"quota","services":[]}"#.to_string());
        let (script, log) =
            Script::new(&app, &db, &answer, vec![step(&["x"], End::Fail(quota))], &[]);

        assert!(write_and_settle(&app, &db, &answer, script, QUICK).is_err());

        assert_eq!(log.lock().unwrap().sent.len(), 1);
        assert_eq!(log.lock().unwrap().looks, 0);
        let events = seen.lock().unwrap().clone();
        let last = events.last().unwrap();
        assert_eq!(last["answer"]["outcome"], "dropped");
        assert!(last["error"].as_str().unwrap().contains("quota"));
        assert!(last["answer"].get("reason").is_none(), "the plain cut-off row, as before");
    }

    #[test]
    fn a_continuation_that_writes_nothing_says_why() {
        let app = tauri::test::mock_app();
        let (_dir, db) = setup();
        app.manage(writer());
        insert_chat(&db, "again-chat");
        insert_answer(&db, "again-chat", "again-m", "Half", Some(r#"{"incomplete":"dropped"}"#));
        start(&db, draft_start("again-m", "again-chat", AnswerKind::Continue));
        let answer = launched(&db, "again-chat", "again-request", None, Some("again-m"));
        let seen = follow(&app, "again-request");
        let quota =
            AppError::Ai(r#"AI_ROUTE_FAILED {"kind":"quota","services":[]}"#.to_string());
        settle(app.handle(), &db, &answer, Err(quota));

        let events = seen.lock().unwrap().clone();
        let last = events.last().unwrap();
        assert!(last["answer"]["messageId"].is_null(), "nothing new to store");
        assert!(last["answer"]["reason"].as_str().unwrap().contains("quota"));
        assert_eq!(message(&db, "again-m").unwrap().0, "Half");
    }
}
