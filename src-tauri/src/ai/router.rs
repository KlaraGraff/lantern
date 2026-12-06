//! Provider-neutral AI request routing and API credential failover.
//!
//! Secret values never leave the Rust backend. Profile metadata stores only a
//! local secret reference, masked suffix, priority, and health state.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::future::Future;
use std::pin::Pin;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex, OnceLock,
};
use std::time::{Duration, Instant};

use futures::StreamExt;
use rusqlite::{params, OptionalExtension};
use tauri::{AppHandle, Emitter, Runtime};
use tokio::sync::{watch, Mutex as AsyncMutex};

use crate::commands::ai::ChatMessage;
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::secrets::Secrets;
use crate::time::now_ms;

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct AiProfileView {
    pub id: String,
    pub label: String,
    pub provider: String,
    pub auth_mode: String,
    pub base_url: Option<String>,
    pub api_mode: String,
    pub model: String,
    pub temperature: f64,
    /// `None` means "send no reasoning parameter", which is not the same as the
    /// literal value `none` (an explicit "do not think" some providers accept).
    pub reasoning_effort: Option<String>,
    /// Off keeps the effort on the chat path only; on extends it to the short
    /// utility completions that share this profile.
    pub reasoning_effort_all_features: bool,
    pub keep_alive: Option<String>,
    pub enabled: bool,
    pub priority: i64,
    pub state: String,
    pub cooldown_until: Option<i64>,
    pub last_error_kind: Option<String>,
    pub last_used_at: Option<i64>,
    pub last_latency_ms: Option<i64>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct AiCredentialView {
    pub id: String,
    pub profile_id: String,
    pub label: String,
    pub masked_suffix: String,
    pub enabled: bool,
    pub priority: i64,
    pub state: String,
    pub cooldown_until: Option<i64>,
    pub last_error_kind: Option<String>,
    pub last_used_at: Option<i64>,
    /// The key itself is in this device's `secrets.db`. A row without it came
    /// from somewhere the key did not (a restored library, a delete that
    /// stopped halfway): the service has a key, just not here. Filled by
    /// `list_credentials_here`; every other path reads a row it just wrote.
    #[serde(default = "key_assumed_here")]
    pub on_this_device: bool,
}

fn key_assumed_here() -> bool {
    true
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct AiConnectionTestResult {
    pub success: bool,
    pub profile_id: String,
    pub provider: String,
    pub model: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub credential_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub first_response_ms: Option<u64>,
    pub total_ms: u64,
    pub tested_at: i64,
    pub attempt_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_kind: Option<String>,
    pub attempts: Vec<AiConnectionTestAttempt>,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct AiConnectionTestAttempt {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub credential_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub credential_label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_detail: Option<String>,
    pub latency_ms: u64,
    pub request_sent: bool,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct AiCompletion {
    pub text: String,
    pub profile_id: String,
    pub provider: String,
    pub model: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub first_token_ms: Option<u64>,
    pub total_ms: u64,
}

#[derive(Debug, Clone)]
struct AiProfile {
    view: AiProfileView,
}

#[derive(Debug, Clone)]
struct AiCredential {
    view: AiCredentialView,
    secret_ref: String,
}

/// How many context-line requests the batch keeps open. The per-service
/// throttle (`rate_limit`) decides how many of them are actually sent; this
/// only has to be enough to fill the most it would ever allow. A local model
/// gets one: it is the reader's own machine doing the work.
pub fn index_context_concurrency(db: &Db) -> usize {
    if profiles(db, true)
        .is_ok_and(|items| items.iter().any(|profile| uses_local_model(&profile.view)))
    {
        1
    } else {
        crate::ai::rate_limit::MAX_LIMIT
    }
}

fn uses_local_model(profile: &AiProfileView) -> bool {
    if is_keyless_local_provider(&profile.provider) {
        return true;
    }
    let Some(address) = profile.base_url.as_deref() else {
        return false;
    };
    is_local_endpoint(address)
}

fn is_local_endpoint(address: &str) -> bool {
    let authority = address
        .split_once("://")
        .map(|(_, rest)| rest.split('/').next().unwrap_or_default())
        .unwrap_or_default()
        .to_ascii_lowercase();
    ["localhost", "127.0.0.1", "[::1]"]
        .iter()
        .any(|host| authority == *host || authority.starts_with(&format!("{host}:")))
}

fn is_index_request(feature: &str) -> bool {
    matches!(
        feature,
        "grounding_context" | "book_summary" | "person_aliases"
    )
}

/// A slot on the embedding service's throttle; local endpoints need none.
pub(crate) async fn acquire_embedding_slot(
    endpoint: &str,
    model: &str,
    api_key: Option<&str>,
    index: bool,
) -> AppResult<Option<crate::ai::rate_limit::Permit>> {
    if is_local_endpoint(endpoint) {
        return Ok(None);
    }
    let (_sender, mut cancel) = watch::channel(false);
    let key = crate::ai::rate_limit::service_key(endpoint, api_key.unwrap_or_default(), model);
    crate::ai::rate_limit::acquire(None, &key, index, &mut cancel)
        .await
        .map(Some)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WireProtocol {
    ChatCompletions,
    Responses,
}

fn protocol_cache() -> &'static Mutex<HashMap<String, WireProtocol>> {
    static CACHE: OnceLock<Mutex<HashMap<String, WireProtocol>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn protocol_locks() -> &'static Mutex<HashMap<String, Arc<AsyncMutex<()>>>> {
    static LOCKS: OnceLock<Mutex<HashMap<String, Arc<AsyncMutex<()>>>>> = OnceLock::new();
    LOCKS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn protocol_cache_key(profile: &AiProfile, base_url: &str) -> String {
    format!(
        "{}|{}|{}|{}",
        profile.view.id, base_url, profile.view.model, profile.view.api_mode
    )
}

fn is_protocol_incompatible(error: &AppError) -> bool {
    error.to_string().contains("AI_PROTOCOL_INCOMPATIBLE")
}

type NormalizedProfileConfig = (
    String,
    String,
    String,
    Option<String>,
    String,
    String,
    f64,
    Option<String>,
);

/// Why one attempt failed, in the terms the reader acts on.
///
/// The names travel: they are written to `last_error_kind`, returned by the
/// connection test, and sent to the webview inside `AI_ROUTE_FAILED`, where
/// `src/utils/aiFailure.ts` turns each into one sentence and the thing to do
/// about it. A new kind needs a line there too.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AiErrorKind {
    Cancelled,
    CredentialInvalid,
    Auth,
    Permission,
    /// The provider does not serve the reader's country or region (OpenAI's
    /// `unsupported_country_region_territory`). A 403 like `Permission`, and
    /// handled like it, but the fix is a different service, not a new key.
    Region,
    RateLimit,
    /// Still rate limited after the route has slowed all the way down: the
    /// account has most likely reached a usage or spending limit that never
    /// says when it lifts. Produced by the throttle in `rate_limit.rs`.
    StillBusy,
    Quota,
    /// The service has no model by the configured name: misspelt, retired, or
    /// not offered on the reader's plan or relay group.
    ModelNotFound,
    Timeout,
    Network,
    /// The answer stopped part-way: the connection dropped, or the stream
    /// ended without the provider saying it was finished.
    Interrupted,
    Provider5xx,
    Protocol,
    Request,
    /// More text than the model reads at once. Request-shaped, so it stops
    /// the route like `Request`; told apart so the reader hears why.
    ContextTooLong,
    /// The provider's content filter refused this request.
    Policy,
    NotConfigured,
}

impl AiErrorKind {
    fn as_str(self) -> &'static str {
        match self {
            Self::Cancelled => "cancelled",
            Self::CredentialInvalid => "credential_invalid",
            Self::Auth => "auth",
            Self::Permission => "permission",
            Self::Region => "region",
            Self::RateLimit => "rate_limit",
            Self::StillBusy => "still_busy",
            Self::Quota => "quota",
            Self::ModelNotFound => "model_not_found",
            Self::Timeout => "timeout",
            Self::Network => "network",
            Self::Interrupted => "interrupted",
            Self::Provider5xx => "provider_5xx",
            Self::Protocol => "protocol",
            Self::Request => "request",
            Self::ContextTooLong => "context_too_long",
            Self::Policy => "policy",
            Self::NotConfigured => "not_configured",
        }
    }

    /// Whether the next key, and then the next model, may take the request.
    ///
    /// A missing model is worth the next model: a second service is exactly
    /// what serves a name the first one does not have. An interrupted stream
    /// moves on only while nothing of it has reached the reader, which
    /// `may_continue_after` decides; before this kind existed it was `Network`
    /// and moved on the same way.
    fn retryable(self) -> bool {
        matches!(
            self,
            Self::CredentialInvalid
                | Self::Auth
                | Self::Permission
                | Self::Region
                | Self::RateLimit
                | Self::StillBusy
                | Self::Quota
                | Self::ModelNotFound
                | Self::Network
                | Self::Interrupted
                | Self::Provider5xx
        )
    }

    fn from_str(value: &str) -> Option<Self> {
        Some(match value {
            "cancelled" => Self::Cancelled,
            // `key_missing` is a route-failure word, not a kind of its own: a
            // key the keychain no longer holds is handled as an invalid one.
            "credential_invalid" | "key_missing" => Self::CredentialInvalid,
            "auth" => Self::Auth,
            "permission" => Self::Permission,
            "region" => Self::Region,
            "rate_limit" => Self::RateLimit,
            "still_busy" => Self::StillBusy,
            "quota" => Self::Quota,
            "model_not_found" => Self::ModelNotFound,
            "timeout" => Self::Timeout,
            "network" => Self::Network,
            "interrupted" => Self::Interrupted,
            "provider_5xx" => Self::Provider5xx,
            "protocol" => Self::Protocol,
            "request" => Self::Request,
            "context_too_long" => Self::ContextTooLong,
            "policy" => Self::Policy,
            "not_configured" => Self::NotConfigured,
            _ => return None,
        })
    }
}

/// Marks an error that ended a routed request after at least one service was
/// tried. JSON follows the marker: `kind`, the reason that ended the request,
/// and `services`, one entry per service tried, in route order:
///
/// `AI_ROUTE_FAILED {"kind":"quota","services":[{"profileId":…,"label":…,
/// "provider":…,"model":…,"site":"https://api.example.com","kind":"quota",
/// "status":403,"retryAt":…}]}`
///
/// The webview reads it in `src/utils/aiFailure.ts`; the background commands
/// read the kind through [`route_failure_kind`]. Nothing in it is the provider's own
/// text: the kinds are this file's words, and `site` is only the scheme and
/// host of the service's address, so no path, query or userinfo can carry a
/// credential into a message the reader may keep.
pub const ROUTE_FAILED: &str = "AI_ROUTE_FAILED";

/// One service's part in a request that no service answered.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ServiceFailure {
    pub profile_id: String,
    pub label: String,
    pub provider: String,
    pub model: String,
    pub site: Option<String>,
    pub kind: String,
    pub status: Option<u16>,
    /// When the route will try this service again by itself, if it rests.
    pub retry_at: Option<i64>,
}

#[derive(Debug, serde::Serialize, serde::Deserialize)]
struct RouteFailure {
    kind: String,
    services: Vec<ServiceFailure>,
}

/// The services a request tried before it failed, kept as the route goes so
/// the failure can name each of them.
#[derive(Default)]
struct RouteFailures(Vec<ServiceFailure>);

impl RouteFailures {
    /// Record one failed attempt. A service tried with several keys keeps the
    /// last key's reason, the same one its health row ends up with.
    fn record(&mut self, profile: &AiProfileView, kind: &str, status: Option<u16>, retry_at: Option<i64>) {
        let failure = ServiceFailure {
            profile_id: profile.id.clone(),
            label: profile.label.clone(),
            provider: profile.provider.clone(),
            model: profile.model.clone(),
            site: service_site(profile),
            kind: kind.to_string(),
            status,
            retry_at,
        };
        match self
            .0
            .iter_mut()
            .find(|existing| existing.profile_id == failure.profile_id)
        {
            Some(existing) => *existing = failure,
            None => self.0.push(failure),
        }
    }

    /// The reason this request left a service, if it tried that service.
    fn kind_of(&self, profile_id: &str) -> Option<String> {
        self.0
            .iter()
            .find(|failure| failure.profile_id == profile_id)
            .map(|failure| failure.kind.clone())
    }

    fn record_error(&mut self, profile: &AiProfileView, error: &AppError, kind: AiErrorKind) {
        let retry_at = profile_health_state(Some(kind), retry_after_ms(error), now_ms())
            .and_then(|(_, until)| until);
        let status = status_code(&error.to_string().to_ascii_lowercase());
        self.record(profile, kind.as_str(), status, retry_at);
    }

    /// The error the request ends with: `error` itself when no service was
    /// reached, otherwise the route failure naming every service tried.
    fn finish(self, kind: &str, error: AppError) -> AppError {
        if self.0.is_empty() || is_cancelled(&error) {
            return error;
        }
        let failure = RouteFailure {
            kind: kind.to_string(),
            services: self.0,
        };
        match serde_json::to_string(&failure) {
            Ok(payload) => AppError::Ai(format!("{ROUTE_FAILED} {payload}")),
            Err(_) => error,
        }
    }
}

/// The scheme and host the reader's service lives at, for the failure message
/// to offer its home page and to tell a local model from a remote one.
fn service_site(profile: &AiProfileView) -> Option<String> {
    let base = profile
        .base_url
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .or_else(|| provider_default_base_url(&profile.provider))?;
    let url = reqwest::Url::parse(base).ok()?;
    let host = url.host_str()?;
    if !matches!(url.scheme(), "http" | "https") {
        return None;
    }
    Some(match url.port() {
        Some(port) => format!("{}://{host}:{port}", url.scheme()),
        None => format!("{}://{host}", url.scheme()),
    })
}

/// The services a route failure names, if `error` is one.
fn route_failure(error: &AppError) -> Option<RouteFailure> {
    let message = error.to_string();
    let start = message.find(ROUTE_FAILED)? + ROUTE_FAILED.len();
    serde_json::from_str(message[start..].trim()).ok()
}

/// The kind a routed request failed with, by the same words the router writes
/// to `last_error_kind`, when `error` is a route failure. For callers that
/// turn a failure into codes of their own: a route failure names the reader's
/// services and models, so its text is no evidence of anything.
pub fn route_failure_kind(error: &AppError) -> Option<&'static str> {
    route_failure(error)
        .and_then(|failure| AiErrorKind::from_str(&failure.kind))
        .map(AiErrorKind::as_str)
}

/// Whether `error` is a broken connection rather than an answer from the
/// service: never connected, cut part-way, timed out, or the service failing on
/// its side. The same request may succeed once the service can be reached
/// again, so a discussion answer picks itself up after these
/// (`commands/ai/answer.rs`); anything else is a reason to stop and say so.
pub(crate) fn is_connection_failure(error: &AppError) -> bool {
    matches!(
        classify_error(error),
        AiErrorKind::Network
            | AiErrorKind::Interrupted
            | AiErrorKind::Timeout
            | AiErrorKind::Provider5xx
    )
}

/// The service the next request for `purpose` goes to when the reader asks
/// again (cooldowns set aside): the head of the route that purpose gets from
/// the reader's choices (`role_route`). Named as a failure would name it, with kind
/// `network`: a discussion answer waiting for it probes its `site` and tells
/// the reader whom it is waiting for.
pub(crate) fn next_service(db: &Db, purpose: AiRequestPurpose) -> Option<ServiceFailure> {
    let enabled = request_profiles(db, purpose, None).ok()?;
    let (route, _) = route_for_request(db, &enabled, AiRetryMode::Manual).ok()?;
    let profile = route.into_iter().next()?;
    Some(ServiceFailure {
        profile_id: profile.view.id.clone(),
        label: profile.view.label.clone(),
        provider: profile.view.provider.clone(),
        model: profile.view.model.clone(),
        site: service_site(&profile.view),
        kind: AiErrorKind::Network.as_str().to_string(),
        status: None,
        retry_at: None,
    })
}

/// The failure of a request that cannot reach `service` (or no service at
/// all), in the form the webview reads: `AI_ROUTE_FAILED` with kind `network`.
pub(crate) fn unreachable_error(service: Option<ServiceFailure>) -> AppError {
    let failure = RouteFailure {
        kind: AiErrorKind::Network.as_str().to_string(),
        services: service.into_iter().collect(),
    };
    match serde_json::to_string(&failure) {
        Ok(payload) => AppError::Ai(format!("{ROUTE_FAILED} {payload}")),
        Err(_) => AppError::Ai("AI_STREAM_INTERRUPTED: unreachable".to_string()),
    }
}

/// How long a look at a service's address may take.
const SITE_PROBE_TIMEOUT: Duration = Duration::from_secs(5);

/// Whether anything answers at `site` (a service's scheme and host, as
/// `service_site` gives it): any HTTP response counts, whatever its status,
/// except a gateway's word that what is behind it cannot be reached (502, 503,
/// 504). A local proxy (Clash and the like) answers those itself when the
/// network is gone, and so does a CDN in front of a service that is down.
/// That says nothing about the service working, only that the network reaches
/// it — which is what tells a dead network, or a service that is down, from a
/// service that ended a stream itself. No key is sent; the shared client's
/// proxy settings apply.
pub(crate) async fn site_answers(site: &str) -> bool {
    crate::ai::http_client()
        .get(site)
        .timeout(SITE_PROBE_TIMEOUT)
        .send()
        .await
        .is_ok_and(|response| !matches!(response.status().as_u16(), 502..=504))
}

/// A model on this machine or the local network, which keeps working when the
/// device goes offline: a local model server, or any service at such an
/// address. Mirrors `isLocalModelServerProvider` and `isLocalSite`
/// (`src/utils/aiFailure.ts`) — keep them in step.
pub(crate) fn is_local_service(service: &ServiceFailure) -> bool {
    is_keyless_local_provider(&service.provider)
        || service.site.as_deref().is_some_and(is_local_site)
}

fn is_local_site(site: &str) -> bool {
    let Some(host) = reqwest::Url::parse(site)
        .ok()
        .and_then(|url| url.host_str().map(str::to_ascii_lowercase))
    else {
        return false;
    };
    if host == "localhost"
        || [".localhost", ".local", ".lan"]
            .iter()
            .any(|suffix| host.ends_with(suffix))
    {
        return true;
    }
    if let Some(v6) = host.strip_prefix('[').and_then(|rest| rest.strip_suffix(']')) {
        return v6
            .parse::<std::net::Ipv6Addr>()
            .is_ok_and(|ip| ip.is_loopback());
    }
    host.parse::<std::net::Ipv4Addr>().is_ok_and(|ip| {
        ip.is_loopback() || ip.is_private() || ip.is_link_local() || ip.is_unspecified()
    })
}

/// Codes that mean this key is not a key any more. Matched on `code=` only:
/// Anthropic also sends `type=authentication_error` for a transient auth
/// failure, and marking a working key permanently invalid is worse than the
/// five-minute cooldown the `Auth` class gives it.
const CREDENTIAL_INVALID_CODES: [&str; 6] = [
    "invalid_api_key",
    "invalid_api_key_error",
    "authentication_error",
    "invalid_x_api_key",
    "api_key_revoked",
    "key_revoked",
];

const POLICY_CODES: [&str; 4] = [
    "content_policy_violation",
    "content_filter",
    "moderation_blocked",
    "safety_violation",
];

/// Codes that mean the account is out of allowance rather than going too fast.
/// Providers send them on 429 as often as on 402 — OpenAI's `insufficient_quota`
/// is a 429 — and the new-api / one-api relays most readers use send theirs as
/// a 403, so they are read before either status is. A spent quota put on a
/// one-minute rate-limit cooldown just fails again a minute later, and one read
/// as a 403 told the reader their key had no permission.
const QUOTA_CODES: [&str; 7] = [
    "insufficient_quota",
    "insufficient_user_quota",
    "pre_consume_token_quota_failed",
    "quota_exceeded",
    "credit_balance_too_low",
    "billing_hard_limit_reached",
    "billing_not_active",
];

/// A 403 that is about where the reader is, not about their key.
const REGION_CODES: [&str; 1] = ["unsupported_country_region_territory"];

/// No model by that name here. new-api sends this code with a 503 when no
/// channel serves the model, so it is read before the status.
const MODEL_NOT_FOUND_CODES: [&str; 2] = ["model_not_found", "hint=model_not_found"];

const CONTEXT_TOO_LONG_CODES: [&str; 3] = [
    "context_length_exceeded",
    "model_context_window_exceeded",
    "hint=context_too_long",
];

/// The prose fallback for providers that send no machine code at all. Narrow on
/// purpose: the old rule matched bare `insufficient`, which swallowed
/// "insufficient permissions" and sidelined a working key for an hour.
const QUOTA_PHRASES: [&str; 6] = [
    "quota",
    "insufficient credit",
    "insufficient balance",
    "insufficient funds",
    "credit balance too low",
    "out of credits",
];

/// The wire status carried in the message, if it has one.
///
/// `http_status_error` formats it as `status=NNN`, so reading the number back
/// once beats matching a substring per code — and it means a status nobody
/// listed (Anthropic's 529 `overloaded_error`, a gateway's 520) still lands
/// with the rest of its class instead of falling through to `Network`.
fn status_code(message: &str) -> Option<u16> {
    let rest = &message[message.find("status=")? + "status=".len()..];
    rest.chars()
        .take_while(|value| value.is_ascii_digit())
        .collect::<String>()
        .parse()
        .ok()
}

fn classify_error(error: &AppError) -> AiErrorKind {
    if let Some(kind) = route_failure(error).and_then(|failure| AiErrorKind::from_str(&failure.kind)) {
        return kind;
    }
    let message = error.to_string().to_ascii_lowercase();
    let status = status_code(&message);
    // `hint=` is a reason `http_status_error_from_body` read out of the
    // provider's prose and passed on as a fixed word; see `message_hint`.
    let tagged = |codes: &[&str]| {
        codes.iter().any(|code| {
            if code.starts_with("hint=") {
                return message.contains(code);
            }
            message.contains(&format!("code={code}")) || message.contains(&format!("type={code}"))
        })
    };
    if message.contains("ai_request_cancelled") {
        AiErrorKind::Cancelled
    } else if message.contains("ai_still_busy") {
        AiErrorKind::StillBusy
    } else if CREDENTIAL_INVALID_CODES
        .iter()
        .any(|code| message.contains(&format!("code={code}")))
    {
        AiErrorKind::CredentialInvalid
    } else if status == Some(401) || message.contains("unauthorized") {
        AiErrorKind::Auth
    } else if tagged(&POLICY_CODES) {
        // A policy rejection belongs to this request, not to the credential.
        // Trying every key would repeat the same rejected request.
        AiErrorKind::Policy
    } else if tagged(&QUOTA_CODES) {
        AiErrorKind::Quota
    } else if tagged(&REGION_CODES) {
        AiErrorKind::Region
    } else if status == Some(403) || message.contains("forbidden") {
        AiErrorKind::Permission
    } else if status == Some(402) {
        AiErrorKind::Quota
    } else if tagged(&MODEL_NOT_FOUND_CODES) {
        AiErrorKind::ModelNotFound
    } else if tagged(&CONTEXT_TOO_LONG_CODES) {
        AiErrorKind::ContextTooLong
    } else if status == Some(429) || message.contains("rate limit") {
        AiErrorKind::RateLimit
    } else if QUOTA_PHRASES.iter().any(|phrase| message.contains(phrase)) {
        // Read after the status codes so that a 429 whose prose happens to say
        // "quota" still cools down for a minute rather than an hour. Guessing
        // low costs one wasted attempt; guessing high sidelines a live key.
        AiErrorKind::Quota
    } else if status.is_some_and(|status| (500..600).contains(&status)) {
        AiErrorKind::Provider5xx
    } else if message.contains("ai_first_byte_timeout")
        || message.contains("ai_stream_idle_timeout")
        || message.contains("ai_total_timeout")
    {
        AiErrorKind::Timeout
    } else if message.contains("ai_stream_interrupted")
        || message.contains("ai_stream_incomplete")
    {
        // The answer was under way and stopped: the connection dropped, or the
        // stream ended without the provider saying it had finished.
        AiErrorKind::Interrupted
    } else if message.contains("ai_response_incomplete")
        || message.contains("ai_empty_response")
        || message.contains("ai_tool_call_unsupported")
        || message.contains("protocol")
    {
        AiErrorKind::Protocol
    } else if status.is_some_and(|status| (400..500).contains(&status))
        || message.contains("ai_model_list_invalid")
        || message.contains("ai_model_list_empty")
        || message.contains("ai_model_list_too_large")
    {
        // Every 4xx that identifies a key or an allowance was claimed above, so
        // what is left is the shape of the request. Retrying it under the next
        // key would send the same rejected bytes again.
        AiErrorKind::Request
    } else if message.contains("ai_not_configured")
        || message.contains("ai_no_usable_keys")
        || message.contains("ai_keys_disabled")
        || message.contains("ai_all_keys_invalid")
    {
        AiErrorKind::NotConfigured
    } else {
        AiErrorKind::Network
    }
}

fn is_cancelled(error: &AppError) -> bool {
    error.to_string().contains("AI_REQUEST_CANCELLED")
}

/// Whether a failed background request means the rest of its batch would
/// fail the same way: no allowance or balance left, a key the service
/// refuses or a region it does not serve, a model it does not have, nothing
/// configured, or a service that stays busy whatever we do.
/// Sending the remaining requests only repeats the refusal.
pub(crate) fn stops_batch(error: &AppError) -> bool {
    matches!(
        classify_error(error),
        AiErrorKind::Quota
            | AiErrorKind::CredentialInvalid
            | AiErrorKind::Auth
            | AiErrorKind::Permission
            | AiErrorKind::Region
            | AiErrorKind::ModelNotFound
            | AiErrorKind::NotConfigured
            | AiErrorKind::StillBusy
    )
}

fn sanitized_error_detail(error: &AppError, secret: Option<&str>) -> String {
    let mut detail = error
        .to_string()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if let Some(secret) = secret.filter(|value| !value.is_empty()) {
        detail = detail.replace(secret, "[redacted]");
    }
    detail.chars().take(300).collect()
}

fn cancellation_registry() -> &'static Mutex<HashMap<String, watch::Sender<bool>>> {
    static REGISTRY: OnceLock<Mutex<HashMap<String, watch::Sender<bool>>>> = OnceLock::new();
    REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Request ids cancelled while no sender was registered. A multi-step job
/// (per-section summary generation) unregisters its id for a brief window
/// between steps — `complete_with_failover` calls `finish_request` when each
/// section completes, and the next section re-registers. A Stop click landing
/// in that gap would otherwise find no sender and be dropped, so the remaining
/// sections keep generating. Recorded here and honored by the next
/// `register_request` / `request_is_cancelled`. Pruned by TTL so a cancel that
/// never gets a matching registration (e.g. a Stop that races completion)
/// can't accumulate. Request ids are UUIDs, so a stale entry can never cancel
/// an unrelated future request.
fn pending_cancellations() -> &'static Mutex<HashMap<String, i64>> {
    static PENDING: OnceLock<Mutex<HashMap<String, i64>>> = OnceLock::new();
    PENDING.get_or_init(|| Mutex::new(HashMap::new()))
}

const PENDING_CANCEL_TTL_MS: i64 = 5 * 60 * 1000;

fn record_pending_cancellation(request_id: &str) {
    if let Ok(mut pending) = pending_cancellations().lock() {
        let now = now_ms();
        pending.retain(|_, recorded| now - *recorded < PENDING_CANCEL_TTL_MS);
        pending.insert(request_id.to_string(), now);
    }
}

fn has_pending_cancellation(request_id: &str) -> bool {
    if let Ok(mut pending) = pending_cancellations().lock() {
        let now = now_ms();
        pending.retain(|_, recorded| now - *recorded < PENDING_CANCEL_TTL_MS);
        return pending.contains_key(request_id);
    }
    false
}

fn take_pending_cancellation(request_id: &str) -> bool {
    if let Ok(mut pending) = pending_cancellations().lock() {
        let now = now_ms();
        pending.retain(|_, recorded| now - *recorded < PENDING_CANCEL_TTL_MS);
        return pending.remove(request_id).is_some();
    }
    false
}

pub fn register_request(request_id: &str) -> watch::Receiver<bool> {
    let (sender, receiver) = watch::channel(false);
    // Honor a cancel that arrived while this id was between registrations.
    //
    // The pending flag is read while the registry lock is held, and
    // `cancel_request` holds the same lock across its whole decision. That
    // closes the window the two used to leave between them, where a cancel
    // could look up this id, find nothing, and record a flag this registration
    // had already walked past — leaving a sender nobody would ever signal and a
    // request that ran to completion with Stop already pressed.
    let registry = cancellation_registry().lock();
    if take_pending_cancellation(request_id) {
        let _ = sender.send(true);
    }
    if let Ok(mut registry) = registry {
        registry.insert(request_id.to_string(), sender);
    }
    receiver
}

/// The receiver a detached task uses for an id the command thread already
/// registered. Between those two moments the sender has no receiver, and a
/// `watch` send with no receiver drops the value — see `cancel_request`. So the
/// pending flag is re-read here, once a receiver exists to receive it.
fn subscribe_request(request_id: &str) -> watch::Receiver<bool> {
    {
        let registry = cancellation_registry().lock();
        if let Ok(registry) = &registry {
            if let Some(sender) = registry.get(request_id) {
                let receiver = sender.subscribe();
                if take_pending_cancellation(request_id) {
                    let _ = sender.send(true);
                }
                return receiver;
            }
        }
    }
    register_request(request_id)
}

pub fn finish_request(request_id: &str) {
    if let Ok(mut registry) = cancellation_registry().lock() {
        registry.remove(request_id);
    }
}

pub fn cancel_request(request_id: &str) -> bool {
    // The lookup and the fallback record stay under one lock — see
    // `register_request` for what splitting them let through.
    match cancellation_registry().lock() {
        Ok(registry) => match registry.get(request_id) {
            // A sender with no receiver yet is the gap between the command
            // thread registering an id and the detached task subscribing to it.
            // `watch::Sender::send` reports failure there and drops the value,
            // so the stop is recorded as pending and the subscribe honors it.
            Some(sender) => {
                if sender.send(true).is_err() {
                    record_pending_cancellation(request_id);
                }
                true
            }
            // No live request right now. Remember the cancel so a multi-step
            // job that re-registers this id in its next step (or checks before
            // it registers) still stops instead of running to completion.
            None => {
                record_pending_cancellation(request_id);
                true
            }
        },
        Err(_) => {
            record_pending_cancellation(request_id);
            true
        }
    }
}

pub fn request_is_cancelled(request_id: &str) -> bool {
    let signalled = cancellation_registry()
        .lock()
        .ok()
        .and_then(|registry| registry.get(request_id).cloned())
        .is_some_and(|sender| *sender.borrow());
    signalled || has_pending_cancellation(request_id)
}

/// `text` without the characters a copy can carry and no key, name or address
/// contains: zero-width spaces and joiners, the word joiner, the BOM, the
/// soft hyphen. `trim` keeps them.
pub(crate) fn without_invisible(text: &str) -> String {
    text.chars()
        .filter(|character| !matches!(character, '\u{200B}'..='\u{200D}' | '\u{2060}' | '\u{FEFF}' | '\u{00AD}'))
        .collect()
}

/// A key as the service expects it, whatever came along when it was copied:
/// zero-width characters, surrounding quotes, the `Authorization:` /
/// `Bearer ` of the header it was copied out of, and any whitespace (a key
/// has none, so a line break inside one is where it was wrapped). Mirrors
/// `cleanApiKey` in `src/utils/cleanInput.ts`.
pub fn clean_api_key(raw: &str) -> String {
    let visible = without_invisible(raw);
    let mut value = visible.trim();
    for quote in ['"', '\'', '`'] {
        if value.len() >= 2 && value.starts_with(quote) && value.ends_with(quote) {
            value = value[1..value.len() - 1].trim();
            break;
        }
    }
    // `Authorization:` then anything; `Bearer` only when a space follows it.
    for (prefix, needs_space) in [("authorization:", false), ("bearer", true)] {
        let Some(head) = value.get(..prefix.len()) else { continue };
        let rest = &value[prefix.len()..];
        if head.eq_ignore_ascii_case(prefix) && (!needs_space || rest.starts_with(char::is_whitespace)) {
            value = rest.trim_start();
        }
    }
    value.chars().filter(|character| !character.is_whitespace()).collect()
}

pub(crate) fn suffix(value: &str) -> String {
    value
        .chars()
        .rev()
        .take(4)
        .collect::<String>()
        .chars()
        .rev()
        .collect()
}

fn compensation_failure(
    operation: &str,
    primary: &dyn std::fmt::Display,
    compensation: &dyn std::fmt::Display,
) -> AppError {
    AppError::Other(format!(
        "{operation}: primary=[{primary}]; compensation=[{compensation}]"
    ))
}

/// The AI settings page edits profiles; it does not invent the first one. Every
/// install therefore needs this at startup, or a new reader opens that page and
/// finds nothing to configure.
///
/// The profile is a placeholder, not a working setup — it carries no credential,
/// so it stays inert until the reader supplies one. `route` skips any profile
/// with no active credential, so an enabled placeholder costs nothing; it only
/// means the reader's first key starts working the moment they paste it,
/// without also having to find a toggle.
///
/// Which provider it names is a recommendation, and it must be the same
/// recommendation the catalog makes — DeepSeek, first in `AI_PRESETS` for the
/// reasons documented there. Change one and change the other.
pub fn ensure_default_ai_profile(db: &Db) -> AppResult<()> {
    let mut conn = db.conn.lock().map_err(|e| AppError::Other(e.to_string()))?;
    let profile_count: i64 =
        conn.query_row("SELECT COUNT(*) FROM ai_profiles", [], |row| row.get(0))?;
    if profile_count > 0 {
        return Ok(());
    }

    let created_at = now_ms();
    let result = (|| -> AppResult<()> {
        let tx = conn.transaction()?;
        tx.execute(
            "INSERT INTO ai_profiles (id, label, provider, auth_mode, base_url, model, temperature, keep_alive, enabled, priority, created_at, updated_at) VALUES (?1, 'DeepSeek', 'deepseek', 'api_key', NULL, ?2, 0.3, NULL, 1, 0, ?3, ?3)",
            params![
                uuid::Uuid::new_v4().to_string(),
                DEEPSEEK_DEFAULT_MODEL,
                created_at
            ],
        )?;
        tx.commit()?;
        Ok(())
    })();
    drop(conn);
    result?;
    Ok(())
}

const PROFILE_COLUMNS: &str =
    "id, label, provider, auth_mode, base_url, api_mode, model, temperature, keep_alive, enabled, priority, state, cooldown_until, last_error_kind, last_used_at, last_latency_ms, reasoning_effort, reasoning_effort_all_features";

fn row_to_profile(row: &rusqlite::Row<'_>) -> rusqlite::Result<AiProfile> {
    Ok(AiProfile {
        view: AiProfileView {
            id: row.get("id")?,
            label: row.get("label")?,
            provider: row.get("provider")?,
            auth_mode: row.get("auth_mode")?,
            base_url: row.get("base_url")?,
            api_mode: row.get("api_mode")?,
            model: row.get("model")?,
            temperature: row.get("temperature")?,
            keep_alive: row.get("keep_alive")?,
            enabled: row.get::<_, i64>("enabled")? != 0,
            priority: row.get("priority")?,
            state: row.get("state")?,
            cooldown_until: row.get("cooldown_until")?,
            last_error_kind: row.get("last_error_kind")?,
            last_used_at: row.get("last_used_at")?,
            last_latency_ms: row.get("last_latency_ms")?,
            reasoning_effort: row.get("reasoning_effort")?,
            reasoning_effort_all_features: row.get::<_, i64>("reasoning_effort_all_features")? != 0,
        },
    })
}

/// What the routed request is for, which decides the models it may go to (see
/// `role_route`): `Chat` and `Analysis` the discussion model first, `Utility`
/// the lookup model first, the background variants the background model only.
/// Each keeps its own reasoning behavior.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AiRequestPurpose {
    /// Words the reader wrote themselves — the chat sidebar, a custom action
    /// they authored. What the model does with them is their business.
    Chat,
    /// A prompt Lantern wrote and whose shape Lantern dictates: a lookup card,
    /// a sentence explanation, a chat title, a vocabulary pass.
    Utility,
    /// A prompt Lantern wrote where reading the whole book is the job. The
    /// alias table has to notice that 简 and Miss Bennet and 班纳特小姐 are one
    /// person across sixty section summaries; that is inference, not
    /// formatting, and it degrades visibly without thinking. Measured on
    /// *Pride and Prejudice*: the same model found 31 people at `none` and 41
    /// at `high`, and a model given no level at all needed a second attempt
    /// before it returned anything usable. Same tier as `Chat` — the reader's
    /// level, whatever it is.
    Analysis,
    BackgroundUtility,
    BackgroundAnalysis,
}

/// The level that asks a model not to think. OpenAI-compatible endpoints spell
/// it this way; `anthropic` turns it into a disabled thinking block.
const NO_REASONING: &str = "none";

/// Whether the caller is asking again on purpose.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AiRetryMode {
    /// Honour cooldowns: a model that just failed is skipped entirely.
    Automatic,
    /// The user asked again. A cooldown is only Lantern's guess about when a
    /// model will work — the provider rarely says — and a deliberate retry
    /// outranks a guess. Invalid credentials stay excluded either way, because
    /// retrying a key that was rejected is not a guess, it is a known answer.
    Manual,
}

/// A retry the user asked for outranks a cooldown Lantern recorded on its own.
/// Absent or `false` means the app started this request, not the reader.
pub fn retry_mode(retry: Option<bool>) -> AiRetryMode {
    if retry.unwrap_or(false) {
        AiRetryMode::Manual
    } else {
        AiRetryMode::Automatic
    }
}

/// The instant a cooldown is measured against. A manual retry compares against
/// the end of time, so every deadline has already passed.
fn cooldown_cutoff(retry: AiRetryMode) -> i64 {
    match retry {
        AiRetryMode::Automatic => now_ms(),
        AiRetryMode::Manual => i64::MAX,
    }
}

/// The reasoning level to ask for, before the endpoint gets a say.
///
/// Sending no field is not the same as asking for no thinking. Left to its own
/// default a reasoning model thinks about a two-word lookup for the better part
/// of a minute, and on an OpenAI-compatible endpoint that thinking is billed and
/// timed like the answer. So a prompt Lantern wrote asks for `none` outright
/// rather than staying quiet and hoping. (Measured on `deepseek-v4-flash`: one
/// lookup card took 43.4s and 16.7k reasoning characters with the field unset,
/// and 8.5s with none of it when the field said `none`.)
///
/// Opting every feature in hands those requests back to the reader's own level,
/// including the case where they set no level at all.
///
/// `Utility` is the only purpose that gets pinned. Everything else — the
/// reader's own words, and the Lantern-written prompts whose job is inference
/// rather than formatting — carries whatever level the profile holds.
fn effort_for(profile: &AiProfileView, purpose: AiRequestPurpose) -> Option<&str> {
    if !matches!(
        purpose,
        AiRequestPurpose::Utility | AiRequestPurpose::BackgroundUtility
    ) || profile.reasoning_effort_all_features
    {
        profile.reasoning_effort.as_deref()
    } else {
        Some(NO_REASONING)
    }
}

/// The model the reader chose for discussions: their own words, and the
/// whole-book prompts that run at their level. Empty means the list's order.
pub(crate) const DISCUSSION_PROFILE_KEY: &str = "ai_reading_profile_id";
/// The model for the small jobs Lantern writes while someone waits on them: a
/// lookup card, an explanation, a translation, a title. Empty means the
/// discussion model.
pub(crate) const LOOKUP_PROFILE_KEY: &str = "ai_lookup_profile_id";
/// The model for the work nobody waits on: reading aids prepared ahead, book
/// summaries, the alias table, the reading review. Empty means none runs.
pub(crate) const BACKGROUND_PROFILE_KEY: &str = "ai_background_profile_id";
/// The book-summary model of earlier versions. It only still counts while no
/// background model is chosen (see `grounding::summarize`); choosing one
/// removes it.
pub(crate) const LEGACY_SUMMARY_PROFILE_KEY: &str = "ai_summary_profile_id";
/// Every setting that names one model for one job. Deleting a model clears
/// the ones that named it.
pub(crate) const ROLE_PROFILE_KEYS: &[&str] = &[
    DISCUSSION_PROFILE_KEY,
    LOOKUP_PROFILE_KEY,
    BACKGROUND_PROFILE_KEY,
    LEGACY_SUMMARY_PROFILE_KEY,
];

/// Which models one request may use, in the order it tries them.
#[derive(Debug, Clone, PartialEq, Eq)]
enum RoleRoute {
    /// Work nobody is waiting on stays on the one model chosen for it. Moving
    /// to another would spend where the reader never chose to spend, so a
    /// failure stops the work and says why instead. `grounding::paid` caches
    /// by that model for the same reason.
    Only(String),
    /// Someone is waiting: these models first, in this order, then the rest of
    /// the list in the reader's order. The order they put the list in is the
    /// order a failure moves on in.
    Prefer(Vec<String>),
}

impl RoleRoute {
    /// The enabled models this request may use, in the order it tries them.
    fn apply(&self, enabled: Vec<AiProfile>) -> AppResult<Vec<AiProfile>> {
        match self {
            RoleRoute::Only(id) => pin_profile(enabled, Some(id)),
            RoleRoute::Prefer(ids) => Ok(prefer_profiles(enabled, ids)),
        }
    }
}

pub(crate) fn chosen_profile_id(db: &Db, key: &str) -> AppResult<Option<String>> {
    Ok(db
        .reader()
        .query_row(
            "SELECT value FROM settings WHERE key = ?1",
            params![key],
            |row| row.get::<_, String>(0),
        )
        .optional()?
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty()))
}

/// The reader's three choices, turned into one request's route. A lookup that
/// cannot use its own model borrows the discussion model before anything else:
/// someone is waiting on it, and the discussion model is the one they already
/// trust with a question. Background work never borrows: with no model of its
/// own it does not run (`AI_BACKGROUND_NOT_CONFIGURED`).
fn role_route(db: &Db, purpose: AiRequestPurpose) -> AppResult<RoleRoute> {
    match purpose {
        AiRequestPurpose::Chat | AiRequestPurpose::Analysis => Ok(RoleRoute::Prefer(
            chosen_profile_id(db, DISCUSSION_PROFILE_KEY)?
                .into_iter()
                .collect(),
        )),
        AiRequestPurpose::Utility => {
            let mut preferred: Vec<String> = chosen_profile_id(db, LOOKUP_PROFILE_KEY)?
                .into_iter()
                .collect();
            if let Some(discussion) = chosen_profile_id(db, DISCUSSION_PROFILE_KEY)? {
                if !preferred.contains(&discussion) {
                    preferred.push(discussion);
                }
            }
            Ok(RoleRoute::Prefer(preferred))
        }
        AiRequestPurpose::BackgroundUtility | AiRequestPurpose::BackgroundAnalysis => {
            chosen_profile_id(db, BACKGROUND_PROFILE_KEY)?
                .map(RoleRoute::Only)
                .ok_or_else(|| AppError::Other("AI_BACKGROUND_NOT_CONFIGURED".to_string()))
        }
    }
}

/// Moves the chosen models to the head of the list, in the order given, and
/// leaves the rest where the reader put them. A chosen model missing from
/// `enabled` (switched off, deleted, or not finished being set up) is not
/// there to try, and the request goes on to the next one rather than failing
/// while someone waits.
fn prefer_profiles(mut enabled: Vec<AiProfile>, preferred: &[String]) -> Vec<AiProfile> {
    let mut route = Vec::with_capacity(enabled.len());
    for id in preferred {
        if let Some(index) = enabled.iter().position(|profile| &profile.view.id == id) {
            route.push(enabled.remove(index));
        }
    }
    route.extend(enabled);
    route
}

/// The models one request may try, in order: the one it pinned itself to, or
/// else the route its purpose gets from the reader's three choices.
fn request_profiles(
    db: &Db,
    purpose: AiRequestPurpose,
    pinned_profile_id: Option<&str>,
) -> AppResult<Vec<AiProfile>> {
    let enabled = profiles(db, true)?;
    match pinned_profile_id {
        Some(id) => pin_profile(enabled, Some(id)),
        None => role_route(db, purpose)?.apply(enabled),
    }
}

pub(crate) fn ensure_background_profile_configured(db: &Db) -> AppResult<()> {
    request_profiles(db, AiRequestPurpose::BackgroundUtility, None).map(|_| ())
}

/// Whether an effort is the reader's own setting rather than Lantern's `none`.
///
/// What Lantern asked for on its own may be dropped or retried silently. What
/// the reader chose may not: clearing it or announcing it behind their back
/// would be reporting a decision they never made.
fn is_reader_choice(profile: &AiProfile, effort: &str) -> bool {
    profile.view.reasoning_effort.as_deref() == Some(effort)
}

/// Whether Lantern's `none` is worth sending to this endpoint.
///
/// The stored levels exist only because this endpoint once rejected an effort
/// and spelled out what it takes instead. Sending a level it did not name would
/// buy one rejection and one retry on every lookup from then on, so `none` is
/// dropped and the model is left to its own default — slower, but it answers.
fn endpoint_may_accept(db: &Db, profile: &AiProfile, effort: &str) -> bool {
    if is_reader_choice(profile, effort) {
        return true;
    }
    let known = reasoning_effort_options(
        db,
        &profile.view.provider,
        profile.view.base_url.as_deref(),
        &profile.view.model,
    )
    .unwrap_or_default();
    known.options.is_empty() || known.options.iter().any(|option| option == effort)
}

fn normalize_reasoning_effort(value: Option<String>) -> AppResult<Option<String>> {
    let value = value
        .map(|value| value.trim().to_ascii_lowercase())
        .filter(|value| !value.is_empty());
    if let Some(value) = value.as_deref() {
        let shaped = value.chars().count() <= 32
            && value
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
        if !shaped {
            return Err(AppError::Other("AI_REASONING_EFFORT_INVALID".to_string()));
        }
    }
    Ok(value)
}

/// The endpoint a hint belongs to. Keyed by model as well as URL because one
/// gateway serves many models and they rarely accept the same effort levels.
///
/// Takes the parts rather than a profile so the settings UI can look hints up
/// for a draft it has not saved yet.
pub fn effort_hint_key(provider: &str, base_url: Option<&str>, model: &str) -> (String, String) {
    let resolved = base_url
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .or_else(|| provider_default_base_url(provider).map(str::to_string))
        .unwrap_or_else(|| provider.to_string());
    (
        resolved.trim_end_matches('/').to_string(),
        model.trim().to_string(),
    )
}

/// Values named by a rejection body, e.g.
/// `Supported values are: 'low', 'medium', 'high'`. Returns empty when the
/// provider did not spell them out — learning is opportunistic.
///
/// Shared with the speech settings, which learn the voices an endpoint accepts
/// from the identically worded rejection of a bad `voice`.
pub(crate) fn parse_supported_values(message: &str) -> Vec<String> {
    const MARKERS: [&str; 4] = [
        "supported values are",
        "allowed values are",
        "must be one of",
        "expected one of",
    ];
    const NOISE: [&str; 6] = ["or", "and", "the", "is", "are", "one"];
    let lowered = message.to_ascii_lowercase();
    let Some(start) = MARKERS
        .iter()
        .find_map(|marker| lowered.find(marker).map(|index| index + marker.len()))
    else {
        return Vec::new();
    };
    let tail: String = lowered[start..].chars().take(200).collect();
    let mut options: Vec<String> = Vec::new();
    for token in tail.split(|c: char| !(c.is_ascii_alphanumeric() || c == '-' || c == '_')) {
        if token.is_empty() || token.len() > 32 || NOISE.contains(&token) {
            continue;
        }
        if !options.iter().any(|existing| existing == token) {
            options.push(token.to_string());
        }
        if options.len() >= 12 {
            break;
        }
    }
    options
}

fn store_effort_hints(db: &Db, base_url: &str, model: &str, options: &[String]) {
    let Ok(payload) = serde_json::to_string(options) else {
        return;
    };
    let Ok(conn) = db.conn.lock() else {
        return;
    };
    let _ = conn.execute(
        "INSERT INTO ai_reasoning_effort_hints (base_url, model, options, updated_at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(base_url, model) DO UPDATE SET options = ?3, updated_at = ?4",
        params![base_url, model, payload, now_ms()],
    );
}

/// What a rejection taught us about one endpoint, and when. The timestamp is
/// half the answer to "where did these come from?", so it travels with them.
#[derive(Debug, Default, Clone, serde::Serialize)]
pub struct EffortHints {
    pub options: Vec<String>,
    pub updated_at: Option<i64>,
}

pub fn reasoning_effort_options(
    db: &Db,
    provider: &str,
    base_url: Option<&str>,
    model: &str,
) -> AppResult<EffortHints> {
    let (base_url, model) = effort_hint_key(provider, base_url, model);
    let stored: Option<(String, i64)> = db
        .conn
        .lock()
        .map_err(|error| AppError::Other(error.to_string()))?
        .query_row(
            "SELECT options, updated_at FROM ai_reasoning_effort_hints WHERE base_url = ?1 AND model = ?2",
            params![base_url, model],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let Some((payload, updated_at)) = stored else {
        return Ok(EffortHints::default());
    };
    Ok(EffortHints {
        options: serde_json::from_str::<Vec<String>>(&payload).unwrap_or_default(),
        updated_at: Some(updated_at),
    })
}

/// Forgets what one endpoint reported. A gateway can start serving a different
/// model behind the same name, which makes the stored levels a lie the user has
/// no other way to correct.
pub fn forget_reasoning_effort_options(
    db: &Db,
    provider: &str,
    base_url: Option<&str>,
    model: &str,
) -> AppResult<()> {
    let (base_url, model) = effort_hint_key(provider, base_url, model);
    db.conn
        .lock()
        .map_err(|error| AppError::Other(error.to_string()))?
        .execute(
            "DELETE FROM ai_reasoning_effort_hints WHERE base_url = ?1 AND model = ?2",
            params![base_url, model],
        )?;
    Ok(())
}

/// A request that ran on a model other than the one at the head of the route.
///
/// Whether the switch is worth telling the reader about depends on why it
/// happened and, for a switch to a paid model, on the catalog, which lives in
/// the frontend. So this reports the plain facts — which model was expected,
/// why it was left, which one answered, when the expected one comes back, and
/// which request it was — and lets the frontend decide and place the line
/// under that request's answer.
#[derive(Debug, Clone, serde::Serialize)]
struct AiRouteFallback {
    from_profile_id: String,
    from_label: String,
    from_provider: String,
    from_model: String,
    /// Scheme and host of the expected model's address, for "Top up".
    from_site: Option<String>,
    to_profile_id: String,
    to_label: String,
    to_provider: String,
    to_model: String,
    /// Scheme and host of the model that answered, to name a service the
    /// reader has not named by its address.
    to_site: Option<String>,
    /// Why the expected model was left (`AiErrorKind::as_str`, or
    /// `key_missing`), when this request tried it at all.
    reason: Option<String>,
    /// Epoch milliseconds, or `None` when the failure needs the user to act and
    /// so has no deadline at all. Never a guess.
    recovers_at: Option<i64>,
    /// The event the request streamed on: the frontend's key for the answer
    /// this switch belongs to.
    event_name: String,
}

#[derive(Debug, Clone, serde::Serialize)]
struct AiReasoningEffortCleared {
    profile_id: String,
    profile_label: String,
    effort: String,
    options: Vec<String>,
}

/// Decide whether a failed attempt should be retried without the reasoning
/// effort, and record what the failure taught us.
///
/// The check is deliberately wide: any request-shaped rejection (400/422) while
/// an effort was set retries once without it. Gateways word this rejection every
/// way imaginable, and the cost of being wrong is one extra failed request,
/// while the cost of being narrow is an answer the user never gets.
fn handle_effort_rejection<R: Runtime>(
    app: &AppHandle<R>,
    db: &Db,
    profile: &AiProfile,
    effort: &str,
    error: &AppError,
    persist_clear: bool,
) -> bool {
    if !matches!(classify_error(error), AiErrorKind::Request) {
        return false;
    }
    let (base_url, model) = effort_hint_key(
        &profile.view.provider,
        profile.view.base_url.as_deref(),
        &profile.view.model,
    );
    let options = parse_supported_values(&error.to_string());
    if !options.is_empty() {
        store_effort_hints(db, &base_url, &model, &options);
    }
    // Lantern's own `none` was never the reader's decision, so an endpoint that
    // refuses it costs them nothing beyond the silent retry below: no setting of
    // theirs is cleared, and there is nothing to tell them about.
    let reader_choice = is_reader_choice(profile, effort);
    if persist_clear && reader_choice {
        if let Ok(conn) = db.conn.lock() {
            let _ = conn.execute(
                "UPDATE ai_profiles SET reasoning_effort = NULL, updated_at = ?1 WHERE id = ?2",
                params![now_ms(), profile.view.id],
            );
        }
    }
    log::warn!(
        "ai router: profile={} rejected reasoning effort '{}', retrying without it",
        profile.view.id,
        effort
    );
    if reader_choice {
        let _ = app.emit(
            "ai-reasoning-effort-cleared",
            AiReasoningEffortCleared {
                profile_id: profile.view.id.clone(),
                profile_label: profile.view.label.clone(),
                effort: effort.to_string(),
                options,
            },
        );
    }
    true
}

/// Switches already announced: the pair of models a request moved between,
/// against the recovery deadline the reader was given for it.
type AnnouncedFallbacks = HashMap<(String, String), Option<i64>>;

/// The one table of those, for the life of the process. See `fallback_is_news`.
fn announced_fallbacks() -> &'static Mutex<AnnouncedFallbacks> {
    static ANNOUNCED: OnceLock<Mutex<AnnouncedFallbacks>> = OnceLock::new();
    ANNOUNCED.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Problems the reader has been told about once: a model, and the reason only
/// the reader can fix. Cleared for a model the moment it answers again.
fn announced_problems() -> &'static Mutex<HashSet<(String, String)>> {
    static ANNOUNCED: OnceLock<Mutex<HashSet<(String, String)>>> = OnceLock::new();
    ANNOUNCED.get_or_init(|| Mutex::new(HashSet::new()))
}

/// Reasons to leave a model that only the reader can fix: top up, replace a
/// key, pick another model or service. Everything else ends by itself, so a
/// switch for it is quiet and the route comes back on its own.
pub(crate) fn needs_the_reader(kind: &str) -> bool {
    matches!(
        kind,
        "quota"
            | "still_busy"
            | "credential_invalid"
            | "key_missing"
            | "auth"
            | "permission"
            | "region"
            | "model_not_found"
    )
}

/// Reasons a whole service rests for, not one of its models: its balance, its
/// key, where it serves, how busy its account is. A model not found, or one
/// the key may not use, is that model's own.
fn rests_the_whole_service(kind: &str) -> bool {
    matches!(
        kind,
        "quota" | "still_busy" | "credential_invalid" | "auth" | "region"
    )
}

/// One model of a service answered: a rest its other models took for a
/// reason that belongs to the whole service is over for them too (E2b).
/// Otherwise topping up and asking again brings back the model that answered,
/// while the one chosen for background work sits out the rest of its hour.
///
/// Same service as `service_members` counts it: provider, sign-in, address and
/// key. Cheap when nothing rests, which is nearly always: the keys are read
/// only for models that are resting for such a reason.
fn recover_service(db: &Db, secrets: &Secrets, source: &AiProfileView) {
    let Ok(profiles) = list_profiles(db) else {
        return;
    };
    let resting: Vec<AiProfileView> = profiles
        .into_iter()
        .filter(|profile| {
            profile.id != source.id
                && profile
                    .last_error_kind
                    .as_deref()
                    .is_some_and(rests_the_whole_service)
                && profile.provider == source.provider
                && profile.auth_mode == source.auth_mode
                && service_address(profile) == service_address(source)
        })
        .collect();
    if resting.is_empty() {
        return;
    }
    let Ok(key) = service_key(db, secrets, &source.id) else {
        return;
    };
    let timestamp = now_ms();
    for profile in resting {
        if service_key(db, secrets, &profile.id).ok().as_ref() != Some(&key) {
            continue;
        }
        let Ok(conn) = db.conn.lock() else {
            return;
        };
        let _ = conn.execute(
            "UPDATE ai_profiles SET state = 'active', cooldown_until = NULL, last_error_kind = NULL, updated_at = ?1 WHERE id = ?2",
            params![timestamp, profile.id],
        );
        let _ = conn.execute(
            "UPDATE ai_credentials SET state = 'active', cooldown_until = NULL, last_error_kind = NULL, updated_at = ?1 WHERE profile_id = ?2 AND last_error_kind IN ('quota', 'still_busy', 'credential_invalid', 'auth', 'region')",
            params![timestamp, profile.id],
        );
        drop(conn);
        forget_announced_problems(&profile.id);
    }
}

/// Why work nobody started may not go to `profile` now, if it is resting for a
/// reason only the reader can fix (E2b). Every request of the batch would get
/// the same refusal; it waits instead, until the model answers something else,
/// the reader checks it again, or its rest runs out.
fn held_for_the_reader(profile: &AiProfile, at: i64) -> Option<&str> {
    let kind = profile.view.last_error_kind.as_deref()?;
    let resting = profile
        .view
        .cooldown_until
        .is_some_and(|deadline| deadline > at);
    (resting && needs_the_reader(kind)).then_some(kind)
}

/// A model answered: whatever kept it out is over, so the next time it fails
/// for the same reason is news again.
fn forget_announced_problems(profile_id: &str) {
    if let Ok(mut problems) = announced_problems().lock() {
        problems.retain(|(id, _)| id != profile_id);
    }
    if let Ok(mut announced) = announced_fallbacks().lock() {
        announced.retain(|(from, _), _| from != profile_id);
    }
}

/// Whether this switch is something the reader has not already been told, and
/// record it if so.
///
/// A reason only the reader can fix is said once per model and reason, however
/// often requests fall off it and whichever model catches them, until that
/// model answers again (`forget_announced_problems`). Its cooldown expiring
/// is not news: the route tries it again, it fails again for the same reason,
/// and the reader already knows.
///
/// Any other reason is paired with the model that caught the request. Routing
/// filters a failed model out for the length of its cooldown, so a second
/// request inside that window normally has no switch left to announce. Two
/// cases slip past that, and both put the same notice on screen again:
///
/// - Requests already in flight when the failure landed. A chat in the sidebar
///   and a chapter summary in the background both start before the cooldown is
///   written, both fail, and both fall to the same model.
/// - A model that fails without earning a cooldown at all.
///
/// So such a pair is news only when the reason changed: the deadline last
/// reported has passed (a genuinely new outage), or there was no deadline
/// before and there is one now. An unchanged nothing stays quiet after the
/// first time.
fn fallback_is_news(from_id: &str, to_id: &str, reason: Option<&str>, recovers_at: Option<i64>) -> bool {
    if let Some(reason) = reason.filter(|reason| needs_the_reader(reason)) {
        let Ok(mut problems) = announced_problems().lock() else {
            return true;
        };
        return problems.insert((from_id.to_string(), reason.to_string()));
    }
    let Ok(mut announced) = announced_fallbacks().lock() else {
        // Never swallow the notice to save a lock.
        return true;
    };
    let key = (from_id.to_string(), to_id.to_string());
    match announced.get(&key) {
        Some(&Some(deadline)) if deadline > now_ms() => false,
        Some(&None) if recovers_at.is_none() => false,
        _ => {
            announced.insert(key, recovers_at);
            true
        }
    }
}

/// For a completion that streams on an internal event and forwards each
/// chunk to the frontend's own (`complete_with_failover_cached`): the
/// frontend's name, which is how it knows which answer a switch belongs to.
fn forwarded_events() -> &'static Mutex<HashMap<String, String>> {
    static FORWARDED: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
    FORWARDED.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Holds an internal event's forwarded name for as long as the request runs.
struct ForwardedEvent(String);

impl ForwardedEvent {
    fn remember(internal: &str, forwarded: &str) -> Self {
        if let Ok(mut events) = forwarded_events().lock() {
            events.insert(internal.to_string(), forwarded.to_string());
        }
        Self(internal.to_string())
    }
}

impl Drop for ForwardedEvent {
    fn drop(&mut self) {
        if let Ok(mut events) = forwarded_events().lock() {
            events.remove(&self.0);
        }
    }
}

/// The name the frontend listens on for the request streaming on `event_name`.
fn public_event_name(event_name: &str) -> String {
    forwarded_events()
        .lock()
        .ok()
        .and_then(|events| events.get(event_name).cloned())
        .unwrap_or_else(|| event_name.to_string())
}

/// Announce a model switch the user did not ask for, once the request has
/// actually landed somewhere else.
///
/// Silent when the request ran on the model at the head of the route, which is
/// the overwhelmingly common case; silent for work the app started on its own
/// (`origin == "auto"`), which has no answer on screen to put the line under;
/// and silent on a repeat of a switch the reader has already been told about —
/// see `fallback_is_news`.
fn emit_route_fallback<R: Runtime>(
    app: &AppHandle<R>,
    db: &Db,
    expected: Option<&AiProfileView>,
    used: &AiProfileView,
    reason: Option<&str>,
    event_name: &str,
    origin: &str,
) {
    let Some(expected) = expected else { return };
    if expected.id == used.id || origin == "auto" {
        return;
    }
    // Read back rather than trusting the copy this request started with: the
    // deadline worth reporting is the one the failure just wrote.
    let recovers_at = profile_by_id(db, &expected.id)
        .ok()
        .and_then(|profile| profile.view.cooldown_until)
        .filter(|deadline| *deadline > now_ms());
    if !fallback_is_news(&expected.id, &used.id, reason, recovers_at) {
        return;
    }
    let _ = app.emit(
        "ai-route-fallback",
        AiRouteFallback {
            from_profile_id: expected.id.clone(),
            from_label: expected.label.clone(),
            from_provider: expected.provider.clone(),
            from_model: expected.model.clone(),
            from_site: service_site(expected),
            to_profile_id: used.id.clone(),
            to_label: used.label.clone(),
            to_provider: used.provider.clone(),
            to_model: used.model.clone(),
            to_site: service_site(used),
            reason: reason.map(str::to_string),
            recovers_at,
            event_name: public_event_name(event_name),
        },
    );
}

fn profile_by_id(db: &Db, id: &str) -> AppResult<AiProfile> {
    let conn = db.reader();
    conn.query_row(
        &format!("SELECT {PROFILE_COLUMNS} FROM ai_profiles WHERE id = ?1"),
        params![id],
        row_to_profile,
    )
    .optional()?
    .ok_or_else(|| AppError::Other("AI_PROFILE_NOT_FOUND".to_string()))
}

/// A model the reader started adding and has not finished: the model box is
/// still empty, or a custom endpoint has no address yet. The row exists so the
/// settings card has something to edit — a local model server is picked from
/// the catalog before anyone knows which model it is serving, and `/v1/models`
/// cannot be asked until the profile it belongs to exists. It can never answer
/// a request, so every path that asks "what could serve this?" leaves it out.
fn is_unconfigured(profile: &AiProfileView) -> bool {
    profile.model.trim().is_empty() || resolve_base_url(profile).is_err()
}

/// `usable_only` means enabled *and* finished being configured. Every caller
/// that passes `true` is about to route, or is reporting whether routing is
/// possible at all; the settings pane reads the whole table instead, half-built
/// rows included, because editing them is the whole point.
fn profiles(db: &Db, usable_only: bool) -> AppResult<Vec<AiProfile>> {
    let conn = db.reader();
    let where_clause = if usable_only {
        " WHERE enabled = 1"
    } else {
        ""
    };
    let mut statement = conn.prepare(&format!(
        "SELECT {PROFILE_COLUMNS} FROM ai_profiles{where_clause} ORDER BY priority ASC, created_at ASC"
    ))?;
    let profiles = statement
        .query_map([], row_to_profile)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(AppError::from)?;
    Ok(if usable_only {
        profiles
            .into_iter()
            .filter(|profile| !is_unconfigured(&profile.view))
            .collect()
    } else {
        profiles
    })
}

/// Narrows a routable set to exactly the profile one request pinned itself
/// to — quiz's per-request override, not a preference a route failover is
/// free to wander away from. `None` passes `enabled` through untouched, which is every
/// caller but the pinned one. `Some(id)` keeps only the matching row, so
/// whatever tries the request next (cooldowns, per-credential retries) stays
/// inside that one profile; if nothing in `enabled` matches — deleted,
/// disabled, or never existed, and the caller cannot tell which — routing
/// fails before any provider is contacted rather than silently falling back
/// to a different model than the one asked for.
fn pin_profile(
    enabled: Vec<AiProfile>,
    pinned_profile_id: Option<&str>,
) -> AppResult<Vec<AiProfile>> {
    let Some(id) = pinned_profile_id else {
        return Ok(enabled);
    };
    enabled
        .into_iter()
        .find(|profile| profile.view.id == id)
        .map(|profile| vec![profile])
        .ok_or_else(|| AppError::Other("AI_PROFILE_NOT_AVAILABLE".to_string()))
}

/// Whether this provider is a model server the reader runs on their own
/// machine and that takes no credential at all — Ollama and LM Studio both
/// answer on localhost with nothing but a base URL.
///
/// This is a statement about *authentication*, not about *protocol*. The two
/// still disagree on the wire: Ollama's endpoints and body shape are its own
/// (`models_endpoint`, `parse_model_ids`, the `keep_alive` field in
/// `stream_once`), while LM Studio is OpenAI-compatible and goes through the
/// same `compat_endpoint` paths as `openai` and `custom`. Every call site below
/// that only cares "does this need a key" belongs on this helper; a call site
/// that cares how the bytes are shaped stays keyed on the provider string.
fn is_keyless_local_provider(provider: &str) -> bool {
    matches!(provider, "ollama" | "lmstudio")
}

/// Whether the profile carries its own credentials instead of a list of keys:
/// an OpenAI OAuth session, or a local model server that asks for nothing.
/// These have no per-key health to record and no key list that can run empty,
/// so the two places that ask "what can this model offer the route?" both
/// start here.
fn authenticates_without_keys(profile: &AiProfileView) -> bool {
    (profile.auth_mode == "oauth" && profile.provider == "openai")
        || is_keyless_local_provider(&profile.provider)
}

/// The models still in play for one request, in route order.
///
/// Two ways to be out of play, and the difference matters. A cooling-down model
/// is resting and will come back by itself. A model with no usable key —
/// every key switched off, rejected, or resting — will not come back until the
/// reader does something, and it is the one that used to cause trouble: it was
/// left at the head of the route, contributed nothing to every request, and so
/// every request looked like a fresh switch away from it. Neither is skipped
/// part-way through the traversal; both are gone before it starts, which is
/// what leaves the reader with one honest head of the route.
fn routable_profiles(db: &Db, enabled: Vec<AiProfile>, cutoff: i64) -> AppResult<Vec<AiProfile>> {
    let mut routable = Vec::new();
    for profile in enabled {
        if profile
            .view
            .cooldown_until
            .is_some_and(|deadline| deadline > cutoff)
        {
            continue;
        }
        if authenticates_without_keys(&profile.view)
            || !credentials_for(db, &profile.view.id, cutoff)?.is_empty()
        {
            routable.push(profile);
        }
    }
    Ok(routable)
}

/// The route one request actually gets, and the cutoff it was chosen with.
///
/// A cooldown says which model to try first while there is a choice. It was
/// never meant to be a lock: when every configured model is resting, the
/// request goes out anyway and the provider answers for itself. Otherwise a
/// reader with a single model would press retry and watch nothing happen for a
/// minute — the route would have decided on their behalf that the attempt is
/// not worth making, which is not its job.
///
/// Route order stays the user's own in that case. A rest is not evidence about
/// which model is better, only about which one answered last.
///
/// The cutoff comes back because it is what the failure message is written
/// from: after the fallback, no cooldown is holding anything up, so "everything
/// is resting" is no longer a truthful reason for an empty route.
fn route_for_request(
    db: &Db,
    enabled: &[AiProfile],
    retry: AiRetryMode,
) -> AppResult<(Vec<AiProfile>, i64)> {
    let cutoff = cooldown_cutoff(retry);
    let routable = routable_profiles(db, enabled.to_vec(), cutoff)?;
    if !routable.is_empty() || cutoff == i64::MAX {
        return Ok((routable, cutoff));
    }
    Ok((routable_profiles(db, enabled.to_vec(), i64::MAX)?, i64::MAX))
}

/// Why a set of keys could not carry a request, in terms the reader can act on.
/// Each answer is a different next move: add one, switch one back on, replace
/// one, or wait.
fn no_usable_key_error(credentials: &[AiCredential]) -> AppError {
    let code = if credentials.is_empty() {
        "AI_NOT_CONFIGURED"
    } else if credentials.iter().all(|item| !item.view.enabled) {
        "AI_KEYS_DISABLED"
    } else if credentials
        .iter()
        .filter(|item| item.view.enabled)
        .all(|item| item.view.state == "invalid")
    {
        "AI_ALL_KEYS_INVALID"
    } else if credentials.iter().any(|item| {
        item.view.enabled
            && item
                .view
                .cooldown_until
                .is_some_and(|deadline| deadline > now_ms())
    }) {
        "AI_KEYS_COOLING_DOWN"
    } else {
        "AI_NO_USABLE_KEYS"
    };
    AppError::Other(code.to_string())
}

/// Why the route came up empty before it started. A model that is only resting
/// says so first — that ends by itself and the reader has nothing to do — and
/// only when nothing is resting is the answer about the keys.
fn empty_route_error(db: &Db, enabled: &[AiProfile], cutoff: i64) -> AppResult<AppError> {
    if enabled.iter().any(|profile| {
        profile
            .view
            .cooldown_until
            .is_some_and(|deadline| deadline > cutoff)
    }) {
        return Ok(AppError::Other("AI_KEYS_COOLING_DOWN".to_string()));
    }
    let mut credentials = Vec::new();
    for profile in enabled {
        credentials.extend(all_credentials_for(db, &profile.view.id)?);
    }
    Ok(no_usable_key_error(&credentials))
}

fn active_profile(db: &Db) -> AppResult<AiProfile> {
    profiles(db, true)?
        .into_iter()
        .next()
        .ok_or_else(|| AppError::Other("AI_NOT_CONFIGURED".to_string()))
}

const CREDENTIAL_COLUMNS: &str =
    "id, profile_id, label, secret_ref, masked_suffix, enabled, priority, state, cooldown_until, last_error_kind, last_used_at";

fn row_to_credential(row: &rusqlite::Row<'_>) -> rusqlite::Result<AiCredential> {
    Ok(AiCredential {
        secret_ref: row.get("secret_ref")?,
        view: AiCredentialView {
            id: row.get("id")?,
            profile_id: row.get("profile_id")?,
            label: row.get("label")?,
            masked_suffix: row.get("masked_suffix")?,
            enabled: row.get::<_, i64>("enabled")? != 0,
            priority: row.get("priority")?,
            state: row.get("state")?,
            cooldown_until: row.get("cooldown_until")?,
            last_error_kind: row.get("last_error_kind")?,
            last_used_at: row.get("last_used_at")?,
            on_this_device: true,
        },
    })
}

/// Usable credentials for a profile, in route order. `cutoff` is the instant
/// cooldowns are measured against, so a manual retry can pass one that has
/// already outlasted every deadline.
fn credentials_for(db: &Db, profile_id: &str, cutoff: i64) -> AppResult<Vec<AiCredential>> {
    let conn = db.reader();
    let timestamp = cutoff;
    let mut statement = conn.prepare(&format!(
        "SELECT {CREDENTIAL_COLUMNS} FROM ai_credentials WHERE profile_id = ?1 AND enabled = 1 AND state != 'invalid' AND (cooldown_until IS NULL OR cooldown_until <= ?2) ORDER BY priority ASC, created_at ASC"
    ))?;
    let credentials = statement
        .query_map(params![profile_id, timestamp], row_to_credential)
        .map_err(AppError::from)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(AppError::from)?;
    Ok(credentials)
}

fn all_credentials_for(db: &Db, profile_id: &str) -> AppResult<Vec<AiCredential>> {
    let conn = db.reader();
    let mut statement = conn.prepare(&format!(
        "SELECT {CREDENTIAL_COLUMNS} FROM ai_credentials WHERE profile_id = ?1 ORDER BY priority ASC, created_at ASC"
    ))?;
    let credentials = statement
        .query_map(params![profile_id], row_to_credential)
        .map_err(AppError::from)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(AppError::from)?;
    Ok(credentials)
}

fn credential_by_id(db: &Db, id: &str) -> AppResult<AiCredential> {
    let conn = db.reader();
    conn.query_row(
        &format!("SELECT {CREDENTIAL_COLUMNS} FROM ai_credentials WHERE id = ?1"),
        params![id],
        row_to_credential,
    )
    .optional()?
    .ok_or_else(|| AppError::Other("AI_CREDENTIAL_NOT_FOUND".to_string()))
}

fn retry_after_ms(error: &AppError) -> Option<i64> {
    let marker = "retry-after=";
    let message = error.to_string().to_ascii_lowercase();
    let value = message.split(marker).nth(1)?.split_whitespace().next()?;
    value
        .parse::<i64>()
        .ok()
        .map(|seconds| seconds.clamp(1, 86_400) * 1000)
}

fn update_credential_health(
    db: &Db,
    credential: &AiCredential,
    error: Option<AiErrorKind>,
    retry_after: Option<i64>,
) {
    let timestamp = now_ms();
    let Some((state, cooldown)) = credential_health_state(error, retry_after, timestamp) else {
        return;
    };
    let Ok(conn) = db.conn.lock() else {
        return;
    };
    let _ = conn.execute(
        "UPDATE ai_credentials SET state = ?1, cooldown_until = ?2, last_error_kind = ?3, last_used_at = ?4, updated_at = ?4 WHERE id = ?5",
        params![state, cooldown, error.map(AiErrorKind::as_str), timestamp, credential.view.id],
    );
}

fn update_profile_health(
    db: &Db,
    profile: &AiProfile,
    error: Option<AiErrorKind>,
    retry_after: Option<i64>,
    latency_ms: Option<u64>,
) {
    let timestamp = now_ms();
    let Some((state, cooldown)) = profile_health_state(error, retry_after, timestamp) else {
        return;
    };
    let Ok(conn) = db.conn.lock() else {
        return;
    };
    if error.is_none() {
        forget_announced_problems(&profile.view.id);
    }
    let latency = latency_ms.map(|value| value.min(i64::MAX as u64) as i64);
    let _ = conn.execute(
        "UPDATE ai_profiles SET state = ?1, cooldown_until = ?2, last_error_kind = ?3, last_used_at = ?4, last_latency_ms = COALESCE(?5, last_latency_ms), updated_at = ?4 WHERE id = ?6",
        params![state, cooldown, error.map(AiErrorKind::as_str), timestamp, latency, profile.view.id],
    );
}

/// Whether the traversal may move on to the next credential or model.
///
/// Two independent reasons to stop. One is the failure itself: a malformed
/// request will be malformed for every model, so trying them all just wastes
/// the user's time and money. The other is that the answer has already started
/// arriving — switching now would splice two models' output together, or repeat
/// a sentence the reader has read. A non-empty reasoning delta counts as
/// started, because the reader can see it.
fn may_continue_after(kind: AiErrorKind, emitted: bool) -> bool {
    !emitted && kind.retryable()
}

fn profile_health_state(
    error: Option<AiErrorKind>,
    retry_after: Option<i64>,
    timestamp: i64,
) -> Option<(&'static str, Option<i64>)> {
    let state = match error {
        None => ("active", None),
        Some(AiErrorKind::CredentialInvalid) => ("invalid", None),
        Some(AiErrorKind::Auth | AiErrorKind::Permission | AiErrorKind::Region) => {
            ("cooldown", Some(timestamp + 5 * 60 * 1000))
        }
        // An hour is a guess about when an allowance resets. When the provider
        // states a time, that is the one thing anyone actually knows.
        Some(AiErrorKind::Quota) => (
            "quota",
            Some(timestamp + retry_after.unwrap_or(60 * 60 * 1000)),
        ),
        // A name the service does not have stays missing until the reader
        // picks another, and saving a new model clears this rest at once.
        Some(AiErrorKind::ModelNotFound) => ("cooldown", Some(timestamp + 60 * 60 * 1000)),
        // A limit that never says when it lifts: long enough not to hammer it,
        // short enough to notice a top-up without the reader's help.
        Some(AiErrorKind::StillBusy) => (
            "cooldown",
            Some(timestamp + retry_after.unwrap_or(10 * 60 * 1000)),
        ),
        Some(AiErrorKind::RateLimit) => (
            "cooldown",
            Some(timestamp + retry_after.unwrap_or(60 * 1000)),
        ),
        Some(
            AiErrorKind::Timeout
            | AiErrorKind::Network
            | AiErrorKind::Interrupted
            | AiErrorKind::Provider5xx
            | AiErrorKind::Protocol,
        ) => ("cooldown", Some(timestamp + 30 * 1000)),
        Some(AiErrorKind::Request | AiErrorKind::ContextTooLong | AiErrorKind::Policy) => {
            ("active", None)
        }
        Some(AiErrorKind::NotConfigured) => ("unavailable", None),
        Some(AiErrorKind::Cancelled) => return None,
    };
    Some(state)
}

/// The same verdict for one key, which differs where the failure is the
/// profile's and not the key's.
///
/// A profile with nothing configured is unavailable; a key cannot be the reason
/// nothing is configured, so it stays active and the next attempt reaches it.
/// The same goes for a missing model: the key is fine, and a key sidelined for
/// it would stay sidelined after the reader fixes the model name, because
/// saving a model resets the profile's rest but not its keys'.
fn credential_health_state(
    error: Option<AiErrorKind>,
    retry_after: Option<i64>,
    timestamp: i64,
) -> Option<(&'static str, Option<i64>)> {
    if error == Some(AiErrorKind::ModelNotFound) {
        return Some(("active", None));
    }
    match profile_health_state(error, retry_after, timestamp)? {
        ("unavailable", _) => Some(("active", None)),
        state => Some(state),
    }
}

async fn wait_cancelled(cancel: &mut watch::Receiver<bool>) {
    if cancel.changed().await.is_err() {
        std::future::pending::<()>().await;
    }
}

#[allow(clippy::too_many_arguments)]
async fn stream_wire<R: Runtime>(
    protocol: WireProtocol,
    app: &AppHandle<R>,
    profile: &AiProfile,
    base_url: &str,
    api_key: &str,
    messages: &[ChatMessage],
    event_name: &str,
    max_tokens: Option<u32>,
    effort: Option<&str>,
    emitted: Arc<AtomicBool>,
    usage: Arc<Mutex<Option<serde_json::Value>>>,
) -> AppResult<()> {
    match protocol {
        WireProtocol::Responses => {
            crate::ai::openai_responses::stream_chat(
                app,
                base_url,
                api_key,
                &profile.view.model,
                messages,
                None,
                event_name,
                effort,
                Some(profile.view.temperature),
                max_tokens,
                emitted,
                usage,
            )
            .await
        }
        WireProtocol::ChatCompletions => {
            crate::ai::openai_compat::stream_chat(
                app,
                base_url,
                api_key,
                &profile.view.model,
                profile.view.temperature,
                messages,
                (profile.view.provider == "ollama")
                    .then_some(profile.view.keep_alive.as_deref())
                    .flatten(),
                event_name,
                max_tokens,
                effort,
                emitted,
                usage,
            )
            .await
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn stream_openai_shaped<R: Runtime>(
    app: &AppHandle<R>,
    profile: &AiProfile,
    base_url: &str,
    api_key: &str,
    messages: &[ChatMessage],
    event_name: &str,
    max_tokens: Option<u32>,
    effort: Option<&str>,
    emitted: Arc<AtomicBool>,
    usage: Arc<Mutex<Option<serde_json::Value>>>,
) -> AppResult<()> {
    let explicit = match profile.view.api_mode.as_str() {
        "responses" => Some(WireProtocol::Responses),
        "chat_completions" => Some(WireProtocol::ChatCompletions),
        _ => None,
    };
    if let Some(protocol) = explicit {
        return stream_wire(
            protocol, app, profile, base_url, api_key, messages, event_name, max_tokens, effort,
            emitted, usage,
        )
        .await;
    }

    let key = protocol_cache_key(profile, base_url);
    let cached = protocol_cache()
        .lock()
        .ok()
        .and_then(|cache| cache.get(&key).copied());
    let mut rejected_protocol = None;
    if let Some(protocol) = cached {
        let result = stream_wire(
            protocol,
            app,
            profile,
            base_url,
            api_key,
            messages,
            event_name,
            max_tokens,
            effort,
            Arc::clone(&emitted),
            Arc::clone(&usage),
        )
        .await;
        if !matches!(&result, Err(error) if is_protocol_incompatible(error))
            || emitted.load(Ordering::Relaxed)
        {
            return result;
        }
        if let Ok(mut cache) = protocol_cache().lock() {
            if cache.get(&key) == Some(&protocol) {
                cache.remove(&key);
            }
        }
        rejected_protocol = Some(protocol);
    }

    let lock = protocol_locks()
        .lock()
        .map_err(|error| AppError::Other(error.to_string()))?
        .entry(key.clone())
        .or_insert_with(|| Arc::new(AsyncMutex::new(())))
        .clone();
    let _guard = lock.lock().await;
    if let Some(protocol) = protocol_cache()
        .lock()
        .ok()
        .and_then(|cache| cache.get(&key).copied())
    {
        return stream_wire(
            protocol, app, profile, base_url, api_key, messages, event_name, max_tokens, effort,
            emitted, usage,
        )
        .await;
    }

    let candidates = match rejected_protocol {
        Some(WireProtocol::ChatCompletions) => vec![WireProtocol::Responses],
        Some(WireProtocol::Responses) => vec![WireProtocol::ChatCompletions],
        None => vec![WireProtocol::ChatCompletions, WireProtocol::Responses],
    };
    for protocol in candidates {
        let result = stream_wire(
            protocol,
            app,
            profile,
            base_url,
            api_key,
            messages,
            event_name,
            max_tokens,
            effort,
            Arc::clone(&emitted),
            Arc::clone(&usage),
        )
        .await;
        match result {
            Ok(()) => {
                if let Ok(mut cache) = protocol_cache().lock() {
                    cache.insert(key.clone(), protocol);
                }
                return Ok(());
            }
            Err(error)
                if rejected_protocol.is_none()
                    && protocol == WireProtocol::ChatCompletions
                    && is_protocol_incompatible(&error)
                    && !emitted.load(Ordering::Relaxed) => {}
            Err(error) => return Err(error),
        }
    }
    Err(AppError::Ai("AI_PROTOCOL_INCOMPATIBLE".to_string()))
}

#[allow(clippy::too_many_arguments)]
async fn stream_once<R: Runtime>(
    app: &AppHandle<R>,
    profile: &AiProfile,
    api_key: &str,
    oauth_account_id: Option<&str>,
    messages: &[ChatMessage],
    event_name: &str,
    max_tokens: Option<u32>,
    effort: Option<&str>,
    // Anthropic-only: mark the system prompt and the last message with
    // `cache_control` so a multi-turn caller (quiz generation's two-phase
    // pipeline, see docs/impls/archive/cijuan-merge.md §二.6) reads its earlier turns
    // from Anthropic's prompt cache instead of paying for them again. Every
    // other provider ignores it — DeepSeek and friends cache automatically.
    cache_last_message: bool,
    emitted: Arc<AtomicBool>,
    usage: Arc<Mutex<Option<serde_json::Value>>>,
    cancel: &mut watch::Receiver<bool>,
) -> AppResult<()> {
    if *cancel.borrow() {
        return Err(AppError::Other("AI_REQUEST_CANCELLED".to_string()));
    }
    let max_tokens = answer_token_limit(profile, max_tokens);
    let base_url = resolve_base_url(&profile.view)?;
    let stream: Pin<Box<dyn Future<Output = AppResult<()>> + Send + '_>> =
        match profile.view.provider.as_str() {
            "anthropic" => Box::pin(crate::ai::anthropic::stream_chat(
                app,
                base_url,
                api_key,
                &profile.view.model,
                profile.view.temperature,
                messages,
                false,
                event_name,
                max_tokens,
                effort,
                cache_last_message,
                emitted,
                usage,
            )),
            _ if profile.view.auth_mode == "oauth" && profile.view.provider == "openai" => {
                Box::pin(crate::ai::openai_responses::stream_chat(
                    app,
                    "https://chatgpt.com/backend-api/codex/responses",
                    api_key,
                    &profile.view.model,
                    messages,
                    oauth_account_id,
                    event_name,
                    effort,
                    None,
                    None,
                    emitted,
                    usage,
                ))
            }
            _ => Box::pin(stream_openai_shaped(
                app, profile, base_url, api_key, messages, event_name, max_tokens, effort, emitted,
                usage,
            )),
        };
    tokio::select! {
        result = stream => result,
        _ = wait_cancelled(cancel) => {
            Err(AppError::Other("AI_REQUEST_CANCELLED".to_string()))
        }
    }
}

/// `stream_once`, plus the one-shot retry that drops an unsupported reasoning
/// effort. The retry is only safe before any token reached the frontend, so it
/// is gated on `emitted` exactly like credential failover is.
#[allow(clippy::too_many_arguments)]
async fn stream_once_with_effort_fallback_inner<R: Runtime>(
    app: &AppHandle<R>,
    db: &Db,
    profile: &AiProfile,
    api_key: &str,
    oauth_account_id: Option<&str>,
    messages: &[ChatMessage],
    event_name: &str,
    max_tokens: Option<u32>,
    effort: Option<&str>,
    persist_clear: bool,
    cache_last_message: bool,
    emitted: Arc<AtomicBool>,
    usage: Arc<Mutex<Option<serde_json::Value>>>,
    cancel: &mut watch::Receiver<bool>,
) -> AppResult<()> {
    let effort = effort.filter(|effort| endpoint_may_accept(db, profile, effort));
    let result = stream_once(
        app,
        profile,
        api_key,
        oauth_account_id,
        messages,
        event_name,
        max_tokens,
        effort,
        cache_last_message,
        Arc::clone(&emitted),
        Arc::clone(&usage),
        cancel,
    )
    .await;
    let Some(effort) = effort else {
        return result;
    };
    let Err(error) = &result else {
        return result;
    };
    if emitted.load(Ordering::Relaxed)
        || !handle_effort_rejection(app, db, profile, effort, error, persist_clear)
    {
        return result;
    }
    stream_once(
        app,
        profile,
        api_key,
        oauth_account_id,
        messages,
        event_name,
        max_tokens,
        None,
        cache_last_message,
        emitted,
        usage,
        cancel,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn stream_once_with_effort_fallback<R: Runtime>(
    app: &AppHandle<R>,
    db: &Db,
    profile: &AiProfile,
    api_key: &str,
    oauth_account_id: Option<&str>,
    messages: &[ChatMessage],
    event_name: &str,
    max_tokens: Option<u32>,
    effort: Option<&str>,
    persist_clear: bool,
    cache_last_message: bool,
    emitted: Arc<AtomicBool>,
    usage: Arc<Mutex<Option<serde_json::Value>>>,
    cancel: &mut watch::Receiver<bool>,
    background: bool,
) -> AppResult<()> {
    macro_rules! send {
        ($cancel:expr) => {
            stream_once_with_effort_fallback_inner(
                app,
                db,
                profile,
                api_key,
                oauth_account_id,
                messages,
                event_name,
                max_tokens,
                effort,
                persist_clear,
                cache_last_message,
                Arc::clone(&emitted),
                Arc::clone(&usage),
                $cancel,
            )
        };
    }
    if uses_local_model(&profile.view) {
        return tokio::time::timeout(crate::ai::TOTAL_REQUEST_TIMEOUT, send!(cancel))
            .await
            .map_err(|_| AppError::Ai("AI_TOTAL_TIMEOUT".to_string()))?;
    }
    // The service is what the provider counts: its address, the key or
    // account, and the model.
    let address = resolve_base_url(&profile.view).unwrap_or(profile.view.provider.as_str());
    let key = crate::ai::rate_limit::service_key(
        address,
        oauth_account_id.unwrap_or(api_key),
        &profile.view.model,
    );
    let began = Instant::now();
    let mut overload_retries = 0;
    let mut timeout_retried = false;
    let mut quick_retried = false;
    loop {
        let permit = crate::ai::rate_limit::acquire(Some(db), &key, background, cancel).await?;
        let (result, near_ceiling) = crate::ai::rate_limit::watching_headers(within_deadlines(
            send!(cancel),
            &emitted,
            background,
            DEADLINES,
        ))
        .await;
        let (result, slow_start) = result;
        if near_ceiling || slow_start {
            permit.near_ceiling();
        }
        let error = match result {
            Ok(()) => {
                permit.succeeded();
                return Ok(());
            }
            Err(error) => error,
        };
        if emitted.load(Ordering::Relaxed) || is_cancelled(&error) {
            return Err(error);
        }
        let retry_after = retry_after_ms(&error).map(|ms| Duration::from_millis(ms as u64));
        match classify_error(&error) {
            AiErrorKind::RateLimit => {
                let verdict = permit.rate_limited(retry_after);
                drop(permit);
                if verdict == crate::ai::rate_limit::Verdict::StillBusy
                    || (background
                        && began.elapsed() >= crate::ai::rate_limit::BACKGROUND_WAIT_BUDGET)
                {
                    return Err(still_busy(&error));
                }
                if background {
                    // Waits out the pause in `acquire`. Not a failure: the
                    // provider refused before doing any work, so nothing was
                    // billed and nothing is sent twice. The 自动分析 page says
                    // it slowed down (R3).
                    crate::ai::rate_limit::note_slowed(&profile.view.id, crate::time::now_ms());
                    continue;
                }
                match retry_after {
                    Some(wait)
                        if !quick_retried && wait <= crate::ai::rate_limit::FOREGROUND_WAIT_MAX =>
                    {
                        quick_retried = true;
                        tokio::select! {
                            _ = tokio::time::sleep(wait) => continue,
                            _ = wait_cancelled(cancel) => {
                                return Err(AppError::Other("AI_REQUEST_CANCELLED".to_string()));
                            }
                        }
                    }
                    _ => return Err(error),
                }
            }
            AiErrorKind::Provider5xx => {
                permit.overloaded(retry_after);
                drop(permit);
                if background && overload_retries < BACKGROUND_OVERLOAD_RETRIES {
                    overload_retries += 1;
                    // This request's own pause; a run of overloads also
                    // pauses the whole service in the throttle.
                    let wait = retry_after.unwrap_or(Duration::from_secs(1 << overload_retries));
                    tokio::select! {
                        _ = tokio::time::sleep(wait) => continue,
                        _ = wait_cancelled(cancel) => {
                            return Err(AppError::Other("AI_REQUEST_CANCELLED".to_string()));
                        }
                    }
                }
                return Err(error);
            }
            AiErrorKind::Timeout if background && !timeout_retried => {
                // May have been billed already, so once, and the throttle is
                // left alone: a slow answer is not a limit.
                timeout_retried = true;
                continue;
            }
            _ => return Err(error),
        }
    }
}

const BACKGROUND_OVERLOAD_RETRIES: u32 = 3;

/// The longest a background request may sit in the provider's queue before
/// its first token. DeepSeek holds a request up to ten minutes, sending
/// keep-alives meanwhile, rather than refusing it.
const BACKGROUND_FIRST_TOKEN_WAIT: Duration = Duration::from_secs(10 * 60);

#[derive(Clone, Copy)]
struct Deadlines {
    total: Duration,
    first_token: Duration,
    /// A first token later than this, from a background request, says the
    /// service queued it: it is full, so the throttle stops growing for a while.
    queued_after: Duration,
    tick: Duration,
}

const DEADLINES: Deadlines = Deadlines {
    total: crate::ai::TOTAL_REQUEST_TIMEOUT,
    first_token: BACKGROUND_FIRST_TOKEN_WAIT,
    queued_after: crate::ai::FIRST_BYTE_TIMEOUT,
    tick: Duration::from_secs(1),
};

/// `TOTAL_REQUEST_TIMEOUT` for an answer once it is coming. Before the first
/// token, background work waits up to `BACKGROUND_FIRST_TOKEN_WAIT` for the
/// provider's queue; a reader's request keeps the plain total.
///
/// Returns whether the first token was slow enough to mean a queue.
async fn within_deadlines<F: Future<Output = AppResult<()>>>(
    request: F,
    emitted: &AtomicBool,
    background: bool,
    limits: Deadlines,
) -> (AppResult<()>, bool) {
    let total = limits.total;
    let started = Instant::now();
    let mut first_token: Option<Instant> = None;
    tokio::pin!(request);
    loop {
        let deadline = match (background, first_token) {
            (true, None) => started + limits.first_token,
            (true, Some(at)) => at + total,
            (false, _) => started + total,
        };
        let tick = (Instant::now() + limits.tick).min(deadline);
        tokio::select! {
            result = &mut request => {
                let slow = background
                    && first_token.unwrap_or_else(Instant::now).duration_since(started) > limits.queued_after;
                return (result, slow);
            }
            _ = tokio::time::sleep_until(tick.into()) => {
                if first_token.is_none() && emitted.load(Ordering::Relaxed) {
                    first_token = Some(Instant::now());
                    continue;
                }
                if Instant::now() >= deadline {
                    return (Err(AppError::Ai("AI_TOTAL_TIMEOUT".to_string())), false);
                }
            }
        }
    }
}

/// The "still busy" failure, carrying the limit that ended it for the log.
fn still_busy(error: &AppError) -> AppError {
    AppError::Ai(format!("AI_STILL_BUSY {error}"))
}

/// How long one routed request may take in all. Background work waits out
/// limits and queues inside it, so it gets the wait budget on top.
fn route_deadline(origin: &str, feature: &str) -> Duration {
    if origin == "auto" || is_index_request(feature) {
        crate::ai::rate_limit::BACKGROUND_WAIT_BUDGET
            + BACKGROUND_FIRST_TOKEN_WAIT
            + crate::ai::TOTAL_REQUEST_TIMEOUT
    } else {
        crate::ai::TOTAL_REQUEST_TIMEOUT
    }
}

fn resolve_base_url(profile: &AiProfileView) -> AppResult<&str> {
    if let Some(configured) = profile
        .base_url
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        return Ok(configured);
    }
    match provider_default_base_url(&profile.provider) {
        Some(base_url) => Ok(base_url),
        None if profile.provider == "custom" => {
            Err(AppError::Other("AI_CUSTOM_BASE_URL_REQUIRED".to_string()))
        }
        None => Err(AppError::Other("AI_PROVIDER_UNSUPPORTED".to_string())),
    }
}

fn provider_default_base_url(provider: &str) -> Option<&'static str> {
    match provider {
        "openai" => Some("https://api.openai.com"),
        "anthropic" => Some("https://api.anthropic.com"),
        "ollama" => Some("http://localhost:11434"),
        "lmstudio" => Some("http://localhost:1234"),
        // DeepSeek speaks the OpenAI chat shape, so only the base URL and the
        // default model differ from `custom`. It exists as its own provider so
        // the preset keeps a stable identity after the user renames the
        // profile, which a label-only match would lose.
        "deepseek" => Some(DEEPSEEK_BASE_URL),
        _ => None,
    }
}

/// Published without a version segment, so `compat_endpoint` appends `/v1`.
pub(crate) const DEEPSEEK_BASE_URL: &str = "https://api.deepseek.com";

/// Mirrors `DEEPSEEK_DEFAULT_MODEL` in `settings/aiPresets.ts`. Only the
/// placeholder profile a fresh install is seeded with reads it here; a profile
/// the reader already saved is never rewritten from this.
pub(crate) const DEEPSEEK_DEFAULT_MODEL: &str = "deepseek-flash";

fn models_endpoint(profile: &AiProfileView) -> AppResult<String> {
    let base = resolve_base_url(profile)?.trim_end_matches('/');
    match profile.provider.as_str() {
        "ollama" => Ok(if base.ends_with("/api") {
            format!("{base}/tags")
        } else {
            format!("{base}/api/tags")
        }),
        // Anthropic pages its list, 20 models to a page unless asked for more;
        // one page of up to 1,000 keeps an older model from reading as gone.
        "anthropic" => Ok(format!("{}?limit=1000", crate::ai::compat_endpoint(base, "models"))),
        // LM Studio is OpenAI-shaped despite being a local, keyless provider —
        // it belongs with `custom` here, not with `ollama` above.
        "openai" | "custom" | "deepseek" | "lmstudio" => {
            Ok(crate::ai::compat_endpoint(base, "models"))
        }
        _ => Err(AppError::Other("AI_PROVIDER_UNSUPPORTED".to_string())),
    }
}

async fn read_json_limited(response: reqwest::Response) -> AppResult<serde_json::Value> {
    const MAX_BYTES: usize = 1024 * 1024;
    if response
        .content_length()
        .is_some_and(|length| length > MAX_BYTES as u64)
    {
        return Err(AppError::Other("AI_MODEL_LIST_TOO_LARGE".to_string()));
    }
    let mut bytes = Vec::new();
    let mut stream = response.bytes_stream();
    // Bound each read so a stalled endpoint can't hang "list models" (and the
    // settings UI spinner) indefinitely — the first-byte timeout only covers
    // the initial response, not a body that trickles or stops mid-stream.
    while let Some(chunk) = tokio::time::timeout(crate::ai::STREAM_IDLE_TIMEOUT, stream.next())
        .await
        .map_err(|_| AppError::Other("AI_MODEL_LIST_TIMEOUT".to_string()))?
    {
        let chunk = chunk.map_err(|error| AppError::Ai(error.to_string()))?;
        if bytes.len().saturating_add(chunk.len()) > MAX_BYTES {
            return Err(AppError::Other("AI_MODEL_LIST_TOO_LARGE".to_string()));
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).map_err(|_| AppError::Other("AI_MODEL_LIST_INVALID".to_string()))
}

/// `provider == "ollama"` is the only branch here: everything else, LM Studio
/// included, returns the OpenAI `{data:[{id}]}` shape and falls through to the
/// `else` arms below.
fn parse_model_ids(provider: &str, value: &serde_json::Value) -> AppResult<Vec<String>> {
    let values = if provider == "ollama" {
        value.get("models").and_then(serde_json::Value::as_array)
    } else {
        value.get("data").and_then(serde_json::Value::as_array)
    }
    .ok_or_else(|| AppError::Other("AI_MODEL_LIST_INVALID".to_string()))?;

    let mut models = BTreeSet::new();
    for item in values.iter().take(2_000) {
        let id = if provider == "ollama" {
            item.get("model")
                .or_else(|| item.get("name"))
                .and_then(serde_json::Value::as_str)
        } else {
            item.get("id").and_then(serde_json::Value::as_str)
        };
        if let Some(id) = id
            .map(str::trim)
            .filter(|id| !id.is_empty() && id.len() <= 256)
        {
            models.insert(id.to_string());
        }
    }
    if models.is_empty() {
        return Err(AppError::Other("AI_MODEL_LIST_EMPTY".to_string()));
    }
    Ok(models.into_iter().collect())
}

/// Model discovery for an OpenAI-shaped endpoint that is not an AI profile —
/// today the custom TTS service. Shares the profile path's byte cap, timeouts
/// and response parsing rather than growing a second implementation.
pub async fn list_openai_models(base_url: &str, api_key: &str) -> AppResult<Vec<String>> {
    let base = base_url.trim().trim_end_matches('/');
    if base.is_empty() {
        return Err(AppError::Other("AI_CUSTOM_BASE_URL_REQUIRED".to_string()));
    }
    let endpoint = crate::ai::compat_endpoint(base, "models");
    let mut request = crate::ai::http_client().get(&endpoint);
    if !api_key.trim().is_empty() {
        request = request.bearer_auth(api_key.trim());
    }
    let response = tokio::time::timeout(crate::ai::FIRST_BYTE_TIMEOUT, request.send())
        .await
        .map_err(|_| AppError::Ai("AI_FIRST_BYTE_TIMEOUT".to_string()))?
        .map_err(|error| AppError::Ai(error.to_string()))?;
    if !response.status().is_success() {
        return Err(crate::ai::http_status_error("model-list", response).await);
    }
    let value = read_json_limited(response).await?;
    parse_model_ids("openai", &value)
}

async fn list_models_once(
    profile: &AiProfile,
    endpoint: &str,
    api_key: Option<&str>,
) -> AppResult<Vec<String>> {
    let mut request = crate::ai::http_client().get(endpoint);
    if let Some(key) = api_key {
        request = if profile.view.provider == "anthropic" {
            request
                .header("x-api-key", key)
                .header("anthropic-version", "2023-06-01")
        } else {
            request.bearer_auth(key)
        };
    }
    let response = tokio::time::timeout(crate::ai::FIRST_BYTE_TIMEOUT, request.send())
        .await
        .map_err(|_| AppError::Ai("AI_FIRST_BYTE_TIMEOUT".to_string()))?
        .map_err(|error| AppError::Ai(error.to_string()))?;
    if !response.status().is_success() {
        return Err(crate::ai::http_status_error("model-list", response).await);
    }
    let value = read_json_limited(response).await?;
    parse_model_ids(&profile.view.provider, &value)
}

pub async fn list_models(
    db: &Db,
    secrets: &Secrets,
    profile_id: &str,
    provider: String,
    auth_mode: String,
    base_url: Option<String>,
) -> AppResult<Vec<String>> {
    let mut profile = profile_by_id(db, profile_id)?;
    let (_, provider, auth_mode, base_url, _, _, _, _) = normalize_profile_config(
        profile.view.label.clone(),
        provider,
        auth_mode,
        base_url,
        profile.view.api_mode.clone(),
        profile.view.model.clone(),
        profile.view.temperature,
        profile.view.keep_alive.clone(),
    )?;
    profile.view.provider = provider;
    profile.view.auth_mode = auth_mode;
    profile.view.base_url = base_url;

    if profile.view.auth_mode == "oauth" {
        return Err(AppError::Other("AI_MODEL_LIST_UNSUPPORTED".to_string()));
    }

    // Model discovery is an explicit settings action. Use enabled credentials
    // even when inference health put them in cooldown, but do not mutate that
    // health here: a provider may deny or omit `/models` while inference still
    // works, and this request may be probing an unsaved URL/provider draft.
    let endpoint = models_endpoint(&profile.view)?;
    if is_keyless_local_provider(&profile.view.provider) {
        return list_models_once(&profile, &endpoint, None).await;
    }

    let candidates: Vec<_> = all_credentials_for(db, profile_id)?
        .into_iter()
        .filter(|credential| credential.view.enabled)
        .collect();
    if candidates.is_empty() {
        return Err(AppError::Other("AI_NO_USABLE_KEYS".to_string()));
    }

    let mut last_error = None;
    for credential in candidates {
        let Some(key) = secrets
            .get(&credential.secret_ref)?
            .filter(|value| !value.trim().is_empty())
        else {
            last_error = Some(AppError::Other("AI_CREDENTIAL_UNAVAILABLE".to_string()));
            continue;
        };

        match list_models_once(&profile, &endpoint, Some(&key)).await {
            Ok(models) => return Ok(models),
            Err(error) => {
                let kind = classify_error(&error);
                if !kind.retryable() {
                    return Err(error);
                }
                log::warn!(
                    "ai router: profile={} credential={} model discovery failed kind={}, trying next candidate",
                    profile.view.id,
                    credential.view.id,
                    kind.as_str()
                );
                last_error = Some(error);
            }
        }
    }
    Err(last_error.unwrap_or_else(|| AppError::Other("AI_NO_USABLE_KEYS".to_string())))
}

#[allow(clippy::too_many_arguments)]
pub async fn stream_with_failover<R: Runtime>(
    app: &AppHandle<R>,
    db: &Db,
    secrets: &Secrets,
    messages: &[ChatMessage],
    event_name: &str,
    max_tokens: Option<u32>,
    purpose: AiRequestPurpose,
    retry: AiRetryMode,
    request_id: Option<&str>,
    origin: &str,
    feature: &str,
) -> AppResult<()> {
    stream_with_failover_cached(
        app, db, secrets, messages, event_name, max_tokens, purpose, retry, request_id, origin,
        feature, false,
    )
    .await
}

/// Same as `stream_with_failover`, but with an explicit per-call prompt-cache
/// flag. Pass `cache_last_message: true` on paths where the conversation history
/// is long and the final assistant turn is stable enough to be a shared prefix —
/// e.g., the chat path after the first turn.
#[allow(clippy::too_many_arguments)]
pub async fn stream_with_failover_cached<R: Runtime>(
    app: &AppHandle<R>,
    db: &Db,
    secrets: &Secrets,
    messages: &[ChatMessage],
    event_name: &str,
    max_tokens: Option<u32>,
    purpose: AiRequestPurpose,
    retry: AiRetryMode,
    request_id: Option<&str>,
    origin: &str,
    feature: &str,
    cache_last_message: bool,
) -> AppResult<()> {
    let mut cancel = request_id
        .map(subscribe_request)
        .unwrap_or_else(|| watch::channel(false).1);
    let result = tokio::time::timeout(
        route_deadline(origin, feature),
        stream_with_failover_inner(
            app,
            db,
            secrets,
            messages,
            event_name,
            max_tokens,
            purpose,
            retry,
            origin,
            feature,
            cache_last_message,
            None,
            &mut cancel,
        ),
    )
    .await
    .map_err(|_| AppError::Ai("AI_TOTAL_TIMEOUT".to_string()))
    .and_then(|result| result);
    if let Some(id) = request_id {
        finish_request(id);
    }
    result.map(|_| ())
}

/// Run the same routed stream without exposing its token event name to the
/// frontend. Existing provider adapters emit through `AppHandle`, so a private
/// per-request listener collects those deltas until the adapters can be moved
/// to a provider-neutral sink.
///
/// Same as `complete_with_failover_cached`, but without the per-call prompt-cache
/// flag. Most callers don't need to mark the last message for Anthropic
/// prompt-cache `cache_control`; use `complete_with_failover_cached` directly
/// if you do.
#[allow(clippy::too_many_arguments)]
pub async fn complete_with_failover<R: Runtime>(
    app: &AppHandle<R>,
    db: &Db,
    secrets: &Secrets,
    messages: &[ChatMessage],
    max_tokens: Option<u32>,
    purpose: AiRequestPurpose,
    retry: AiRetryMode,
    request_id: Option<&str>,
    forward_event_name: Option<&str>,
    origin: &str,
    feature: &str,
) -> AppResult<AiCompletion> {
    complete_with_failover_cached(
        app,
        db,
        secrets,
        messages,
        max_tokens,
        purpose,
        retry,
        request_id,
        forward_event_name,
        origin,
        feature,
        false,
        None,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn complete_with_failover_cached<R: Runtime>(
    app: &AppHandle<R>,
    db: &Db,
    secrets: &Secrets,
    messages: &[ChatMessage],
    max_tokens: Option<u32>,
    purpose: AiRequestPurpose,
    retry: AiRetryMode,
    request_id: Option<&str>,
    forward_event_name: Option<&str>,
    origin: &str,
    feature: &str,
    // Marks the last message (and the stable system prompt, if present) with
    // Anthropic prompt-cache `cache_control` for this one call. Only the
    // Anthropic channel honors it — OpenAI-compatible and OAuth channels
    // auto-cache and silently ignore the flag, by construction (it is never
    // threaded into their request builders).
    cache_last_message: bool,
    // Forces this one call onto a single `ai_profiles` row instead of
    // priority+failover routing — `Some(id)` fails fast with
    // `AI_PROFILE_NOT_AVAILABLE` if `id` is not enabled. `None` is the
    // routing every caller had before this parameter existed.
    pinned_profile_id: Option<&str>,
) -> AppResult<AiCompletion> {
    let event_name = format!("ai-internal-completion-{}", uuid::Uuid::new_v4());
    let output = Arc::new(Mutex::new(String::new()));
    let first_token_ms = Arc::new(Mutex::new(None));
    let started = Instant::now();
    let listener_output = Arc::clone(&output);
    let listener_first_token = Arc::clone(&first_token_ms);
    let _forwarded = forward_event_name.map(|forwarded| ForwardedEvent::remember(&event_name, forwarded));
    let forward_event_name = forward_event_name.map(str::to_string);
    let forward_app = app.clone();
    // Collected in-process, not over the event bus: see `chunk_sink`.
    let collector = crate::ai::chunk_sink::collect(&event_name, move |chunk| {
        if let Some(event_name) = forward_event_name.as_deref() {
            let _ = forward_app.emit(event_name, chunk);
        }
        if chunk.done || chunk.delta.is_empty() {
            return;
        }
        if let Ok(mut first) = listener_first_token.lock() {
            first.get_or_insert_with(|| started.elapsed().as_millis() as u64);
        }
        if let Ok(mut text) = listener_output.lock() {
            text.push_str(&chunk.delta);
        }
    });

    let mut cancel = request_id
        .map(subscribe_request)
        .unwrap_or_else(|| watch::channel(false).1);
    let routed = tokio::time::timeout(
        route_deadline(origin, feature),
        stream_with_failover_inner(
            app,
            db,
            secrets,
            messages,
            &event_name,
            max_tokens,
            purpose,
            retry,
            origin,
            feature,
            cache_last_message,
            pinned_profile_id,
            &mut cancel,
        ),
    )
    .await
    .map_err(|_| AppError::Ai("AI_TOTAL_TIMEOUT".to_string()))
    .and_then(|result| result);
    drop(collector);
    if let Some(id) = request_id {
        finish_request(id);
    }

    let profile = routed?;
    let total_ms = started.elapsed().as_millis() as u64;
    let text = output
        .lock()
        .map_err(|error| AppError::Other(error.to_string()))?
        .clone();
    let first_token_ms = *first_token_ms
        .lock()
        .map_err(|error| AppError::Other(error.to_string()))?;
    Ok(AiCompletion {
        text,
        profile_id: profile.id,
        provider: profile.provider,
        model: profile.model,
        first_token_ms,
        total_ms,
    })
}

#[allow(clippy::too_many_arguments)]
async fn stream_with_profile_inner<R: Runtime>(
    app: &AppHandle<R>,
    db: &Db,
    secrets: &Secrets,
    profile_id: &str,
    messages: &[ChatMessage],
    event_name: &str,
    max_tokens: Option<u32>,
    origin: &str,
    feature: &str,
    cancel: &mut watch::Receiver<bool>,
) -> AppResult<AiProfileView> {
    let profile = profile_by_id(db, profile_id)?;
    if !profile.view.enabled {
        return Err(AppError::Other("AI_PROFILE_DISABLED".to_string()));
    }
    // Counted once per logical request, before any provider attempt below —
    // this path has no cross-profile failover, but OAuth/Ollama each retry
    // internally (`stream_once_with_effort_fallback`), and that retry must
    // not multiply the count either.
    crate::ai::request_counts::record(db, origin, feature);
    // This path is background work against a model the user pinned by hand
    // (currently only book summaries), so the effort only rides along when the
    // profile opted every feature in.
    let effort = effort_for(&profile.view, AiRequestPurpose::Utility);
    if profile.view.auth_mode == "oauth" && profile.view.provider == "openai" {
        let (token, account_id) = crate::ai::oauth::get_valid_token(secrets).await?;
        let started = Instant::now();
        let usage = Arc::new(Mutex::new(None::<serde_json::Value>));
        let result = stream_once_with_effort_fallback(
            app,
            db,
            &profile,
            &token,
            account_id.as_deref(),
            messages,
            event_name,
            max_tokens,
            effort,
            true,
            false,
            Arc::new(AtomicBool::new(false)),
            Arc::clone(&usage),
            cancel,
            origin == "auto" || is_index_request(feature),
        )
        .await;
        record_profile_attempt(db, &profile, &result, started.elapsed().as_millis() as u64);
        if result.is_ok() {
            crate::ai::usage::record(
                db,
                usage.lock().ok().and_then(|mut guard| guard.take()),
                &profile.view.provider,
                &profile.view.model,
                origin,
                feature,
            );
        }
        result?;
        return Ok(profile.view);
    }
    if is_keyless_local_provider(&profile.view.provider) {
        let started = Instant::now();
        let usage = Arc::new(Mutex::new(None::<serde_json::Value>));
        let result = stream_once_with_effort_fallback(
            app,
            db,
            &profile,
            "",
            None,
            messages,
            event_name,
            max_tokens,
            effort,
            true,
            false,
            Arc::new(AtomicBool::new(false)),
            Arc::clone(&usage),
            cancel,
            origin == "auto" || is_index_request(feature),
        )
        .await;
        record_profile_attempt(db, &profile, &result, started.elapsed().as_millis() as u64);
        if result.is_ok() {
            crate::ai::usage::record(
                db,
                usage.lock().ok().and_then(|mut guard| guard.take()),
                &profile.view.provider,
                &profile.view.model,
                origin,
                feature,
            );
        }
        result?;
        return Ok(profile.view);
    }
    let mut last_error = None;
    let profile_started = Instant::now();
    let mut profile_failure = None;
    for credential in credentials_for(db, profile_id, now_ms())? {
        let Some(key) = secrets
            .get(&credential.secret_ref)?
            .filter(|value| !value.trim().is_empty())
        else {
            continue;
        };
        let emitted = Arc::new(AtomicBool::new(false));
        let usage = Arc::new(Mutex::new(None::<serde_json::Value>));
        match stream_once_with_effort_fallback(
            app,
            db,
            &profile,
            &key,
            None,
            messages,
            event_name,
            max_tokens,
            effort,
            true,
            false,
            Arc::clone(&emitted),
            Arc::clone(&usage),
            cancel,
            origin == "auto" || is_index_request(feature),
        )
        .await
        {
            Ok(()) => {
                update_credential_health(db, &credential, None, None);
                update_profile_health(
                    db,
                    &profile,
                    None,
                    None,
                    Some(profile_started.elapsed().as_millis() as u64),
                );
                recover_service(db, secrets, &profile.view);
                crate::ai::usage::record(
                    db,
                    usage.lock().ok().and_then(|mut guard| guard.take()),
                    &profile.view.provider,
                    &profile.view.model,
                    origin,
                    feature,
                );
                return Ok(profile.view);
            }
            Err(error) if is_cancelled(&error) => return Err(error),
            Err(error) => {
                let kind = classify_error(&error);
                let retry_after = retry_after_ms(&error);
                update_credential_health(db, &credential, Some(kind), retry_after);
                profile_failure = Some((kind, retry_after));
                // The same two stopping conditions the routed path applies. The
                // second one matters more here than there: `complete_with_profile`
                // accumulates every delta into one buffer for the whole call, so a
                // key swapped in after output has already landed appends a second
                // copy of the answer to the first one's half.
                // See the routed path: `kind` alone cannot say what went wrong,
                // because `network` is where everything unrecognized lands.
                let detail = sanitized_error_detail(&error, Some(key.as_str()));
                if !may_continue_after(kind, emitted.load(Ordering::Relaxed)) {
                    update_profile_health(
                        db,
                        &profile,
                        Some(kind),
                        retry_after,
                        Some(profile_started.elapsed().as_millis() as u64),
                    );
                    log::warn!(
                        "ai router: profile={} credential={} failed kind={} detail={detail}, giving up",
                        profile.view.id,
                        credential.view.id,
                        kind.as_str()
                    );
                    return Err(error);
                }
                log::warn!(
                    "ai router: profile={} credential={} failed kind={} detail={detail}, trying next candidate",
                    profile.view.id,
                    credential.view.id,
                    kind.as_str()
                );
                last_error = Some(error);
            }
        }
    }
    if let Some((kind, retry_after)) = profile_failure {
        update_profile_health(
            db,
            &profile,
            Some(kind),
            retry_after,
            Some(profile_started.elapsed().as_millis() as u64),
        );
    }
    Err(last_error.unwrap_or_else(|| AppError::Other("AI_NO_USABLE_KEYS".to_string())))
}

/// Record one whole-profile attempt on a path that has no credential layer to
/// fail over through (OAuth, Ollama).
///
/// This is inference against a saved profile, so its failures belong in the
/// profile's health exactly as the routed path records them. `list_models`
/// deliberately does not record health, but that probes an endpoint a provider
/// may deny while inference still works — this is the inference.
fn record_profile_attempt(db: &Db, profile: &AiProfile, result: &AppResult<()>, latency_ms: u64) {
    let error = result.as_ref().err();
    update_profile_health(
        db,
        profile,
        error.map(classify_error),
        error.and_then(retry_after_ms),
        Some(latency_ms),
    );
}

#[allow(clippy::too_many_arguments)]
pub async fn complete_with_profile<R: Runtime>(
    app: &AppHandle<R>,
    db: &Db,
    secrets: &Secrets,
    profile_id: &str,
    messages: &[ChatMessage],
    max_tokens: Option<u32>,
    request_id: Option<&str>,
    origin: &str,
    feature: &str,
) -> AppResult<AiCompletion> {
    let event_name = format!("ai-internal-profile-completion-{}", uuid::Uuid::new_v4());
    let output = Arc::new(Mutex::new(String::new()));
    let listener_output = Arc::clone(&output);
    // Collected in-process, not over the event bus: see `chunk_sink`.
    let collector = crate::ai::chunk_sink::collect(&event_name, move |chunk| {
        if !chunk.done && !chunk.delta.is_empty() {
            if let Ok(mut text) = listener_output.lock() {
                text.push_str(&chunk.delta);
            }
        }
    });
    let started = Instant::now();
    let mut cancel = request_id
        .map(subscribe_request)
        .unwrap_or_else(|| watch::channel(false).1);
    let routed = tokio::time::timeout(
        route_deadline(origin, feature),
        stream_with_profile_inner(
            app,
            db,
            secrets,
            profile_id,
            messages,
            &event_name,
            max_tokens,
            origin,
            feature,
            &mut cancel,
        ),
    )
    .await
    .map_err(|_| AppError::Ai("AI_TOTAL_TIMEOUT".to_string()))
    .and_then(|result| result);
    drop(collector);
    if let Some(id) = request_id {
        finish_request(id);
    }
    let profile = routed?;
    let text = output
        .lock()
        .map_err(|error| AppError::Other(error.to_string()))?
        .clone();
    Ok(AiCompletion {
        text,
        profile_id: profile.id,
        provider: profile.provider,
        model: profile.model,
        first_token_ms: None,
        total_ms: started.elapsed().as_millis() as u64,
    })
}

/// The token cap that may actually be sent to a provider.
///
/// A cap bounds the answer only on Anthropic, which requires the field. On an
/// OpenAI-compatible endpoint it bounds the reasoning too, so a reasoning model
/// spends the whole budget thinking and returns `finish_reason: length` with an
/// empty answer — the caller gets nothing at all rather than the short answer
/// the cap asked for. (Measured against `deepseek-v4-flash`: a 1536-token cap
/// produced 0 content characters and ~6.7k reasoning characters; unset, the same
/// request answered in full.) Some gateways reject the field outright. Brevity
/// there has to come from the prompt, which is what grounded chat, sentence
/// explanation and the connection probe already rely on.
fn answer_token_limit(profile: &AiProfile, requested: Option<u32>) -> Option<u32> {
    (profile.view.provider == "anthropic")
        .then_some(requested)
        .flatten()
}

fn connection_test_token_limit(profile: &AiProfile) -> Option<u32> {
    // Anthropic requires a limit and accepts this small value; everywhere else
    // the probe sends no cap, for the reason above.
    answer_token_limit(profile, Some(64))
}

/// One thing the route can try against a profile.
///
/// The distinction is not the provider but whether there is a credential row
/// behind the secret: an OAuth token and Ollama's empty key belong to the
/// profile as a whole, so a failure has nowhere per-key to be recorded, while
/// an API key has its own health and its own place in the order.
enum Attempt {
    Direct {
        key: String,
        account_id: Option<String>,
    },
    Credential(AiCredential),
}

#[allow(clippy::too_many_arguments)]
async fn stream_with_failover_inner<R: Runtime>(
    app: &AppHandle<R>,
    db: &Db,
    secrets: &Secrets,
    messages: &[ChatMessage],
    event_name: &str,
    max_tokens: Option<u32>,
    purpose: AiRequestPurpose,
    retry: AiRetryMode,
    origin: &str,
    feature: &str,
    cache_last_message: bool,
    // Some(id) restricts this whole call to one `ai_profiles` row — no
    // failover to any other profile, though that one profile's own
    // cooldown/credential retries below still run. See `pin_profile`.
    // `None` routes by purpose: see `role_route`.
    pinned_profile_id: Option<&str>,
    cancel: &mut watch::Receiver<bool>,
) -> AppResult<AiProfileView> {
    let enabled_profiles = request_profiles(db, purpose, pinned_profile_id)?;
    if enabled_profiles.is_empty() {
        return Err(AppError::Other("AI_NOT_CONFIGURED".to_string()));
    }
    let (mut profiles, timestamp) = route_for_request(db, &enabled_profiles, retry)?;
    if profiles.is_empty() {
        return Err(empty_route_error(db, &enabled_profiles, timestamp)?);
    }
    // A cooldown is not a lock for someone waiting on an answer: when every
    // model rests, the request goes out anyway (`route_for_request`). Work
    // nobody started is different. A model resting for a reason only the
    // reader can fix would refuse every request of the batch, so it is left
    // out, and with nothing else to ask the request fails here with that
    // reason: the job stops (`stops_batch`) and the 自动分析 page says why.
    if origin == "auto" {
        let checked_at = now_ms();
        let mut held = RouteFailures::default();
        profiles.retain(|profile| match held_for_the_reader(profile, checked_at) {
            Some(kind) => {
                held.record(&profile.view, kind, None, profile.view.cooldown_until);
                false
            }
            None => true,
        });
        if profiles.is_empty() {
            let kind = held
                .0
                .first()
                .map(|failure| failure.kind.clone())
                .unwrap_or_default();
            return Err(held.finish(&kind, AppError::Other("AI_KEYS_COOLING_DOWN".to_string())));
        }
    }
    // Counted once per logical request, before any per-profile/per-credential
    // attempt below — cross-provider or cross-credential failover inside this
    // one invocation must not multiply the count. Nothing is counted above
    // this point: a request that never had a routable profile never reached
    // the user as an answer, so it should not read as one either.
    crate::ai::request_counts::record(db, origin, feature);

    let mut last_error = None;
    let mut last_kind = AiErrorKind::Network.as_str();
    let mut failures = RouteFailures::default();
    let mut configured_credentials = Vec::new();
    // The model the user expected to answer: whatever the route puts first
    // among the models still in play. Anything else that answers is a switch.
    let expected = profiles.first().map(|profile| profile.view.clone());

    for profile in profiles {
        // What this profile offers the route to try, in order. A profile that
        // authenticates as a whole offers exactly one thing and has no per-key
        // health to record; an API-key profile offers each usable key, and its
        // secret is fetched only when the route actually reaches it — reading
        // the keychain for a key the first one made unnecessary is not free.
        let attempts = if authenticates_without_keys(&profile.view) {
            if is_keyless_local_provider(&profile.view.provider) {
                vec![Attempt::Direct {
                    key: String::new(),
                    account_id: None,
                }]
            } else {
                match crate::ai::oauth::get_valid_token(secrets).await {
                    Ok((token, account_id)) => vec![Attempt::Direct {
                        key: token,
                        account_id,
                    }],
                    Err(error) => {
                        let kind = classify_error(&error);
                        update_profile_health(
                            db,
                            &profile,
                            Some(kind),
                            retry_after_ms(&error),
                            None,
                        );
                        if is_cancelled(&error) {
                            return Err(error);
                        }
                        failures.record_error(&profile.view, &error, kind);
                        if !kind.retryable() {
                            return Err(failures.finish(kind.as_str(), error));
                        }
                        log::warn!(
                            "ai router: profile={} oauth unavailable, trying next profile",
                            profile.view.id
                        );
                        last_error = Some(error);
                        last_kind = kind.as_str();
                        continue;
                    }
                }
            }
        } else {
            configured_credentials.extend(all_credentials_for(db, &profile.view.id)?);
            credentials_for(db, &profile.view.id, timestamp)?
                .into_iter()
                .map(Attempt::Credential)
                .collect()
        };

        let profile_started = Instant::now();
        let mut profile_failure = None;
        for attempt in attempts {
            let (key, account_id, credential) = match attempt {
                Attempt::Direct { key, account_id } => (key, account_id, None),
                Attempt::Credential(credential) => {
                    let Some(key) = secrets
                        .get(&credential.secret_ref)?
                        .filter(|value| !value.trim().is_empty())
                    else {
                        // The row says there is a key and the keychain says
                        // otherwise. Nothing to send, so nothing to time.
                        update_credential_health(
                            db,
                            &credential,
                            Some(AiErrorKind::CredentialInvalid),
                            None,
                        );
                        profile_failure = Some((AiErrorKind::CredentialInvalid, None));
                        failures.record(&profile.view, "key_missing", None, None);
                        last_error = Some(AppError::Other("AI_CREDENTIAL_UNAVAILABLE".to_string()));
                        last_kind = "key_missing";
                        continue;
                    };
                    (key, None, Some(credential))
                }
            };
            let emitted = Arc::new(AtomicBool::new(false));
            let usage = Arc::new(Mutex::new(None::<serde_json::Value>));
            let result = stream_once_with_effort_fallback(
                app,
                db,
                &profile,
                &key,
                account_id.as_deref(),
                messages,
                event_name,
                max_tokens,
                effort_for(&profile.view, purpose),
                true,
                cache_last_message,
                Arc::clone(&emitted),
                Arc::clone(&usage),
                cancel,
                origin == "auto" || is_index_request(feature),
            )
            .await;
            // Measured from the profile's first attempt, not this one: the
            // settings page shows one latency per model, and what the reader
            // waited for is the whole time the profile held the request.
            let latency = profile_started.elapsed().as_millis() as u64;
            match result {
                Ok(()) => {
                    if let Some(credential) = &credential {
                        update_credential_health(db, credential, None, None);
                    }
                    update_profile_health(db, &profile, None, None, Some(latency));
                    recover_service(db, secrets, &profile.view);
                    let reason = expected
                        .as_ref()
                        .and_then(|expected| failures.kind_of(&expected.id));
                    emit_route_fallback(
                        app,
                        db,
                        expected.as_ref(),
                        &profile.view,
                        reason.as_deref(),
                        event_name,
                        origin,
                    );
                    crate::ai::usage::record(
                        db,
                        usage.lock().ok().and_then(|mut guard| guard.take()),
                        &profile.view.provider,
                        &profile.view.model,
                        origin,
                        feature,
                    );
                    return Ok(profile.view.clone());
                }
                Err(error) => {
                    if is_cancelled(&error) {
                        return Err(error);
                    }
                    let kind = classify_error(&error);
                    let retry_after = retry_after_ms(&error);
                    if let Some(credential) = &credential {
                        update_credential_health(db, credential, Some(kind), retry_after);
                    }
                    profile_failure = Some((kind, retry_after));
                    failures.record_error(&profile.view, &error, kind);
                    // The detail rides along with the kind: `network` is the
                    // fallback class for anything unrecognized, so the kind
                    // alone cannot tell a dropped connection from a provider
                    // error frame — and the reader's own report is "it failed",
                    // which leaves the log as the only account of why.
                    let detail = sanitized_error_detail(&error, Some(key.as_str()));
                    let credential_id = credential
                        .as_ref()
                        .map_or("-", |credential| credential.view.id.as_str());
                    if !may_continue_after(kind, emitted.load(Ordering::Relaxed)) {
                        update_profile_health(db, &profile, Some(kind), retry_after, Some(latency));
                        log::warn!(
                            "ai router: profile={} credential={} failed kind={} detail={detail}, giving up",
                            profile.view.id,
                            credential_id,
                            kind.as_str()
                        );
                        return Err(failures.finish(kind.as_str(), error));
                    }
                    log::warn!(
                        "ai router: profile={} credential={} failed kind={} detail={detail}, trying next candidate",
                        profile.view.id,
                        credential_id,
                        kind.as_str()
                    );
                    last_error = Some(error);
                    last_kind = kind.as_str();
                }
            }
        }
        if let Some((kind, retry_after)) = profile_failure {
            update_profile_health(
                db,
                &profile,
                Some(kind),
                retry_after,
                Some(profile_started.elapsed().as_millis() as u64),
            );
        }
    }

    if let Some(error) = last_error {
        return Err(failures.finish(last_kind, error));
    }

    // Reaching here means every model in the route offered a key and none of
    // them raised an error worth keeping — which the filtering above makes hard
    // to arrange. Answer from the keys anyway rather than inventing a reason.
    Err(no_usable_key_error(&configured_credentials))
}

pub fn list_credentials(db: &Db, profile_id: Option<&str>) -> AppResult<Vec<AiCredentialView>> {
    let profile_id = match profile_id {
        Some(id) => profile_by_id(db, id)?.view.id,
        None => active_profile(db)?.view.id,
    };
    all_credentials_for(db, &profile_id)
        .map(|items| items.into_iter().map(|item| item.view).collect())
}

/// `list_credentials`, saying for each key whether it is on this device.
/// Reads only whether a row exists in `secrets.db`, never the key.
pub fn list_credentials_here(
    db: &Db,
    secrets: &Secrets,
    profile_id: Option<&str>,
) -> AppResult<Vec<AiCredentialView>> {
    let profile_id = match profile_id {
        Some(id) => profile_by_id(db, id)?.view.id,
        None => active_profile(db)?.view.id,
    };
    Ok(all_credentials_for(db, &profile_id)?
        .into_iter()
        .map(|item| AiCredentialView {
            on_this_device: secrets.has_stored_secret_metadata(&item.secret_ref),
            ..item.view
        })
        .collect())
}

pub fn active_profile_view(db: &Db) -> AppResult<AiProfileView> {
    Ok(active_profile(db)?.view)
}

/// Return the active API-key profile as an OpenAI-compatible embedding source.
/// Anthropic and OAuth/CLI routes do not provide a compatible embeddings API.
pub(crate) fn embedding_source(
    db: &Db,
    secrets: &Secrets,
) -> AppResult<Option<crate::ai::grounding::vector::EmbeddingSource>> {
    let explicit = {
        let conn = db.reader();
        let get = |key: &str| -> Option<String> {
            conn.query_row(
                "SELECT value FROM settings WHERE key = ?1",
                params![key],
                |row| row.get(0),
            )
            .ok()
        };
        (get("ai_embedding_configured") == Some("true".to_string())).then(|| {
            (
                get("ai_embedding_endpoint"),
                get("ai_embedding_model"),
                get("ai_embedding_dimensions").and_then(|value| value.parse::<usize>().ok()),
            )
        })
    };
    if let Some((Some(endpoint), Some(model), Some(dimensions))) = explicit {
        return Ok(Some(crate::ai::grounding::vector::EmbeddingSource {
            profile_id: "explicit".to_string(),
            endpoint,
            model,
            api_key: secrets.get(crate::ai::grounding::vector::EMBEDDING_SECRET_REF)?,
            dimensions,
        }));
    }
    let profile = match active_profile(db) {
        Ok(profile) => profile,
        Err(AppError::Other(code)) if code == "AI_NOT_CONFIGURED" => return Ok(None),
        Err(error) => return Err(error),
    };
    if profile.view.auth_mode != "api_key"
        || !matches!(profile.view.provider.as_str(), "openai" | "custom")
    {
        return Ok(None);
    }
    let Some(credential) = credentials_for(db, &profile.view.id, now_ms())?
        .into_iter()
        .next()
    else {
        return Ok(None);
    };
    let Some(api_key) = secrets.get(&credential.secret_ref)? else {
        return Ok(None);
    };
    if api_key.trim().is_empty() {
        return Ok(None);
    }
    let endpoint = crate::ai::compat_endpoint(resolve_base_url(&profile.view)?, "embeddings");
    Ok(Some(crate::ai::grounding::vector::EmbeddingSource {
        profile_id: profile.view.id.clone(),
        endpoint,
        model: crate::ai::grounding::vector::DEFAULT_EMBEDDING_MODEL.to_string(),
        api_key: Some(api_key),
        dimensions: crate::ai::grounding::vector::DEFAULT_EMBEDDING_DIMENSIONS,
    }))
}

pub fn list_profiles(db: &Db) -> AppResult<Vec<AiProfileView>> {
    profiles(db, false).map(|items| items.into_iter().map(|item| item.view).collect())
}

#[allow(clippy::too_many_arguments)]
fn normalize_profile_config(
    label: String,
    provider: String,
    auth_mode: String,
    base_url: Option<String>,
    api_mode: String,
    model: String,
    temperature: f64,
    keep_alive: Option<String>,
) -> AppResult<NormalizedProfileConfig> {
    let label = label.trim().to_string();
    let provider = provider.trim().to_ascii_lowercase();
    let auth_mode = auth_mode.trim().to_ascii_lowercase();
    let api_mode = api_mode.trim().to_ascii_lowercase();
    // A model name or address pasted from a web page can carry zero-width
    // characters, which `trim` keeps and every request then fails on.
    let model = without_invisible(&model).trim().to_string();
    let base_url = base_url
        .map(|value| without_invisible(&value).trim().to_string())
        .filter(|value| !value.is_empty());
    let keep_alive = keep_alive
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());

    if label.is_empty() || label.chars().count() > 100 {
        return Err(AppError::Other("AI_PROFILE_LABEL_INVALID".to_string()));
    }
    if !matches!(
        provider.as_str(),
        "openai" | "anthropic" | "ollama" | "lmstudio" | "custom" | "deepseek"
    ) {
        return Err(AppError::Other("AI_PROVIDER_UNSUPPORTED".to_string()));
    }
    if !matches!(auth_mode.as_str(), "api_key" | "oauth")
        || (auth_mode == "oauth" && provider != "openai")
    {
        return Err(AppError::Other("AI_AUTH_MODE_INVALID".to_string()));
    }
    if !matches!(api_mode.as_str(), "auto" | "chat_completions" | "responses") {
        return Err(AppError::Other("AI_API_MODE_INVALID".to_string()));
    }
    // An empty model, and a custom endpoint with no address, are the two ways a
    // profile can be half-built. Both are accepted here on purpose: the catalog
    // adds a local model server before anyone knows which model it will serve,
    // and the row has to exist before its model list can be fetched. What is
    // still missing keeps the profile out of every route — see `is_unconfigured`
    // — rather than blocking the row from being written at all.
    if model.chars().count() > 200 {
        return Err(AppError::Other("AI_MODEL_INVALID".to_string()));
    }
    if !temperature.is_finite() || !(0.0..=2.0).contains(&temperature) {
        return Err(AppError::Other("AI_TEMPERATURE_INVALID".to_string()));
    }
    if let Some(url) = base_url.as_deref() {
        let parsed = reqwest::Url::parse(url)
            .map_err(|_| AppError::Other("AI_BASE_URL_INVALID".to_string()))?;
        if !matches!(parsed.scheme(), "http" | "https")
            || parsed.host_str().is_none()
            || !parsed.username().is_empty()
            || parsed.password().is_some()
            || parsed.query().is_some()
            || parsed.fragment().is_some()
        {
            return Err(AppError::Other("AI_BASE_URL_INVALID".to_string()));
        }
    }

    Ok((
        label,
        provider,
        auth_mode,
        base_url,
        api_mode,
        model,
        temperature,
        keep_alive,
    ))
}

#[allow(clippy::too_many_arguments)]
pub fn create_profile_with_api_mode(
    db: &Db,
    label: String,
    provider: String,
    auth_mode: String,
    base_url: Option<String>,
    api_mode: String,
    model: String,
    temperature: f64,
    reasoning_effort: Option<String>,
    reasoning_effort_all_features: bool,
    keep_alive: Option<String>,
    enabled: bool,
) -> AppResult<AiProfileView> {
    let (label, provider, auth_mode, base_url, api_mode, model, temperature, keep_alive) =
        normalize_profile_config(
            label,
            provider,
            auth_mode,
            base_url,
            api_mode,
            model,
            temperature,
            keep_alive,
        )?;
    let reasoning_effort = normalize_reasoning_effort(reasoning_effort)?;
    let id = uuid::Uuid::new_v4().to_string();
    let timestamp = now_ms();
    let mut conn = db
        .conn
        .lock()
        .map_err(|error| AppError::Other(error.to_string()))?;
    let tx = conn.transaction()?;
    let priority: i64 = tx.query_row(
        "SELECT COALESCE(MAX(priority) + 1, 0) FROM ai_profiles",
        [],
        |row| row.get(0),
    )?;
    tx.execute(
        "INSERT INTO ai_profiles (id, label, provider, auth_mode, base_url, api_mode, model, temperature, reasoning_effort, reasoning_effort_all_features, keep_alive, enabled, priority, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?14)",
        params![id, label, provider, auth_mode, base_url, api_mode, model, temperature, reasoning_effort, reasoning_effort_all_features as i64, keep_alive, enabled as i64, priority, timestamp],
    )?;
    tx.commit()?;
    drop(conn);
    Ok(profile_by_id(db, &id)?.view)
}

#[allow(clippy::too_many_arguments)]
#[cfg(test)]
pub fn create_profile(
    db: &Db,
    label: String,
    provider: String,
    auth_mode: String,
    base_url: Option<String>,
    model: String,
    temperature: f64,
    reasoning_effort: Option<String>,
    reasoning_effort_all_features: bool,
    keep_alive: Option<String>,
    enabled: bool,
) -> AppResult<AiProfileView> {
    create_profile_with_api_mode(
        db,
        label,
        provider,
        auth_mode,
        base_url,
        "chat_completions".to_string(),
        model,
        temperature,
        reasoning_effort,
        reasoning_effort_all_features,
        keep_alive,
        enabled,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn save_profile_with_api_mode(
    db: &Db,
    id: String,
    label: String,
    provider: String,
    auth_mode: String,
    base_url: Option<String>,
    api_mode: String,
    model: String,
    temperature: f64,
    reasoning_effort: Option<String>,
    reasoning_effort_all_features: bool,
    keep_alive: Option<String>,
) -> AppResult<AiProfileView> {
    let existing = profile_by_id(db, &id)?.view;
    let (label, provider, auth_mode, base_url, api_mode, model, temperature, keep_alive) =
        normalize_profile_config(
            label,
            provider,
            auth_mode,
            base_url,
            api_mode,
            model,
            temperature,
            keep_alive,
        )?;
    let reasoning_effort = normalize_reasoning_effort(reasoning_effort)?;
    let credential_health_stale = existing.provider != provider
        || existing.auth_mode != auth_mode
        || existing.base_url != base_url
        || existing.api_mode != api_mode;
    let profile_health_stale = credential_health_stale
        || existing.model != model
        || existing.temperature != temperature
        || existing.reasoning_effort != reasoning_effort
        || existing.keep_alive != keep_alive;
    let timestamp = now_ms();
    let mut conn = db.conn.lock().map_err(|e| AppError::Other(e.to_string()))?;
    let tx = conn.transaction()?;
    let changed = tx.execute(
        "UPDATE ai_profiles SET label = ?1, provider = ?2, auth_mode = ?3, base_url = ?4, model = ?5, temperature = ?6, keep_alive = ?7, reasoning_effort = ?11, reasoning_effort_all_features = ?12, api_mode = ?13, state = CASE WHEN ?8 = 1 THEN 'active' ELSE state END, cooldown_until = CASE WHEN ?8 = 1 THEN NULL ELSE cooldown_until END, last_error_kind = CASE WHEN ?8 = 1 THEN NULL ELSE last_error_kind END, last_used_at = CASE WHEN ?8 = 1 THEN NULL ELSE last_used_at END, last_latency_ms = CASE WHEN ?8 = 1 THEN NULL ELSE last_latency_ms END, updated_at = ?9 WHERE id = ?10",
        params![label, provider, auth_mode, base_url, model, temperature, keep_alive, profile_health_stale as i64, timestamp, id, reasoning_effort, reasoning_effort_all_features as i64, api_mode],
    )?;
    if changed != 1 {
        return Err(AppError::Other("AI_PROFILE_NOT_FOUND".to_string()));
    }
    if credential_health_stale {
        tx.execute(
            "UPDATE ai_credentials SET state = 'active', cooldown_until = NULL, last_error_kind = NULL, last_used_at = NULL, updated_at = ?1 WHERE profile_id = ?2",
            params![timestamp, id],
        )?;
    }
    tx.commit()?;
    drop(conn);
    Ok(profile_by_id(db, &id)?.view)
}

pub fn set_profile_enabled(db: &Db, id: &str, enabled: bool) -> AppResult<()> {
    let changed = db
        .conn
        .lock()
        .map_err(|error| AppError::Other(error.to_string()))?
        .execute(
            "UPDATE ai_profiles SET enabled = ?1, updated_at = ?2 WHERE id = ?3",
            params![enabled as i64, now_ms(), id],
        )?;
    if changed != 1 {
        return Err(AppError::Other("AI_PROFILE_NOT_FOUND".to_string()));
    }
    Ok(())
}

pub fn reorder_profiles(db: &Db, ids: &[String]) -> AppResult<()> {
    let unique: HashSet<&str> = ids.iter().map(String::as_str).collect();
    if unique.len() != ids.len() {
        return Err(AppError::Other("AI_PROFILE_ORDER_INVALID".to_string()));
    }
    let existing = list_profiles(db)?;
    let existing_ids: HashSet<&str> = existing.iter().map(|profile| profile.id.as_str()).collect();
    if unique != existing_ids {
        return Err(AppError::Other("AI_PROFILE_ORDER_INCOMPLETE".to_string()));
    }

    let timestamp = now_ms();
    let mut conn = db
        .conn
        .lock()
        .map_err(|error| AppError::Other(error.to_string()))?;
    let tx = conn.transaction()?;
    for (priority, id) in ids.iter().enumerate() {
        let changed = tx.execute(
            "UPDATE ai_profiles SET priority = ?1, updated_at = ?2 WHERE id = ?3",
            params![priority as i64, timestamp, id],
        )?;
        if changed != 1 {
            return Err(AppError::Other("AI_PROFILE_NOT_FOUND".to_string()));
        }
    }
    tx.commit()?;
    Ok(())
}

pub fn delete_profile(db: &Db, secrets: &Secrets, id: &str) -> AppResult<()> {
    profile_by_id(db, id)?;
    let credentials = all_credentials_for(db, id)?;
    let snapshots = credentials
        .iter()
        .map(|credential| {
            secrets
                .snapshot_state(&credential.secret_ref)
                .map(|snapshot| (credential.secret_ref.clone(), snapshot))
        })
        .collect::<AppResult<Vec<_>>>()?;
    let mut removed = Vec::with_capacity(snapshots.len());
    for (secret_ref, snapshot) in &snapshots {
        if let Err(error) = secrets.delete(secret_ref) {
            let mut rollback_errors = Vec::new();
            for (_, removed_snapshot) in &removed {
                if let Err(restore_error) = secrets.restore_state(removed_snapshot) {
                    log::error!(
                        "ai router: failed to restore local credential after delete rollback: {restore_error}"
                    );
                    rollback_errors.push(restore_error.to_string());
                }
            }
            if !rollback_errors.is_empty() {
                return Err(compensation_failure(
                    "AI_PROFILE_SECRET_DELETE_ROLLBACK_FAILED",
                    &error,
                    &rollback_errors.join(" | "),
                ));
            }
            return Err(error);
        }
        removed.push((secret_ref.clone(), snapshot.clone()));
    }

    let delete_result = (|| -> AppResult<()> {
        let mut conn = db
            .conn
            .lock()
            .map_err(|error| AppError::Other(error.to_string()))?;
        let tx = conn.transaction()?;
        tx.execute(
            "DELETE FROM ai_credentials WHERE profile_id = ?1",
            params![id],
        )?;
        let changed = tx.execute("DELETE FROM ai_profiles WHERE id = ?1", params![id])?;
        if changed != 1 {
            return Err(AppError::Other("AI_PROFILE_NOT_FOUND".to_string()));
        }
        clear_role_choices(&tx, id)?;
        tx.commit()?;
        Ok(())
    })();
    if let Err(error) = delete_result {
        let mut rollback_errors = Vec::new();
        for (_, snapshot) in &removed {
            if let Err(restore_error) = secrets.restore_state(snapshot) {
                log::error!(
                    "ai router: failed to restore local credential after metadata rollback: {restore_error}"
                );
                rollback_errors.push(restore_error.to_string());
            }
        }
        if !rollback_errors.is_empty() {
            return Err(compensation_failure(
                "AI_PROFILE_METADATA_DELETE_ROLLBACK_FAILED",
                &error,
                &rollback_errors.join(" | "),
            ));
        }
        return Err(error);
    }
    Ok(())
}

/// Empties every one-model-for-one-job setting that named `profile_id`, so
/// none is left pointing at a model that is gone. Written as an empty choice,
/// not removed: an empty choice is a choice (list order, follow discussion,
/// no background work) and travels to the other devices as one.
fn clear_role_choices(tx: &rusqlite::Transaction<'_>, profile_id: &str) -> AppResult<()> {
    for key in ROLE_PROFILE_KEYS {
        tx.execute(
            "UPDATE settings SET value = '' WHERE key = ?1 AND trim(value) = ?2",
            params![key, profile_id],
        )?;
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Services: the models one account at one provider offers.
//
// A service is not a table. It is the models that share a provider, an
// address and a key; each stays its own `ai_profiles` row with its own copy of
// the key, which is what credential sync already carries. The settings page
// groups the rows, and these commands change a whole group at once.

/// The address two models must share to be one service: written the same,
/// give or take a trailing slash. No address means the provider's own.
fn service_address(profile: &AiProfileView) -> Option<String> {
    profile
        .base_url
        .as_deref()
        .map(|url| url.trim().trim_end_matches('/').to_string())
        .filter(|url| !url.is_empty())
}

/// The key a model's service is told apart by: its first key, the one the
/// settings page shows. Models with no key (a local server, OAuth) compare
/// equal on this.
fn service_key(db: &Db, secrets: &Secrets, profile_id: &str) -> AppResult<Option<String>> {
    match all_credentials_for(db, profile_id)?.first() {
        Some(credential) => secrets.get(&credential.secret_ref),
        None => Ok(None),
    }
}

/// The models of the service `source` belongs to, in list order.
pub(crate) fn service_members(
    db: &Db,
    secrets: &Secrets,
    source: &AiProfileView,
) -> AppResult<Vec<String>> {
    let key = service_key(db, secrets, &source.id)?;
    let mut members = Vec::new();
    for profile in list_profiles(db)? {
        if profile.provider == source.provider
            && profile.auth_mode == source.auth_mode
            && service_address(&profile) == service_address(source)
            && service_key(db, secrets, &profile.id)? == key
        {
            members.push(profile.id);
        }
    }
    Ok(members)
}

fn distinct_ids(ids: &[String]) -> AppResult<Vec<String>> {
    let mut seen = HashSet::new();
    let ids: Vec<String> = ids
        .iter()
        .map(|id| id.trim().to_string())
        .filter(|id| !id.is_empty() && seen.insert(id.clone()))
        .collect();
    if ids.is_empty() {
        return Err(AppError::Other("AI_PROFILE_NOT_FOUND".to_string()));
    }
    Ok(ids)
}

/// Adds `models` to the service `source_id` belongs to: same provider,
/// address, name and keys, each new model right after the service's last one
/// in the list, in the order given. The keys are copied from the source, so
/// the reader types a key once per service, not once per model.
pub fn add_service_models(
    db: &Db,
    secrets: &Secrets,
    source_id: &str,
    models: &[String],
) -> AppResult<Vec<AiProfileView>> {
    let source = profile_by_id(db, source_id)?.view;
    let mut wanted = Vec::new();
    for model in models {
        let model = model.trim();
        if !model.is_empty() && !wanted.contains(&model) {
            wanted.push(model);
        }
    }
    if wanted.is_empty() {
        return Ok(Vec::new());
    }
    let members = service_members(db, secrets, &source)?;
    let credentials = all_credentials_for(db, source_id)?
        .into_iter()
        .map(|credential| {
            Ok((
                credential.view.label.clone(),
                secrets.get(&credential.secret_ref)?,
                credential.view.enabled,
            ))
        })
        .collect::<AppResult<Vec<_>>>()?;

    let mut created: Vec<AiProfileView> = Vec::new();
    let result = (|| -> AppResult<()> {
        for model in &wanted {
            let profile = create_profile_with_api_mode(
                db,
                source.label.clone(),
                source.provider.clone(),
                source.auth_mode.clone(),
                source.base_url.clone(),
                source.api_mode.clone(),
                model.to_string(),
                source.temperature,
                None,
                false,
                source.keep_alive.clone(),
                true,
            )?;
            created.push(profile.clone());
            // In the source's order, each switched on or off as it is there:
            // a spare key the reader switched off stays off.
            for (label, value, enabled) in &credentials {
                if let Some(value) = value {
                    let added = add_credential(
                        db,
                        secrets,
                        profile.id.clone(),
                        label.clone(),
                        value.clone(),
                    )?;
                    if !enabled {
                        set_credential_enabled(db, &added.id, false)?;
                    }
                }
            }
        }
        // Right after the service's last model, the rest of the list as it was.
        let new_ids: HashSet<&str> = created.iter().map(|profile| profile.id.as_str()).collect();
        let existing: Vec<String> = list_profiles(db)?
            .into_iter()
            .map(|profile| profile.id)
            .filter(|id| !new_ids.contains(id.as_str()))
            .collect();
        let insert_at = existing
            .iter()
            .rposition(|id| members.contains(id))
            .map_or(existing.len(), |index| index + 1);
        let mut order = existing;
        let tail = order.split_off(insert_at);
        order.extend(created.iter().map(|profile| profile.id.clone()));
        order.extend(tail);
        reorder_profiles(db, &order)
    })();
    if let Err(error) = result {
        for profile in &created {
            if let Err(cleanup) = delete_profile(db, secrets, &profile.id) {
                log::error!("ai router: could not remove a half-added model: {cleanup}");
            }
        }
        return Err(error);
    }
    created
        .iter()
        .map(|profile| Ok(profile_by_id(db, &profile.id)?.view))
        .collect()
}

/// Gives every model of a service the one key `value`: each keeps a single
/// key, the first it had (or a new one), and loses the rest. The key store is
/// written first and put back if the table change fails, so no model is left
/// half switched.
pub fn set_service_key(
    db: &Db,
    secrets: &Secrets,
    profile_ids: &[String],
    value: &str,
) -> AppResult<()> {
    let value = clean_api_key(value);
    let value = value.as_str();
    if value.is_empty() {
        return Err(AppError::Other("AI_API_KEY_EMPTY".to_string()));
    }
    let profile_ids = distinct_ids(profile_ids)?;
    struct Plan {
        profile_id: String,
        /// `(credential id, secret ref, is new)`
        keep: (String, String, bool),
        drop: Vec<(String, String)>,
    }
    let mut plans = Vec::new();
    for profile_id in &profile_ids {
        profile_by_id(db, profile_id)?;
        let mut credentials = all_credentials_for(db, profile_id)?.into_iter();
        let keep = match credentials.next() {
            Some(credential) => (credential.view.id, credential.secret_ref, false),
            None => {
                let id = uuid::Uuid::new_v4().to_string();
                let secret_ref = format!("ai_api_key/{id}");
                (id, secret_ref, true)
            }
        };
        let drop = credentials
            .map(|credential| (credential.view.id, credential.secret_ref))
            .collect();
        plans.push(Plan {
            profile_id: profile_id.clone(),
            keep,
            drop,
        });
    }

    let touched: Vec<&str> = plans
        .iter()
        .flat_map(|plan| {
            std::iter::once(plan.keep.1.as_str())
                .chain(plan.drop.iter().map(|(_, secret_ref)| secret_ref.as_str()))
        })
        .collect();
    let snapshots = touched
        .iter()
        .map(|secret_ref| secrets.snapshot_state(secret_ref))
        .collect::<AppResult<Vec<_>>>()?;
    let writes: Vec<(&str, Option<&str>)> = plans
        .iter()
        .flat_map(|plan| {
            std::iter::once((plan.keep.1.as_str(), Some(value))).chain(
                plan.drop
                    .iter()
                    .map(|(_, secret_ref)| (secret_ref.as_str(), None)),
            )
        })
        .collect();
    let restore = |error: AppError| -> AppError {
        let failures: Vec<String> = snapshots
            .iter()
            .filter_map(|snapshot| secrets.restore_state(snapshot).err())
            .map(|error| error.to_string())
            .collect();
        if failures.is_empty() {
            error
        } else {
            compensation_failure(
                "AI_SERVICE_KEY_ROLLBACK_FAILED",
                &error,
                &failures.join(" | "),
            )
        }
    };
    if let Err(error) = secrets.set_many(&writes) {
        return Err(restore(error));
    }
    let written = (|| -> AppResult<()> {
        let timestamp = now_ms();
        let mut conn = db
            .conn
            .lock()
            .map_err(|error| AppError::Other(error.to_string()))?;
        let tx = conn.transaction()?;
        for plan in &plans {
            let (id, secret_ref, is_new) = &plan.keep;
            if *is_new {
                tx.execute(
                    "INSERT INTO ai_credentials (id, profile_id, label, secret_ref, masked_suffix, enabled, priority, state, created_at, updated_at) VALUES (?1, ?2, 'API key', ?3, ?4, 1, 0, 'active', ?5, ?5)",
                    params![id, plan.profile_id, secret_ref, suffix(value), timestamp],
                )?;
            } else {
                tx.execute(
                    "UPDATE ai_credentials SET masked_suffix = ?1, enabled = 1, priority = 0, state = 'active', cooldown_until = NULL, last_error_kind = NULL, updated_at = ?2 WHERE id = ?3",
                    params![suffix(value), timestamp, id],
                )?;
            }
            for (id, _) in &plan.drop {
                tx.execute("DELETE FROM ai_credentials WHERE id = ?1", params![id])?;
            }
        }
        tx.commit()?;
        Ok(())
    })();
    written.map_err(restore)
}

/// Names every model of a service `label` — the one name the settings page
/// shows for the service.
pub fn rename_service(db: &Db, profile_ids: &[String], label: &str) -> AppResult<()> {
    let label = label.trim();
    if label.is_empty() || label.chars().count() > 100 {
        return Err(AppError::Other("AI_PROFILE_LABEL_INVALID".to_string()));
    }
    let profile_ids = distinct_ids(profile_ids)?;
    let timestamp = now_ms();
    let mut conn = db
        .conn
        .lock()
        .map_err(|error| AppError::Other(error.to_string()))?;
    let tx = conn.transaction()?;
    for id in &profile_ids {
        let changed = tx.execute(
            "UPDATE ai_profiles SET label = ?1, updated_at = ?2 WHERE id = ?3",
            params![label, timestamp, id],
        )?;
        if changed != 1 {
            return Err(AppError::Other("AI_PROFILE_NOT_FOUND".to_string()));
        }
    }
    tx.commit()?;
    Ok(())
}

/// Deletes every model of a service, keys included, and empties each choice
/// that named one of them. Stops at the first model it cannot delete; the ones
/// before it stay deleted.
pub fn delete_service(db: &Db, secrets: &Secrets, profile_ids: &[String]) -> AppResult<()> {
    let profile_ids = distinct_ids(profile_ids)?;
    for id in &profile_ids {
        profile_by_id(db, id)?;
    }
    for id in &profile_ids {
        delete_profile(db, secrets, id)?;
    }
    Ok(())
}

pub fn add_credential(
    db: &Db,
    secrets: &Secrets,
    profile_id: String,
    label: String,
    value: String,
) -> AppResult<AiCredentialView> {
    profile_by_id(db, &profile_id)?;
    let value = clean_api_key(&value);
    let value = value.as_str();
    if value.is_empty() {
        return Err(AppError::Other("AI_API_KEY_EMPTY".to_string()));
    }
    let id = uuid::Uuid::new_v4().to_string();
    let secret_ref = format!("ai_api_key/{id}");
    let timestamp = now_ms();
    secrets.set(&secret_ref, value)?;
    let insert_result = (|| -> AppResult<i64> {
        let mut conn = db
            .conn
            .lock()
            .map_err(|error| AppError::Other(error.to_string()))?;
        let tx = conn.transaction()?;
        let priority: i64 = tx.query_row(
            "SELECT COALESCE(MAX(priority) + 1, 0) FROM ai_credentials WHERE profile_id = ?1",
            params![profile_id],
            |row| row.get(0),
        )?;
        tx.execute(
            "INSERT INTO ai_credentials (id, profile_id, label, secret_ref, masked_suffix, enabled, priority, state, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, 1, ?6, 'active', ?7, ?7)",
            params![id, profile_id, if label.trim().is_empty() { "API key" } else { label.trim() }, secret_ref, suffix(value), priority, timestamp],
        )?;
        tx.commit()?;
        Ok(priority)
    })();
    let priority = match insert_result {
        Ok(priority) => priority,
        Err(error) => {
            if let Err(cleanup_error) = secrets.delete(&secret_ref) {
                return Err(compensation_failure(
                    "AI_CREDENTIAL_ADD_ROLLBACK_FAILED",
                    &error,
                    &cleanup_error,
                ));
            }
            return Err(error);
        }
    };
    Ok(AiCredentialView {
        id,
        profile_id,
        label: if label.trim().is_empty() {
            "API key".to_string()
        } else {
            label
        },
        masked_suffix: suffix(value),
        enabled: true,
        priority,
        state: "active".to_string(),
        cooldown_until: None,
        last_error_kind: None,
        last_used_at: None,
        on_this_device: true,
    })
}

pub fn replace_credential(db: &Db, secrets: &Secrets, id: &str, value: &str) -> AppResult<()> {
    let value = clean_api_key(value);
    let value = value.as_str();
    if value.is_empty() {
        return Err(AppError::Other("AI_API_KEY_EMPTY".to_string()));
    }
    let secret_ref = credential_by_id(db, id)?.secret_ref;
    // Preserve the complete local state for rollback. This includes a pending
    // legacy-import marker when the user replaces a credential without first
    // granting access to its old per-item Keychain record.
    let previous = secrets.snapshot_state(&secret_ref)?;
    secrets.set(&secret_ref, value)?;
    let conn = db.conn.lock().map_err(|e| AppError::Other(e.to_string()))?;
    if let Err(error) = conn.execute("UPDATE ai_credentials SET masked_suffix = ?1, state = 'active', cooldown_until = NULL, last_error_kind = NULL, updated_at = ?2 WHERE id = ?3", params![suffix(value), now_ms(), id]) {
        if let Err(restore_error) = secrets.restore_state(&previous) {
            return Err(compensation_failure(
                "AI_CREDENTIAL_REPLACE_ROLLBACK_FAILED",
                &error,
                &restore_error,
            ));
        }
        return Err(error.into());
    }
    Ok(())
}

pub fn set_credential_enabled(db: &Db, id: &str, enabled: bool) -> AppResult<()> {
    let changed = db
        .conn
        .lock()
        .map_err(|e| AppError::Other(e.to_string()))?
        .execute(
            "UPDATE ai_credentials SET enabled = ?1, updated_at = ?2 WHERE id = ?3",
            params![enabled as i64, now_ms(), id],
        )?;
    if changed != 1 {
        return Err(AppError::Other("AI_CREDENTIAL_NOT_FOUND".to_string()));
    }
    Ok(())
}

pub fn reorder_credentials(db: &Db, ids: &[String]) -> AppResult<()> {
    if ids.is_empty() {
        return Ok(());
    }
    let unique: HashSet<&str> = ids.iter().map(String::as_str).collect();
    if unique.len() != ids.len() {
        return Err(AppError::Other("AI_CREDENTIAL_ORDER_INVALID".to_string()));
    }
    let first = credential_by_id(db, &ids[0])?;
    let existing = all_credentials_for(db, &first.view.profile_id)?;
    let existing_ids: HashSet<&str> = existing
        .iter()
        .map(|credential| credential.view.id.as_str())
        .collect();
    if unique != existing_ids {
        return Err(AppError::Other(
            "AI_CREDENTIAL_ORDER_INCOMPLETE".to_string(),
        ));
    }

    let timestamp = now_ms();
    let mut conn = db.conn.lock().map_err(|e| AppError::Other(e.to_string()))?;
    let tx = conn.transaction()?;
    for (priority, id) in ids.iter().enumerate() {
        let changed = tx.execute(
            "UPDATE ai_credentials SET priority = ?1, updated_at = ?2 WHERE id = ?3",
            params![priority as i64, timestamp, id],
        )?;
        if changed != 1 {
            return Err(AppError::Other("AI_CREDENTIAL_NOT_FOUND".to_string()));
        }
    }
    tx.commit()?;
    Ok(())
}

pub fn delete_credential(db: &Db, secrets: &Secrets, id: &str) -> AppResult<()> {
    let secret_ref = credential_by_id(db, id)?.secret_ref;
    let snapshot = secrets.snapshot_state(&secret_ref)?;
    secrets.delete(&secret_ref)?;
    let delete_result = db
        .conn
        .lock()
        .map_err(|e| AppError::Other(e.to_string()))?
        .execute("DELETE FROM ai_credentials WHERE id = ?1", params![id]);
    let changed = match delete_result {
        Ok(changed) => changed,
        Err(error) => {
            if let Err(restore_error) = secrets.restore_state(&snapshot) {
                return Err(compensation_failure(
                    "AI_CREDENTIAL_DELETE_ROLLBACK_FAILED",
                    &error,
                    &restore_error,
                ));
            }
            return Err(error.into());
        }
    };
    if changed != 1 {
        let not_found = AppError::Other("AI_CREDENTIAL_NOT_FOUND".to_string());
        if let Err(restore_error) = secrets.restore_state(&snapshot) {
            return Err(compensation_failure(
                "AI_CREDENTIAL_DELETE_ROLLBACK_FAILED",
                &not_found,
                &restore_error,
            ));
        }
        return Err(not_found);
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn timed_stream_once<R: Runtime>(
    app: &AppHandle<R>,
    db: &Db,
    profile: &AiProfile,
    api_key: &str,
    oauth_account_id: Option<&str>,
    messages: &[ChatMessage],
    event_name: &str,
    max_tokens: Option<u32>,
    persist_effort_clear: bool,
) -> (AppResult<()>, Option<u64>, u64) {
    let started = Instant::now();
    let emitted = Arc::new(AtomicBool::new(false));
    let (_cancel_guard, mut cancel) = watch::channel(false);
    // A connection test is the best place to learn which effort levels an
    // endpoint accepts: the user is sitting in settings, so the cleared value
    // and the freshly discovered options land in front of them immediately.
    //
    // This probe's usage is deliberately not recorded: it validates a
    // credential rather than answering a feature request, so there is no
    // `feature` for it to belong to. The accumulator below is required by
    // `stream_once_with_effort_fallback`'s signature and otherwise unused.
    let usage = Arc::new(Mutex::new(None::<serde_json::Value>));
    let mut stream = Box::pin(stream_once_with_effort_fallback(
        app,
        db,
        profile,
        api_key,
        oauth_account_id,
        messages,
        event_name,
        max_tokens,
        profile.view.reasoning_effort.as_deref(),
        persist_effort_clear,
        false,
        Arc::clone(&emitted),
        usage,
        &mut cancel,
        false,
    ));
    let mut ticker = tokio::time::interval(Duration::from_millis(2));
    let mut first_response_ms = None;
    let result = loop {
        tokio::select! {
            result = &mut stream => break result,
            _ = ticker.tick(), if first_response_ms.is_none() => {
                if emitted.load(Ordering::Relaxed) {
                    first_response_ms = Some(started.elapsed().as_millis() as u64);
                }
            }
        }
    };
    let total_ms = started.elapsed().as_millis() as u64;
    if first_response_ms.is_none() && emitted.load(Ordering::Relaxed) {
        first_response_ms = Some(total_ms);
    }
    (result, first_response_ms, total_ms)
}

fn connection_test_result(
    profile: &AiProfile,
    success: bool,
    credential_id: Option<String>,
    first_response_ms: Option<u64>,
    total_ms: u64,
    error_kind: Option<&str>,
    attempts: Vec<AiConnectionTestAttempt>,
) -> AiConnectionTestResult {
    let attempt_count = attempts.len();
    AiConnectionTestResult {
        success,
        profile_id: profile.view.id.clone(),
        provider: profile.view.provider.clone(),
        model: profile.view.model.clone(),
        credential_id,
        first_response_ms,
        total_ms,
        tested_at: now_ms(),
        attempt_count,
        error_kind: error_kind.map(str::to_string),
        attempts,
    }
}

fn connection_test_attempt(
    credential: Option<&AiCredential>,
    error: Option<&AppError>,
    error_kind: Option<AiErrorKind>,
    latency_ms: u64,
    request_sent: bool,
    secret: Option<&str>,
) -> AiConnectionTestAttempt {
    AiConnectionTestAttempt {
        credential_id: credential.map(|value| value.view.id.clone()),
        credential_label: credential.map(|value| value.view.label.clone()),
        error_kind: error_kind.map(AiErrorKind::as_str).map(str::to_string),
        error_detail: error.map(|value| sanitized_error_detail(value, secret)),
        latency_ms,
        request_sent,
    }
}

#[allow(clippy::too_many_arguments)]
fn profile_for_connection_test(
    db: &Db,
    profile_id: &str,
    provider: String,
    auth_mode: String,
    base_url: Option<String>,
    api_mode: String,
    model: String,
    temperature: f64,
    reasoning_effort: Option<String>,
    keep_alive: Option<String>,
) -> AppResult<(AiProfile, bool)> {
    let mut profile = profile_by_id(db, profile_id)?;
    let (_, provider, auth_mode, base_url, api_mode, model, temperature, keep_alive) =
        normalize_profile_config(
            profile.view.label.clone(),
            provider,
            auth_mode,
            base_url,
            api_mode,
            model,
            temperature,
            keep_alive,
        )?;
    let reasoning_effort = normalize_reasoning_effort(reasoning_effort)?;
    let uses_saved_config = profile.view.provider == provider
        && profile.view.auth_mode == auth_mode
        && profile.view.base_url == base_url
        && profile.view.api_mode == api_mode
        && profile.view.model == model
        && profile.view.temperature == temperature
        && profile.view.reasoning_effort == reasoning_effort
        && profile.view.keep_alive == keep_alive;
    profile.view.provider = provider;
    profile.view.auth_mode = auth_mode;
    profile.view.base_url = base_url;
    profile.view.api_mode = api_mode;
    profile.view.model = model;
    profile.view.temperature = temperature;
    profile.view.reasoning_effort = reasoning_effort;
    profile.view.keep_alive = keep_alive;
    Ok((profile, uses_saved_config))
}

#[allow(clippy::too_many_arguments)]
async fn test_profile_inner<R: Runtime>(
    app: &AppHandle<R>,
    db: &Db,
    secrets: &Secrets,
    profile_id: &str,
    provider: String,
    auth_mode: String,
    base_url: Option<String>,
    api_mode: String,
    model: String,
    temperature: f64,
    reasoning_effort: Option<String>,
    keep_alive: Option<String>,
) -> AppResult<AiConnectionTestResult> {
    let (profile, record_health) = profile_for_connection_test(
        db,
        profile_id,
        provider,
        auth_mode,
        base_url,
        api_mode,
        model,
        temperature,
        reasoning_effort,
        keep_alive,
    )?;
    let messages = [ChatMessage {
        role: "user".to_string(),
        content: "Reply with OK.".to_string(),
    }];
    let overall_started = Instant::now();

    // Nothing to test yet. Said in the card's own words rather than by sending
    // a request with an empty model and relaying whatever the endpoint makes of
    // it — and health is left alone, because no request was ever attempted.
    if is_unconfigured(&profile.view) {
        return Ok(connection_test_result(
            &profile,
            false,
            None,
            None,
            overall_started.elapsed().as_millis() as u64,
            Some("not_configured"),
            Vec::new(),
        ));
    }

    if profile.view.auth_mode == "oauth" && profile.view.provider == "openai" {
        let (token, account_id) = match crate::ai::oauth::get_valid_token(secrets).await {
            Ok(token) => token,
            Err(error) => {
                let kind = classify_error(&error);
                let total_ms = overall_started.elapsed().as_millis() as u64;
                if record_health {
                    update_profile_health(db, &profile, Some(kind), retry_after_ms(&error), None);
                }
                return Ok(connection_test_result(
                    &profile,
                    false,
                    None,
                    None,
                    total_ms,
                    Some(kind.as_str()),
                    vec![connection_test_attempt(
                        None,
                        Some(&error),
                        Some(kind),
                        total_ms,
                        false,
                        None,
                    )],
                ));
            }
        };
        let event_name = format!("ai-profile-test-{}", uuid::Uuid::new_v4());
        let (result, first_response_ms, _) = timed_stream_once(
            app,
            db,
            &profile,
            &token,
            account_id.as_deref(),
            &messages,
            &event_name,
            connection_test_token_limit(&profile),
            record_health,
        )
        .await;
        let total_ms = overall_started.elapsed().as_millis() as u64;
        let kind = result.as_ref().err().map(classify_error);
        let attempt = connection_test_attempt(
            None,
            result.as_ref().err(),
            kind,
            total_ms,
            true,
            Some(&token),
        );
        if record_health {
            update_profile_health(
                db,
                &profile,
                kind,
                result.as_ref().err().and_then(retry_after_ms),
                Some(total_ms),
            );
        }
        return Ok(connection_test_result(
            &profile,
            result.is_ok(),
            None,
            first_response_ms,
            total_ms,
            kind.map(AiErrorKind::as_str),
            vec![attempt],
        ));
    }

    if is_keyless_local_provider(&profile.view.provider) {
        let event_name = format!("ai-profile-test-{}", uuid::Uuid::new_v4());
        let (result, first_response_ms, _) = timed_stream_once(
            app,
            db,
            &profile,
            "",
            None,
            &messages,
            &event_name,
            connection_test_token_limit(&profile),
            record_health,
        )
        .await;
        let total_ms = overall_started.elapsed().as_millis() as u64;
        let kind = result.as_ref().err().map(classify_error);
        let attempt =
            connection_test_attempt(None, result.as_ref().err(), kind, total_ms, true, None);
        if record_health {
            update_profile_health(
                db,
                &profile,
                kind,
                result.as_ref().err().and_then(retry_after_ms),
                Some(total_ms),
            );
        }
        return Ok(connection_test_result(
            &profile,
            result.is_ok(),
            None,
            first_response_ms,
            total_ms,
            kind.map(AiErrorKind::as_str),
            vec![attempt],
        ));
    }

    let candidates: Vec<_> = all_credentials_for(db, profile_id)?
        .into_iter()
        .filter(|credential| credential.view.enabled)
        .collect();
    if candidates.is_empty() {
        if record_health {
            update_profile_health(db, &profile, Some(AiErrorKind::NotConfigured), None, None);
        }
        return Ok(connection_test_result(
            &profile,
            false,
            None,
            None,
            overall_started.elapsed().as_millis() as u64,
            Some("not_configured"),
            Vec::new(),
        ));
    }

    let mut attempts = Vec::new();
    let mut last_credential_id = None;
    let mut last_first_response_ms = None;
    let mut last_error_kind = Some(AiErrorKind::CredentialInvalid);
    let mut last_retry_after = None;
    for credential in candidates {
        let attempt_started = Instant::now();
        last_credential_id = Some(credential.view.id.clone());
        last_first_response_ms = None;
        let key = match secrets.get(&credential.secret_ref) {
            Ok(Some(key)) if !key.trim().is_empty() => key,
            result => {
                let error = match result {
                    Err(error) => error,
                    _ => AppError::Other("AI_CREDENTIAL_UNAVAILABLE".to_string()),
                };
                if record_health {
                    update_credential_health(
                        db,
                        &credential,
                        Some(AiErrorKind::CredentialInvalid),
                        None,
                    );
                }
                attempts.push(connection_test_attempt(
                    Some(&credential),
                    Some(&error),
                    Some(AiErrorKind::CredentialInvalid),
                    attempt_started.elapsed().as_millis() as u64,
                    false,
                    None,
                ));
                last_error_kind = Some(AiErrorKind::CredentialInvalid);
                last_retry_after = None;
                continue;
            }
        };
        let event_name = format!("ai-profile-test-{}", uuid::Uuid::new_v4());
        let (result, first_response_ms, attempt_ms) = timed_stream_once(
            app,
            db,
            &profile,
            &key,
            None,
            &messages,
            &event_name,
            connection_test_token_limit(&profile),
            record_health,
        )
        .await;
        last_first_response_ms = first_response_ms;
        match result {
            Ok(()) => {
                let total_ms = overall_started.elapsed().as_millis() as u64;
                attempts.push(connection_test_attempt(
                    Some(&credential),
                    None,
                    None,
                    attempt_ms,
                    true,
                    Some(&key),
                ));
                if record_health {
                    update_credential_health(db, &credential, None, None);
                    update_profile_health(db, &profile, None, None, Some(total_ms));
                    recover_service(db, secrets, &profile.view);
                }
                return Ok(connection_test_result(
                    &profile,
                    true,
                    Some(credential.view.id),
                    first_response_ms,
                    total_ms,
                    None,
                    attempts,
                ));
            }
            Err(error) => {
                let kind = classify_error(&error);
                let retry_after = retry_after_ms(&error);
                if record_health {
                    update_credential_health(db, &credential, Some(kind), retry_after);
                }
                attempts.push(connection_test_attempt(
                    Some(&credential),
                    Some(&error),
                    Some(kind),
                    attempt_ms,
                    true,
                    Some(&key),
                ));
                last_error_kind = Some(kind);
                last_retry_after = retry_after;
                if !kind.retryable() {
                    break;
                }
            }
        }
    }
    let total_ms = overall_started.elapsed().as_millis() as u64;
    if record_health {
        if let Some(kind) = last_error_kind {
            update_profile_health(db, &profile, Some(kind), last_retry_after, Some(total_ms));
        }
    }
    Ok(connection_test_result(
        &profile,
        false,
        last_credential_id,
        last_first_response_ms,
        total_ms,
        last_error_kind.map(AiErrorKind::as_str),
        attempts,
    ))
}

#[allow(clippy::too_many_arguments)]
pub async fn test_profile<R: Runtime>(
    app: &AppHandle<R>,
    db: &Db,
    secrets: &Secrets,
    profile_id: &str,
    provider: String,
    auth_mode: String,
    base_url: Option<String>,
    api_mode: String,
    model: String,
    temperature: f64,
    reasoning_effort: Option<String>,
    keep_alive: Option<String>,
) -> AppResult<AiConnectionTestResult> {
    tokio::time::timeout(
        crate::ai::TOTAL_REQUEST_TIMEOUT,
        test_profile_inner(
            app,
            db,
            secrets,
            profile_id,
            provider,
            auth_mode,
            base_url,
            api_mode,
            model,
            temperature,
            reasoning_effort,
            keep_alive,
        ),
    )
    .await
    .map_err(|_| AppError::Ai("AI_TOTAL_TIMEOUT".to_string()))?
}

pub fn has_configured_service(db: &Db) -> bool {
    let Ok(profiles) = profiles(db, true) else {
        return false;
    };
    profiles.into_iter().any(|profile| {
        if is_keyless_local_provider(&profile.view.provider) {
            return true;
        }
        if profile.view.auth_mode == "oauth" && profile.view.provider == "openai" {
            return true;
        }
        all_credentials_for(db, &profile.view.id)
            .unwrap_or_default()
            .into_iter()
            .find(|credential| credential.view.enabled)
            .is_some()
    })
}

/// Validate that a routed stream has a locally readable credential before the
/// command detaches into a background task.
pub fn ensure_stream_credentials_accessible(db: &Db, secrets: &Secrets) -> AppResult<()> {
    let timestamp = now_ms();
    // Profiles whose key rows exist but whose secrets cannot be read. Only that
    // shape is a preflight failure: with no key row at all — or every row
    // switched off or rejected — the route reaches a refusal of its own that
    // already says the right thing.
    let mut unreadable = 0_usize;
    for profile in profiles(db, true)?.into_iter().filter(|profile| {
        profile
            .view
            .cooldown_until
            .is_none_or(|deadline| deadline <= timestamp)
    }) {
        if is_keyless_local_provider(&profile.view.provider) {
            return Ok(());
        }
        if profile.view.auth_mode == "oauth" && profile.view.provider == "openai" {
            // Probe only the first required token here. The detached OAuth path
            // reads the remaining values from the same local database.
            if secrets
                .get("oauth_access_token")?
                .is_some_and(|value| !value.trim().is_empty())
            {
                return Ok(());
            }
            continue;
        }
        // `all_credentials_for`, not `credentials_for`: a key resting out a
        // cooldown is still readable, and refusing the request here would
        // report "no usable key" for what is only a wait.
        for credential in all_credentials_for(db, &profile.view.id)?
            .into_iter()
            .filter(|credential| credential.view.enabled)
        {
            if secrets
                .get(&credential.secret_ref)?
                .is_some_and(|value| !value.trim().is_empty())
            {
                return Ok(());
            }
            unreadable += 1;
        }
    }
    if unreadable > 0 {
        return Err(AppError::Other("AI_NO_USABLE_KEYS".to_string()));
    }
    Ok(())
}

pub async fn test_credential<R: Runtime>(
    app: &AppHandle<R>,
    db: &Db,
    secrets: &Secrets,
    credential_id: &str,
) -> AppResult<()> {
    let credential = credential_by_id(db, credential_id)?;
    let profile = profile_by_id(db, &credential.view.profile_id)?;
    let key = secrets
        .get(&credential.secret_ref)?
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| AppError::Other("AI_CREDENTIAL_UNAVAILABLE".to_string()))?;
    let messages = [ChatMessage {
        role: "user".to_string(),
        content: "Reply with OK.".to_string(),
    }];
    let event_name = format!("ai-credential-test-{}", uuid::Uuid::new_v4());
    let (result, _, total_ms) = timed_stream_once(
        app,
        db,
        &profile,
        &key,
        None,
        &messages,
        &event_name,
        connection_test_token_limit(&profile),
        true,
    )
    .await;
    update_credential_health(
        db,
        &credential,
        result.as_ref().err().map(classify_error),
        result.as_ref().err().and_then(retry_after_ms),
    );
    update_profile_health(
        db,
        &profile,
        result.as_ref().err().map(classify_error),
        result.as_ref().err().and_then(retry_after_ms),
        Some(total_ms),
    );
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[test]
    fn a_model_on_this_machine_or_the_local_network_is_local() {
        let at = |provider: &str, site: Option<&str>| ServiceFailure {
            profile_id: "p".to_string(),
            label: String::new(),
            provider: provider.to_string(),
            model: "m".to_string(),
            site: site.map(str::to_string),
            kind: "network".to_string(),
            status: None,
            retry_at: None,
        };
        for site in [
            "http://localhost:11434",
            "http://studio.localhost:1234",
            "http://mac-mini.local:1234",
            "http://nas.lan:8080",
            "http://127.0.0.1:4890",
            "http://[::1]:1234",
            "http://10.0.0.5:8000",
            "http://172.20.1.2:8000",
            "http://192.168.1.20:1234",
            "http://169.254.10.1:80",
            "http://0.0.0.0:11434",
        ] {
            assert!(is_local_service(&at("custom", Some(site))), "{site}");
        }
        for site in [
            "https://api.deepseek.com",
            "https://localhost.example.com",
            "http://172.32.0.1:8000",
            "http://11.0.0.1",
            "https://[2001:db8::1]:443",
            "not a url",
        ] {
            assert!(!is_local_service(&at("custom", Some(site))), "{site}");
        }
        assert!(is_local_service(&at("ollama", None)));
        assert!(is_local_service(&at("lmstudio", Some("https://api.example.com"))));
        assert!(!is_local_service(&at("deepseek", None)));
    }

    #[tokio::test]
    async fn a_gateway_that_cannot_reach_what_is_behind_it_is_no_answer() {
        for (status, answers) in [
            ("404 Not Found", true),
            ("401 Unauthorized", true),
            ("500 Internal Server Error", true),
            ("502 Bad Gateway", false),
            ("503 Service Unavailable", false),
            ("504 Gateway Timeout", false),
        ] {
            let (site, seen) = counting_stream_server(vec![(status, String::new())]).await;
            assert_eq!(site_answers(&site).await, answers, "{status}");
            assert_eq!(seen.load(Ordering::Relaxed), 1, "{status}");
        }
        let closed = {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            format!("http://{}", listener.local_addr().unwrap())
        };
        assert!(!site_answers(&closed).await, "nothing listening");
    }

    #[test]
    fn a_pasted_key_is_stored_as_the_service_expects_it() {
        assert_eq!(clean_api_key("  sk-abc123\n"), "sk-abc123");
        assert_eq!(clean_api_key("\u{200B}sk-abc\u{FEFF}123\u{00AD}"), "sk-abc123");
        assert_eq!(clean_api_key("Bearer sk-abc123"), "sk-abc123");
        assert_eq!(clean_api_key("Authorization: Bearer sk-abc123"), "sk-abc123");
        assert_eq!(clean_api_key("\"sk-abc123\""), "sk-abc123");
        assert_eq!(clean_api_key("'Bearer sk-abc123'"), "sk-abc123");
        assert_eq!(clean_api_key("sk-abc\r\n123"), "sk-abc123");
        assert_eq!(clean_api_key("bearer\tsk-abc123"), "sk-abc123");
        assert_eq!(clean_api_key(" \n\t "), "");
        // Only a prefix that is a prefix: a key that merely contains the word stays.
        assert_eq!(clean_api_key("sk-bearer-123"), "sk-bearer-123");
        assert_eq!(clean_api_key("bearerish-123"), "bearerish-123");
    }

    #[test]
    fn a_key_saved_with_what_came_along_is_stored_clean() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let secrets = Secrets::init_in_memory().unwrap();
        let profile = create_profile(
            &db,
            "Service".to_string(),
            "custom".to_string(),
            "api_key".to_string(),
            Some(" https://relay.example/v1\u{FEFF}".to_string()),
            "\u{200B}gpt-6-luna ".to_string(),
            0.3,
            None,
            false,
            None,
            true,
        )
        .unwrap();
        // The model and the address too: a zero-width character fails every request.
        assert_eq!(profile.model, "gpt-6-luna");
        assert_eq!(profile.base_url.as_deref(), Some("https://relay.example/v1"));
        let credential = add_credential(
            &db,
            &secrets,
            profile.id.clone(),
            String::new(),
            " Bearer sk-abc123\n".to_string(),
        )
        .unwrap();
        assert_eq!(credential.masked_suffix, "c123");
        let stored = secrets.get(&format!("ai_api_key/{}", credential.id)).unwrap();
        assert_eq!(stored.as_deref(), Some("sk-abc123"));
        replace_credential(&db, &secrets, &credential.id, "\u{200B}sk-xyz789 ").unwrap();
        let stored = secrets.get(&format!("ai_api_key/{}", credential.id)).unwrap();
        assert_eq!(stored.as_deref(), Some("sk-xyz789"));
        assert!(add_credential(&db, &secrets, profile.id.clone(), String::new(), " \u{200B}\n".to_string())
            .is_err());
        // The 模型 page's one key per service goes through the same cleaning.
        set_service_key(&db, &secrets, std::slice::from_ref(&profile.id), "Authorization: Bearer sk-svc456\u{FEFF}").unwrap();
        let stored = secrets.get(&format!("ai_api_key/{}", credential.id)).unwrap();
        assert_eq!(stored.as_deref(), Some("sk-svc456"));
        assert!(set_service_key(&db, &secrets, std::slice::from_ref(&profile.id), "\u{200B} ").is_err());

        // A row whose key is not in this device's secrets.db (a restored
        // library) is listed as not here; the rest are.
        assert!(list_credentials_here(&db, &secrets, Some(&profile.id)).unwrap()[0].on_this_device);
        secrets.delete(&format!("ai_api_key/{}", credential.id)).unwrap();
        let listed = list_credentials_here(&db, &secrets, Some(&profile.id)).unwrap();
        assert_eq!(listed.len(), 1);
        assert!(!listed[0].on_this_device);
    }

    #[test]
    fn local_endpoints_are_not_throttled() {
        assert!(is_local_endpoint("http://localhost:1234/v1"));
        assert!(is_local_endpoint("http://127.0.0.1:11434/api"));
        assert!(is_local_endpoint("http://[::1]:1234/v1"));
        assert!(!is_local_endpoint("https://localhost.example.com/v1"));
    }

    #[tokio::test]
    async fn dropped_cancel_sender_does_not_cancel_request() {
        let receiver = watch::channel(false).1;
        let mut receiver = receiver;

        assert!(
            tokio::time::timeout(Duration::from_millis(20), wait_cancelled(&mut receiver),)
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn live_cancel_sender_wakes_request() {
        let (sender, mut receiver) = watch::channel(false);
        sender.send(true).unwrap();

        tokio::time::timeout(Duration::from_millis(20), wait_cancelled(&mut receiver))
            .await
            .expect("cancellation should wake the request");
    }

    #[test]
    fn effort_rides_the_chat_path_and_only_spreads_when_opted_in() {
        let mut view = AiProfileView {
            id: "p".into(),
            label: "p".into(),
            provider: "custom".into(),
            auth_mode: "api_key".into(),
            base_url: Some("https://gateway.example".into()),
            api_mode: "chat_completions".into(),
            model: "m".into(),
            temperature: 0.3,
            reasoning_effort: Some("high".into()),
            reasoning_effort_all_features: false,
            keep_alive: None,
            enabled: true,
            priority: 0,
            state: "active".into(),
            cooldown_until: None,
            last_error_kind: None,
            last_used_at: None,
            last_latency_ms: None,
        };

        assert_eq!(effort_for(&view, AiRequestPurpose::Chat), Some("high"));
        // A vocabulary card or an inline translation should not pay for deep
        // thinking just because the chat profile asked for it — and staying
        // quiet is not enough, because the model's own default is to think.
        assert_eq!(
            effort_for(&view, AiRequestPurpose::Utility),
            Some(NO_REASONING)
        );

        // Building a book's alias table is Lantern's own prompt, but the work
        // is inference across sixty summaries rather than filling in a shape,
        // so it sits in the same tier as chat and keeps the reader's level.
        assert_eq!(effort_for(&view, AiRequestPurpose::Analysis), Some("high"));
        assert_eq!(
            effort_for(&view, AiRequestPurpose::BackgroundAnalysis),
            Some("high")
        );
        assert_eq!(
            effort_for(&view, AiRequestPurpose::BackgroundUtility),
            Some(NO_REASONING)
        );

        view.reasoning_effort_all_features = true;
        assert_eq!(effort_for(&view, AiRequestPurpose::Utility), Some("high"));
    }

    /// A profile with no level of its own still asks Lantern's own prompts not
    /// to think. That case is the whole point: the reader never touched the
    /// setting, and the model reasons for forty seconds over one word.
    #[test]
    fn an_unconfigured_profile_still_turns_reasoning_off_for_lanterns_own_prompts() {
        let mut view = profile("deepseek", None);
        view.reasoning_effort = None;
        assert_eq!(effort_for(&view, AiRequestPurpose::Chat), None);
        assert_eq!(
            effort_for(&view, AiRequestPurpose::Utility),
            Some(NO_REASONING)
        );
        // And an analysis prompt sends nothing rather than `none` — the reader
        // set no level, so the model uses its own default and is free to think.
        assert_eq!(effort_for(&view, AiRequestPurpose::Analysis), None);

        // Opting every feature in hands the request back to the reader's
        // setting, including their decision to set nothing.
        view.reasoning_effort_all_features = true;
        assert_eq!(effort_for(&view, AiRequestPurpose::Utility), None);
    }

    #[test]
    fn a_gateway_that_listed_its_levels_is_not_asked_for_none_again() {
        let dir = tempfile::TempDir::new().unwrap();
        let db = Db::init(dir.path()).unwrap();
        let mut view = profile("custom", Some("https://gateway.example/v1"));
        view.model = "model-a".into();
        view.reasoning_effort = None;
        let profile = AiProfile { view };

        // Nothing learned yet: worth one attempt.
        assert!(endpoint_may_accept(&db, &profile, NO_REASONING));

        let (base_url, model) =
            effort_hint_key("custom", Some("https://gateway.example/v1"), "model-a");
        store_effort_hints(&db, &base_url, &model, &["low".into(), "high".into()]);
        // This gateway named its levels and `none` was not among them. Sending
        // it anyway would cost a rejection and a retry on every single lookup.
        assert!(!endpoint_may_accept(&db, &profile, NO_REASONING));
        assert!(endpoint_may_accept(&db, &profile, "low"));

        // A level the reader picked is always sent. Dropping it silently would
        // make their setting a lie; a rejection at least tells them.
        let mut view = profile.view.clone();
        view.reasoning_effort = Some("x-high".into());
        let chosen = AiProfile { view };
        assert!(endpoint_may_accept(&db, &chosen, "x-high"));
    }

    #[test]
    fn reasoning_effort_normalizes_case_and_rejects_junk() {
        assert_eq!(
            normalize_reasoning_effort(Some("  X-High ".into())).unwrap(),
            Some("x-high".to_string())
        );
        // Blank is "send nothing", which is not the same as the literal `none`.
        assert_eq!(
            normalize_reasoning_effort(Some("   ".into())).unwrap(),
            None
        );
        assert_eq!(
            normalize_reasoning_effort(Some("none".into())).unwrap(),
            Some("none".to_string())
        );
        assert!(normalize_reasoning_effort(Some("high\"; drop".into())).is_err());
        assert!(normalize_reasoning_effort(Some("x".repeat(33))).is_err());
    }

    #[test]
    fn supported_efforts_are_learned_from_the_rejection_body() {
        assert_eq!(
            parse_supported_values(
                "status=400 message=Invalid value: 'x-high'. Supported values are: 'low', 'medium', and 'high'."
            ),
            vec!["low", "medium", "high"]
        );
        assert_eq!(
            parse_supported_values("status=400 message=must be one of low, medium, high"),
            vec!["low", "medium", "high"]
        );
        // Most gateways say nothing useful; learning stays opportunistic.
        assert!(parse_supported_values("status=400 message=bad request").is_empty());
    }

    #[test]
    fn effort_hints_are_scoped_to_a_model_not_just_a_gateway() {
        let dir = tempfile::TempDir::new().unwrap();
        let db = Db::init(dir.path()).unwrap();

        let (base_url, model) =
            effort_hint_key("custom", Some("https://gateway.example/v1/"), "model-a");
        store_effort_hints(&db, &base_url, &model, &["low".into(), "high".into()]);

        let hints =
            reasoning_effort_options(&db, "custom", Some("https://gateway.example/v1"), "model-a")
                .unwrap();
        assert_eq!(hints.options, vec!["low".to_string(), "high".to_string()]);
        // The UI dates the hint, so a stored row always carries a timestamp.
        assert!(hints.updated_at.is_some());
        // A sibling model on the same gateway must not inherit them.
        assert!(reasoning_effort_options(
            &db,
            "custom",
            Some("https://gateway.example/v1"),
            "model-b"
        )
        .unwrap()
        .options
        .is_empty());

        forget_reasoning_effort_options(
            &db,
            "custom",
            Some("https://gateway.example/v1"),
            "model-a",
        )
        .unwrap();
        assert!(reasoning_effort_options(
            &db,
            "custom",
            Some("https://gateway.example/v1"),
            "model-a"
        )
        .unwrap()
        .options
        .is_empty());
    }

    #[test]
    fn hint_key_falls_back_to_the_provider_default_endpoint() {
        assert_eq!(
            effort_hint_key("openai", None, "gpt-4o-mini"),
            (
                "https://api.openai.com".to_string(),
                "gpt-4o-mini".to_string()
            )
        );
    }

    #[test]
    fn cancelled_errors_are_classified_separately_from_network_failures() {
        let error = AppError::Other("AI_REQUEST_CANCELLED".to_string());

        assert_eq!(classify_error(&error), AiErrorKind::Cancelled);
        assert!(!classify_error(&error).retryable());
    }

    #[test]
    fn timeouts_are_explicit_and_never_replayed() {
        for code in [
            "AI_FIRST_BYTE_TIMEOUT",
            "AI_STREAM_IDLE_TIMEOUT",
            "AI_TOTAL_TIMEOUT",
        ] {
            let kind = classify_error(&AppError::Ai(code.to_string()));
            assert_eq!(kind, AiErrorKind::Timeout);
            assert!(!may_continue_after(kind, false));
        }
    }

    /// Stop and start racing each other must never both come up empty. Either
    /// the cancel finds the live request, or the registration finds the flag
    /// the cancel left behind — never neither, which is a request that keeps
    /// streaming after the reader pressed Stop.
    ///
    /// This guards the invariant, not the old bug: the window the fix closed
    /// was a few instructions wide, and running the two threads against the old
    /// code never lost a cancel in thousands of rounds. It is here so that a
    /// later change which widens that window has something to trip over.
    #[test]
    fn stop_pressed_while_a_request_is_registering_is_never_dropped() {
        for round in 0..500 {
            let request_id = format!("race-{round}");
            let gate = Arc::new(std::sync::Barrier::new(2));
            let canceller = std::thread::spawn({
                let request_id = request_id.clone();
                let gate = Arc::clone(&gate);
                move || {
                    gate.wait();
                    cancel_request(&request_id)
                }
            });
            gate.wait();
            let receiver = register_request(&request_id);
            assert!(canceller.join().unwrap());

            let stopped = *receiver.borrow() || has_pending_cancellation(&request_id);
            assert!(stopped, "round {round} lost the cancel");

            finish_request(&request_id);
            take_pending_cancellation(&request_id);
        }
    }

    fn provider_error(rest: &str) -> AppError {
        AppError::Ai(format!("AI_PROVIDER_HTTP provider=custom {rest}"))
    }

    /// A spent allowance and a request sent too fast both arrive as 429. Only
    /// the code tells them apart, and getting it wrong is expensive in both
    /// directions: a minute's cooldown on a spent quota just fails again, and
    /// an hour's cooldown on a rate limit sidelines a working key.
    #[test]
    fn a_429_is_read_by_its_code_not_by_its_status() {
        assert_eq!(
            classify_error(&provider_error("status=429 code=insufficient_quota")),
            AiErrorKind::Quota
        );
        assert_eq!(
            classify_error(&provider_error("status=429 type=rate_limit_error")),
            AiErrorKind::RateLimit
        );
        // Prose that merely mentions the word does not outrank the status.
        assert_eq!(
            classify_error(&provider_error("status=429 code=quota_rate_exceeded")),
            AiErrorKind::RateLimit
        );
        // With no status at all, the word is the only evidence there is.
        assert_eq!(
            classify_error(&AppError::Ai("monthly quota reached".to_string())),
            AiErrorKind::Quota
        );
    }

    /// The old rule matched bare `insufficient`, so anything a provider called
    /// insufficient — permissions, context length — put the key in `quota` and
    /// took it out of the route for an hour.
    #[test]
    fn insufficient_alone_is_not_a_spent_quota() {
        assert_eq!(
            classify_error(&provider_error(
                "status=400 code=insufficient_context_length"
            )),
            AiErrorKind::Request
        );
        assert_eq!(
            classify_error(&provider_error("status=403 code=insufficient_permissions")),
            AiErrorKind::Permission
        );
    }

    /// Statuses are read as numbers now, so the ones nobody listed still land
    /// in the right class: Anthropic's 529 is a provider outage, and a 4xx that
    /// named neither a key nor an allowance is a bad request — worth stopping
    /// on rather than replaying under every remaining key.
    #[test]
    fn unlisted_statuses_land_with_their_own_class() {
        assert_eq!(
            classify_error(&provider_error("status=529 type=overloaded_error")),
            AiErrorKind::Provider5xx
        );
        assert_eq!(
            classify_error(&provider_error("status=520")),
            AiErrorKind::Provider5xx
        );
        for status in ["status=405", "status=409", "status=415"] {
            let kind = classify_error(&provider_error(status));
            assert_eq!(kind, AiErrorKind::Request, "{status}");
            assert!(!kind.retryable(), "{status}");
        }
    }

    /// new-api and one-api, the relays most readers use, answer a spent
    /// balance with a 403. Read as a 403 it told the reader their key had no
    /// permission, which sent them to replace a key that was fine.
    #[test]
    fn a_relay_out_of_credit_is_out_of_credit_not_forbidden() {
        for rest in [
            "status=403 type=new_api_error code=insufficient_user_quota",
            "status=403 type=one_api_error code=pre_consume_token_quota_failed",
            "status=402 type=billing_error",
        ] {
            assert_eq!(
                classify_error(&provider_error(rest)),
                AiErrorKind::Quota,
                "{rest}"
            );
        }
        assert_eq!(
            classify_error(&provider_error(
                "status=403 type=request_forbidden code=unsupported_country_region_territory"
            )),
            AiErrorKind::Region
        );
        assert_eq!(
            classify_error(&provider_error("status=403 type=permission_error")),
            AiErrorKind::Permission
        );
    }

    /// A missing model, an over-long prompt and a refusal each have their own
    /// fix, so each gets its own kind instead of the catch-all `request`.
    #[test]
    fn request_shaped_failures_say_which_request_problem_it_was() {
        for rest in [
            "status=404 type=invalid_request_error code=model_not_found",
            // new-api: no channel serves this model in the reader's group.
            "status=503 type=new_api_error code=model_not_found",
            // DeepSeek names an unknown model only in prose; see `message_hint`.
            "status=400 type=invalid_request_error code=invalid_request_error hint=model_not_found",
        ] {
            assert_eq!(
                classify_error(&provider_error(rest)),
                AiErrorKind::ModelNotFound,
                "{rest}"
            );
        }
        for rest in [
            "status=400 type=invalid_request_error code=context_length_exceeded",
            "status=400 type=invalid_request_error hint=context_too_long",
        ] {
            assert_eq!(
                classify_error(&provider_error(rest)),
                AiErrorKind::ContextTooLong,
                "{rest}"
            );
        }
        assert_eq!(
            classify_error(&provider_error("status=400 code=content_policy_violation")),
            AiErrorKind::Policy
        );
        // Still `request`: a 4xx that names nothing more specific.
        assert_eq!(
            classify_error(&provider_error("status=404")),
            AiErrorKind::Request
        );
    }

    /// An answer that stopped part-way is not a network that never answered:
    /// the reader is told it was cut off, and F2 continues it.
    #[test]
    fn a_stream_that_stops_part_way_is_interrupted() {
        for message in [
            "AI_STREAM_INTERRUPTED: error decoding response body",
            "AI_STREAM_INCOMPLETE",
        ] {
            let kind = classify_error(&AppError::Ai(message.to_string()));
            assert_eq!(kind, AiErrorKind::Interrupted, "{message}");
            assert!(may_continue_after(kind, false));
            assert!(!may_continue_after(kind, true));
        }
        assert_eq!(
            classify_error(&AppError::Ai(
                "error sending request for url (https://api.example.com/v1/chat/completions)"
                    .to_string()
            )),
            AiErrorKind::Network
        );
    }

    fn view(id: &str, label: &str, base_url: Option<&str>) -> AiProfileView {
        AiProfileView {
            id: id.to_string(),
            label: label.to_string(),
            provider: "custom".to_string(),
            auth_mode: "api_key".to_string(),
            base_url: base_url.map(str::to_string),
            api_mode: "auto".to_string(),
            model: "gpt-6-luna".to_string(),
            temperature: 0.3,
            reasoning_effort: None,
            reasoning_effort_all_features: false,
            keep_alive: None,
            enabled: true,
            priority: 0,
            state: "active".to_string(),
            cooldown_until: None,
            last_error_kind: None,
            last_used_at: None,
            last_latency_ms: None,
        }
    }

    /// The failure the webview reads: every service tried, in route order,
    /// with its own reason, and nothing a credential could hide in.
    #[test]
    fn a_route_failure_names_each_service_tried_and_reads_back_as_its_kind() {
        let mut failures = RouteFailures::default();
        let relay = view(
            "relay",
            "Relay A",
            Some("https://user:secret@api.relay-a.example/v1?key=abc"),
        );
        let deepseek = AiProfileView {
            provider: "deepseek".to_string(),
            base_url: None,
            ..view("deepseek", "DeepSeek", None)
        };
        failures.record_error(
            &relay,
            &provider_error("status=403 code=insufficient_user_quota"),
            AiErrorKind::Quota,
        );
        failures.record_error(
            &deepseek,
            &provider_error("status=401 type=authentication_error"),
            AiErrorKind::Auth,
        );
        // A second key of the same service replaces its line, not adds one.
        failures.record_error(
            &deepseek,
            &provider_error("status=500"),
            AiErrorKind::Provider5xx,
        );
        let error = failures.finish("provider_5xx", provider_error("status=500"));
        let message = error.to_string();
        assert!(message.contains(ROUTE_FAILED), "{message}");
        assert!(!message.contains("secret"), "{message}");
        assert!(!message.contains("key=abc"), "{message}");
        assert!(!message.contains("/v1"), "{message}");

        let failure = route_failure(&error).expect("route failure");
        assert_eq!(failure.kind, "provider_5xx");
        assert_eq!(failure.services.len(), 2);
        assert_eq!(failure.services[0].kind, "quota");
        assert_eq!(failure.services[0].status, Some(403));
        assert_eq!(
            failure.services[0].site.as_deref(),
            Some("https://api.relay-a.example")
        );
        assert_eq!(failure.services[1].kind, "provider_5xx");
        assert_eq!(
            failure.services[1].site.as_deref(),
            Some("https://api.deepseek.com")
        );
        assert!(failure.services[1].retry_at.is_some());

        // Read back by kind, never by text: the labels must not decide it.
        assert_eq!(classify_error(&error), AiErrorKind::Provider5xx);
        assert_eq!(route_failure_kind(&error), Some("provider_5xx"));
        assert_eq!(route_failure_kind(&provider_error("status=500")), None);
    }

    #[test]
    fn every_kind_reads_back_from_its_own_name() {
        for kind in [
            AiErrorKind::Cancelled,
            AiErrorKind::CredentialInvalid,
            AiErrorKind::Auth,
            AiErrorKind::Permission,
            AiErrorKind::Region,
            AiErrorKind::RateLimit,
            AiErrorKind::StillBusy,
            AiErrorKind::Quota,
            AiErrorKind::ModelNotFound,
            AiErrorKind::Timeout,
            AiErrorKind::Network,
            AiErrorKind::Interrupted,
            AiErrorKind::Provider5xx,
            AiErrorKind::Protocol,
            AiErrorKind::Request,
            AiErrorKind::ContextTooLong,
            AiErrorKind::Policy,
            AiErrorKind::NotConfigured,
        ] {
            assert_eq!(AiErrorKind::from_str(kind.as_str()), Some(kind));
        }
        assert_eq!(
            AiErrorKind::from_str("key_missing"),
            Some(AiErrorKind::CredentialInvalid)
        );
        assert_eq!(AiErrorKind::from_str("nonsense"), None);
    }

    #[test]
    fn a_route_that_reached_no_service_keeps_its_own_error() {
        let error = RouteFailures::default().finish(
            "network",
            AppError::Other("AI_NOT_CONFIGURED".to_string()),
        );
        assert_eq!(error.to_string(), "AI_NOT_CONFIGURED");

        let mut failures = RouteFailures::default();
        failures.record(&view("p", "P", None), "network", None, None);
        let cancelled = failures.finish(
            "cancelled",
            AppError::Other("AI_REQUEST_CANCELLED".to_string()),
        );
        assert_eq!(cancelled.to_string(), "AI_REQUEST_CANCELLED");
    }

    /// Locks §8.3 for the quota state too: an hour is Lantern guessing when an
    /// allowance resets, and a stated time beats a guess.
    #[test]
    fn retry_after_overrides_the_default_quota_cooldown() {
        let now = 1_000;
        assert_eq!(
            profile_health_state(Some(AiErrorKind::Quota), Some(90_000), now),
            Some(("quota", Some(now + 90_000)))
        );
    }

    /// A key and a profile reach the same verdict everywhere except one arm:
    /// "nothing is configured" is a statement about the profile, and a key that
    /// inherits it would be sidelined for a problem it cannot cause.
    #[test]
    fn credential_health_matches_profile_health_apart_from_unavailable() {
        let now = 1_000;
        for kind in [
            AiErrorKind::CredentialInvalid,
            AiErrorKind::Auth,
            AiErrorKind::Permission,
            AiErrorKind::Region,
            AiErrorKind::Quota,
            AiErrorKind::RateLimit,
            AiErrorKind::StillBusy,
            AiErrorKind::Timeout,
            AiErrorKind::Network,
            AiErrorKind::Interrupted,
            AiErrorKind::Provider5xx,
            AiErrorKind::Protocol,
            AiErrorKind::Request,
            AiErrorKind::ContextTooLong,
            AiErrorKind::Policy,
            AiErrorKind::Cancelled,
        ] {
            assert_eq!(
                credential_health_state(Some(kind), None, now),
                profile_health_state(Some(kind), None, now),
                "{}",
                kind.as_str()
            );
        }
        // A missing model rests the service, never the key: the key works, and
        // a key rest would outlive the reader fixing the model name.
        assert_eq!(
            profile_health_state(Some(AiErrorKind::ModelNotFound), None, now),
            Some(("cooldown", Some(now + 60 * 60 * 1000)))
        );
        assert_eq!(
            credential_health_state(Some(AiErrorKind::ModelNotFound), None, now),
            Some(("active", None))
        );
        assert_eq!(
            profile_health_state(Some(AiErrorKind::NotConfigured), None, now),
            Some(("unavailable", None))
        );
        assert_eq!(
            credential_health_state(Some(AiErrorKind::NotConfigured), None, now),
            Some(("active", None))
        );
    }

    #[test]
    fn profile_health_distinguishes_invalid_and_unconfigured_credentials() {
        assert_eq!(
            profile_health_state(Some(AiErrorKind::CredentialInvalid), None, 1_000),
            Some(("invalid", None))
        );
        assert_eq!(
            profile_health_state(Some(AiErrorKind::NotConfigured), None, 1_000),
            Some(("unavailable", None))
        );
        assert_eq!(
            profile_health_state(Some(AiErrorKind::Cancelled), None, 1_000),
            None
        );
    }

    /// Locks §8.3: an authentication failure is not retryable on the key that
    /// produced it, but the call route as a whole can still recover. The
    /// traversal has to reach the next credential, and then the next model.
    #[test]
    fn auth_failures_do_not_end_the_traversal() {
        for kind in [
            AiErrorKind::CredentialInvalid,
            AiErrorKind::Auth,
            AiErrorKind::Permission,
        ] {
            assert!(
                may_continue_after(kind, false),
                "{} should let the route continue",
                kind.as_str()
            );
        }
    }

    #[test]
    fn rate_limits_and_outages_continue_but_uncertain_replays_do_not() {
        for kind in [
            AiErrorKind::RateLimit,
            AiErrorKind::StillBusy,
            AiErrorKind::Quota,
            AiErrorKind::Region,
            AiErrorKind::ModelNotFound,
            AiErrorKind::Network,
            AiErrorKind::Interrupted,
            AiErrorKind::Provider5xx,
        ] {
            assert!(may_continue_after(kind, false), "{}", kind.as_str());
        }
        // A rejected request shape is rejected everywhere, and a cancelled one
        // was cancelled on purpose. Neither is worth another model.
        for kind in [
            AiErrorKind::Request,
            AiErrorKind::ContextTooLong,
            AiErrorKind::Policy,
            AiErrorKind::Timeout,
            AiErrorKind::Protocol,
            AiErrorKind::NotConfigured,
            AiErrorKind::Cancelled,
        ] {
            assert!(!may_continue_after(kind, false), "{}", kind.as_str());
        }
    }

    /// Locks §5.3: once the reader can see output — body text or a non-empty
    /// reasoning delta — no failure switches models, however recoverable.
    #[test]
    fn nothing_switches_models_once_output_has_reached_the_reader() {
        for kind in [
            AiErrorKind::RateLimit,
            AiErrorKind::Network,
            AiErrorKind::Provider5xx,
            AiErrorKind::Auth,
        ] {
            assert!(
                !may_continue_after(kind, true),
                "{} must not switch after output",
                kind.as_str()
            );
        }
    }

    /// Locks §3: a spent quota lasts about an hour and a rate limit about a
    /// minute. Collapsing them into one state would make the settings page
    /// unable to tell the user which one they are waiting out.
    #[test]
    fn quota_is_its_own_state_and_outlasts_a_rate_limit() {
        let now = 1_000;
        assert_eq!(
            profile_health_state(Some(AiErrorKind::Quota), None, now),
            Some(("quota", Some(now + 60 * 60 * 1000)))
        );
        assert_eq!(
            profile_health_state(Some(AiErrorKind::RateLimit), None, now),
            Some(("cooldown", Some(now + 60 * 1000)))
        );
    }

    /// Locks §8.3: when the provider says how long to wait, that beats our own
    /// default — it is the only recovery time anyone actually knows.
    #[test]
    fn retry_after_overrides_the_default_rate_limit_cooldown() {
        let now = 1_000;
        assert_eq!(
            profile_health_state(Some(AiErrorKind::RateLimit), Some(5_000), now),
            Some(("cooldown", Some(now + 5_000)))
        );
    }

    #[test]
    fn transport_failures_cool_down_briefly() {
        let now = 1_000;
        for kind in [
            AiErrorKind::Network,
            AiErrorKind::Provider5xx,
            AiErrorKind::Timeout,
            AiErrorKind::Protocol,
        ] {
            assert_eq!(
                profile_health_state(Some(kind), None, now),
                Some(("cooldown", Some(now + 30 * 1000))),
                "{}",
                kind.as_str()
            );
        }
    }

    /// Locks §8.3: stopping a request is the user's own doing, and must leave
    /// no trace on a model's health — otherwise a habit of hitting Stop would
    /// slowly cool down a route that never failed.
    #[test]
    fn cancelling_writes_no_health_at_all() {
        assert_eq!(
            profile_health_state(Some(AiErrorKind::Cancelled), None, 1_000),
            None
        );
        // Same for a credential: `update_credential_health` reads the same
        // decision, so a `None` here is a write that never happens.
        assert!(!may_continue_after(AiErrorKind::Cancelled, false));
    }

    /// Locks §5.4: a retry the user asked for outranks a cooldown Lantern
    /// recorded on its own, so every deadline has already passed.
    #[test]
    fn a_manual_retry_outlasts_every_cooldown() {
        assert_eq!(cooldown_cutoff(AiRetryMode::Manual), i64::MAX);
        assert!(cooldown_cutoff(AiRetryMode::Automatic) < i64::MAX);
        assert_eq!(retry_mode(Some(true)), AiRetryMode::Manual);
        assert_eq!(retry_mode(Some(false)), AiRetryMode::Automatic);
        assert_eq!(retry_mode(None), AiRetryMode::Automatic);
    }

    /// Locks the §11 acceptance case end to end, against a real database: a
    /// free model sits ahead of a paid one, spends its quota, and the paid model
    /// takes over — then every later request inside the same hour goes straight
    /// to the paid model without retrying the spent one.
    #[test]
    fn a_spent_free_model_leaves_the_route_until_its_window_ends() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let secrets = Secrets::init_in_memory().unwrap();
        let profile = |label: &str, model: &str| {
            let profile = create_profile(
                &db,
                label.to_string(),
                "custom".to_string(),
                "api_key".to_string(),
                Some("https://gateway.example/v1".to_string()),
                model.to_string(),
                0.2,
                None,
                false,
                None,
                true,
            )
            .unwrap();
            // A model with no key is not in the route at all, so give each one
            // something to answer with; what is under test here is the deadline.
            add_credential(
                &db,
                &secrets,
                profile.id.clone(),
                "Key".to_string(),
                format!("key-{label}"),
            )
            .unwrap();
            profile
        };
        let route = |cutoff: i64| {
            routable_profiles(&db, profiles(&db, true).unwrap(), cutoff)
                .unwrap()
                .into_iter()
                .map(|profile| profile.view.id)
                .collect::<Vec<_>>()
        };
        // Order of creation is route order, so the free model answers first.
        let free = profile("Free", "free-model");
        let paid = profile("Paid", "paid-model");

        let before = route(cooldown_cutoff(AiRetryMode::Automatic));
        assert_eq!(before, vec![free.id.clone(), paid.id.clone()]);

        // The free model spends its quota. This is the request the reader sees
        // the hand-off toast for: it expected `before[0]` and got the paid one.
        update_profile_health(
            &db,
            &profile_by_id(&db, &free.id).unwrap(),
            Some(AiErrorKind::Quota),
            None,
            None,
        );
        let spent = profile_by_id(&db, &free.id).unwrap().view;
        assert_eq!(spent.state, "quota");
        let deadline = spent.cooldown_until.expect("quota records a deadline");

        // Every later request inside the window: the paid model is now the head
        // of the route, so nothing is switched away from and nothing is
        // announced. The spent model is not called again to find that out.
        let during = route(cooldown_cutoff(AiRetryMode::Automatic));
        assert_eq!(during, vec![paid.id.clone()]);
        assert_ne!(before.first(), during.first());

        // Two exits from the window. The user asking again outranks our own
        // deadline, and the deadline itself eventually passes.
        assert_eq!(
            route(cooldown_cutoff(AiRetryMode::Manual)),
            vec![free.id.clone(), paid.id.clone()]
        );
        assert_eq!(route(deadline), vec![free.id.clone(), paid.id.clone()]);
        assert_eq!(route(deadline - 1), vec![paid.id.clone()]);
    }

    /// A rest is a preference between models, not a lock on the reader. With
    /// only one model configured there is no preference to express, so the
    /// request goes out during the rest instead of failing before it is sent.
    #[test]
    fn a_lone_resting_model_still_gets_the_request() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let secrets = Secrets::init_in_memory().unwrap();
        let only = create_profile(
            &db,
            "Only".to_string(),
            "custom".to_string(),
            "api_key".to_string(),
            Some("https://gateway.example/v1".to_string()),
            "model".to_string(),
            0.2,
            None,
            false,
            None,
            true,
        )
        .unwrap();
        add_credential(
            &db,
            &secrets,
            only.id.clone(),
            "Key".to_string(),
            "key".to_string(),
        )
        .unwrap();
        let route = |retry| {
            let enabled = profiles(&db, true).unwrap();
            route_for_request(&db, &enabled, retry)
                .unwrap()
                .0
                .into_iter()
                .map(|profile| profile.view.id)
                .collect::<Vec<_>>()
        };

        update_profile_health(
            &db,
            &profile_by_id(&db, &only.id).unwrap(),
            Some(AiErrorKind::RateLimit),
            None,
            None,
        );
        assert_eq!(profile_by_id(&db, &only.id).unwrap().view.state, "cooldown");
        // Neither an automatic attempt nor a hand-pressed retry is turned away.
        assert_eq!(route(AiRetryMode::Automatic), vec![only.id.clone()]);
        assert_eq!(route(AiRetryMode::Manual), vec![only.id.clone()]);

        // A second model changes the answer: now the rest has something to
        // express, and the request goes to the one that is not resting.
        let spare = create_profile(
            &db,
            "Spare".to_string(),
            "custom".to_string(),
            "api_key".to_string(),
            Some("https://gateway.example/v1".to_string()),
            "model".to_string(),
            0.2,
            None,
            false,
            None,
            true,
        )
        .unwrap();
        add_credential(
            &db,
            &secrets,
            spare.id.clone(),
            "Key".to_string(),
            "spare-key".to_string(),
        )
        .unwrap();
        assert_eq!(route(AiRetryMode::Automatic), vec![spare.id.clone()]);
        assert_eq!(
            route(AiRetryMode::Manual),
            vec![only.id.clone(), spare.id.clone()]
        );
    }

    /// A model with nothing to send is not part of the route either. It used to
    /// sit at the head of it, contribute nothing to every request, and make
    /// every request look like a fresh switch away from it.
    #[test]
    fn a_model_with_no_usable_key_leaves_the_route() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let secrets = Secrets::init_in_memory().unwrap();
        let profile = |label: &str| {
            create_profile(
                &db,
                label.to_string(),
                "custom".to_string(),
                "api_key".to_string(),
                Some("https://gateway.example/v1".to_string()),
                "model".to_string(),
                0.2,
                None,
                false,
                None,
                true,
            )
            .unwrap()
        };
        let key = |profile_id: &str| {
            add_credential(
                &db,
                &secrets,
                profile_id.to_string(),
                "Key".to_string(),
                format!("key-{profile_id}"),
            )
            .unwrap()
        };
        let route = || {
            routable_profiles(
                &db,
                profiles(&db, true).unwrap(),
                cooldown_cutoff(AiRetryMode::Automatic),
            )
            .unwrap()
            .into_iter()
            .map(|profile| profile.view.label)
            .collect::<Vec<_>>()
        };

        let empty = profile("Never given a key");
        let switched_off = profile("Key switched off");
        set_credential_enabled(&db, &key(&switched_off.id).id, false).unwrap();
        let rejected = profile("Key rejected");
        let dead = key(&rejected.id);
        update_credential_health(
            &db,
            &credential_by_id(&db, &dead.id).unwrap(),
            Some(AiErrorKind::CredentialInvalid),
            None,
        );
        let working = profile("Working");
        key(&working.id);

        assert_eq!(route(), vec!["Working".to_string()]);
        // None of them is cooling down, so none of them recovers on its own.
        for profile in [&empty, &switched_off, &rejected] {
            assert!(profile_by_id(&db, &profile.id)
                .unwrap()
                .view
                .cooldown_until
                .is_none());
        }
    }

    /// When the whole route is out, the reader is told which kind of out it is:
    /// resting ends by itself, the rest need them to do something, and the
    /// something differs.
    #[test]
    fn an_empty_route_says_which_kind_of_empty() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let secrets = Secrets::init_in_memory().unwrap();
        let profile = create_profile(
            &db,
            "Only".to_string(),
            "custom".to_string(),
            "api_key".to_string(),
            Some("https://gateway.example/v1".to_string()),
            "model".to_string(),
            0.2,
            None,
            false,
            None,
            true,
        )
        .unwrap();
        let reason = || {
            empty_route_error(
                &db,
                &profiles(&db, true).unwrap(),
                cooldown_cutoff(AiRetryMode::Automatic),
            )
            .unwrap()
            .to_string()
        };

        assert!(reason().contains("AI_NOT_CONFIGURED"));

        let credential = add_credential(
            &db,
            &secrets,
            profile.id.clone(),
            "Key".to_string(),
            "key".to_string(),
        )
        .unwrap();
        set_credential_enabled(&db, &credential.id, false).unwrap();
        assert!(reason().contains("AI_KEYS_DISABLED"));

        set_credential_enabled(&db, &credential.id, true).unwrap();
        update_credential_health(
            &db,
            &credential_by_id(&db, &credential.id).unwrap(),
            Some(AiErrorKind::CredentialInvalid),
            None,
        );
        assert!(reason().contains("AI_ALL_KEYS_INVALID"));

        // A model resting outranks its keys: it comes back on its own.
        update_profile_health(
            &db,
            &profile_by_id(&db, &profile.id).unwrap(),
            Some(AiErrorKind::RateLimit),
            None,
            None,
        );
        assert!(reason().contains("AI_KEYS_COOLING_DOWN"));
    }

    /// A model the user turned off is not part of the route at all, however
    /// healthy it looks — otherwise the switch toast could name a model the
    /// user had already dismissed.
    #[test]
    fn a_disabled_model_is_not_a_fallback() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let backup = create_profile(
            &db,
            "Backup".to_string(),
            "custom".to_string(),
            "api_key".to_string(),
            Some("https://gateway.example/v1".to_string()),
            "backup-model".to_string(),
            0.2,
            None,
            false,
            None,
            false,
        )
        .unwrap();

        assert!(!backup.enabled);
        assert!(profiles(&db, true).unwrap().is_empty());
        assert_eq!(profiles(&db, false).unwrap().len(), 1);
    }

    #[test]
    fn connection_attempt_serialization_is_diagnostic_and_redacted() {
        let error = AppError::Other(format!(
            "provider rejected secret-token {}",
            "x".repeat(400)
        ));
        let attempt = connection_test_attempt(
            None,
            Some(&error),
            Some(AiErrorKind::Auth),
            42,
            true,
            Some("secret-token"),
        );
        let value = serde_json::to_value(&attempt).unwrap();

        assert_eq!(value["error_kind"], "auth");
        assert_eq!(value["latency_ms"], 42);
        assert_eq!(value["request_sent"], true);
        let detail = value["error_detail"].as_str().unwrap();
        assert!(!detail.contains("secret-token"));
        assert!(detail.chars().count() <= 300);
    }

    async fn model_list_server(
        responses: Vec<(&'static str, &'static str)>,
    ) -> (String, tokio::task::JoinHandle<Vec<String>>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            let mut requests = Vec::with_capacity(responses.len());
            for (status, body) in responses {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut request = Vec::new();
                let mut buffer = [0_u8; 2048];
                while !request.windows(4).any(|window| window == b"\r\n\r\n") {
                    let read = stream.read(&mut buffer).await.unwrap();
                    if read == 0 {
                        break;
                    }
                    request.extend_from_slice(&buffer[..read]);
                }
                requests.push(String::from_utf8_lossy(&request).into_owned());
                let response = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                stream.write_all(response.as_bytes()).await.unwrap();
            }
            requests
        });
        (format!("http://{address}"), handle)
    }

    fn model_list_test_profile(db: &Db, base_url: String) -> AiProfileView {
        create_profile(
            db,
            "Models".to_string(),
            "custom".to_string(),
            "api_key".to_string(),
            Some(base_url),
            "placeholder".to_string(),
            0.2,
            None,
            false,
            None,
            true,
        )
        .unwrap()
    }

    fn profile(provider: &str, base_url: Option<&str>) -> AiProfileView {
        AiProfileView {
            id: "profile".to_string(),
            label: "Profile".to_string(),
            provider: provider.to_string(),
            auth_mode: "api_key".to_string(),
            base_url: base_url.map(str::to_string),
            api_mode: "chat_completions".to_string(),
            model: "model".to_string(),
            temperature: 0.2,
            reasoning_effort: None,
            reasoning_effort_all_features: false,
            keep_alive: None,
            enabled: true,
            priority: 0,
            state: "active".to_string(),
            cooldown_until: None,
            last_error_kind: None,
            last_used_at: None,
            last_latency_ms: None,
        }
    }

    fn profile_with_id(id: &str) -> AiProfile {
        let mut view = profile("custom", None);
        view.id = id.to_string();
        AiProfile { view }
    }

    fn set_choice(db: &Db, key: &str, value: &str) {
        db.conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO settings (key, value) VALUES (?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![key, value],
            )
            .unwrap();
    }

    /// Three usable models named a, b, c in that list order.
    fn three_models(db: &Db) -> Vec<String> {
        ["a", "b", "c"]
            .into_iter()
            .map(|name| {
                create_profile(
                    db,
                    name.to_string(),
                    "ollama".to_string(),
                    "api_key".to_string(),
                    Some("http://127.0.0.1:9".to_string()),
                    name.to_string(),
                    0.2,
                    None,
                    false,
                    None,
                    true,
                )
                .unwrap()
                .id
            })
            .collect()
    }

    fn route_ids(
        db: &Db,
        purpose: AiRequestPurpose,
        pinned: Option<&str>,
    ) -> AppResult<Vec<String>> {
        Ok(request_profiles(db, purpose, pinned)?
            .into_iter()
            .map(|profile| profile.view.id)
            .collect())
    }

    #[test]
    fn discussion_lookup_and_background_each_take_their_own_route() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let ids = three_models(&db);
        let [a, b, c] = [ids[0].clone(), ids[1].clone(), ids[2].clone()];

        // Nothing chosen: discussion and lookup go down the list; background
        // does not run at all.
        assert_eq!(route_ids(&db, AiRequestPurpose::Chat, None).unwrap(), ids);
        assert_eq!(
            route_ids(&db, AiRequestPurpose::Utility, None).unwrap(),
            ids
        );
        assert!(route_ids(&db, AiRequestPurpose::BackgroundUtility, None)
            .unwrap_err()
            .to_string()
            .contains("AI_BACKGROUND_NOT_CONFIGURED"));

        set_choice(&db, DISCUSSION_PROFILE_KEY, &b);
        set_choice(&db, LOOKUP_PROFILE_KEY, &c);
        set_choice(&db, BACKGROUND_PROFILE_KEY, &a);
        // Discussion: its own, then the rest in list order.
        assert_eq!(
            route_ids(&db, AiRequestPurpose::Chat, None).unwrap(),
            vec![b.clone(), a.clone(), c.clone()]
        );
        assert_eq!(
            route_ids(&db, AiRequestPurpose::Analysis, None).unwrap(),
            vec![b.clone(), a.clone(), c.clone()]
        );
        // Lookup: its own, then the discussion model, then the rest.
        assert_eq!(
            route_ids(&db, AiRequestPurpose::Utility, None).unwrap(),
            vec![c.clone(), b.clone(), a.clone()]
        );
        // Background: its own and nothing else.
        assert_eq!(
            route_ids(&db, AiRequestPurpose::BackgroundUtility, None).unwrap(),
            vec![a.clone()]
        );
        assert_eq!(
            route_ids(&db, AiRequestPurpose::BackgroundAnalysis, None).unwrap(),
            vec![a.clone()]
        );
        // An explicit pin is still exactly one model, whatever the purpose.
        assert_eq!(
            route_ids(&db, AiRequestPurpose::Utility, Some(&b)).unwrap(),
            vec![b.clone()]
        );
        assert_eq!(
            route_ids(&db, AiRequestPurpose::BackgroundUtility, Some(&c)).unwrap(),
            vec![c.clone()]
        );
    }

    #[test]
    fn an_empty_lookup_choice_follows_the_discussion_model() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let ids = three_models(&db);
        set_choice(&db, DISCUSSION_PROFILE_KEY, &ids[2]);
        set_choice(&db, LOOKUP_PROFILE_KEY, "  ");
        assert_eq!(
            route_ids(&db, AiRequestPurpose::Utility, None).unwrap(),
            vec![ids[2].clone(), ids[0].clone(), ids[1].clone()]
        );
        // Lookup and discussion on the same model: tried once, not twice.
        set_choice(&db, LOOKUP_PROFILE_KEY, &ids[2]);
        assert_eq!(
            route_ids(&db, AiRequestPurpose::Utility, None).unwrap(),
            vec![ids[2].clone(), ids[0].clone(), ids[1].clone()]
        );
    }

    #[test]
    fn a_chosen_model_switched_off_or_deleted_hands_on_but_background_stops() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let secrets = Secrets::init_in_memory().unwrap();
        let ids = three_models(&db);
        let [a, b, c] = [ids[0].clone(), ids[1].clone(), ids[2].clone()];
        set_choice(&db, DISCUSSION_PROFILE_KEY, &b);
        set_choice(&db, LOOKUP_PROFILE_KEY, &c);
        set_choice(&db, BACKGROUND_PROFILE_KEY, &b);

        set_profile_enabled(&db, &b, false).unwrap();
        assert_eq!(
            route_ids(&db, AiRequestPurpose::Chat, None).unwrap(),
            vec![a.clone(), c.clone()]
        );
        assert_eq!(
            route_ids(&db, AiRequestPurpose::Utility, None).unwrap(),
            vec![c.clone(), a.clone()]
        );
        assert!(route_ids(&db, AiRequestPurpose::BackgroundUtility, None)
            .unwrap_err()
            .to_string()
            .contains("AI_PROFILE_NOT_AVAILABLE"));
        assert!(ensure_background_profile_configured(&db).is_err());

        delete_profile(&db, &secrets, &c).unwrap();
        // The lookup model is gone: lookup borrows discussion's, which is off,
        // so the list is what is left.
        assert_eq!(
            route_ids(&db, AiRequestPurpose::Utility, None).unwrap(),
            vec![a.clone()]
        );
        set_profile_enabled(&db, &b, true).unwrap();
        assert!(ensure_background_profile_configured(&db).is_ok());
    }

    fn keyed_service_model(db: &Db, secrets: &Secrets, label: &str, key: &str) -> String {
        let profile = create_profile(
            db,
            label.to_string(),
            "custom".to_string(),
            "api_key".to_string(),
            Some("https://gateway.example/v1/".to_string()),
            "model-a".to_string(),
            0.2,
            None,
            false,
            None,
            true,
        )
        .unwrap();
        add_credential(
            db,
            secrets,
            profile.id.clone(),
            "Main".to_string(),
            key.to_string(),
        )
        .unwrap();
        profile.id
    }

    fn keys_of(db: &Db, secrets: &Secrets, profile_id: &str) -> Vec<String> {
        all_credentials_for(db, profile_id)
            .unwrap()
            .into_iter()
            .map(|credential| secrets.get(&credential.secret_ref).unwrap().unwrap())
            .collect()
    }

    #[test]
    fn models_added_to_a_service_share_its_key_and_follow_its_last_model() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let secrets = Secrets::init_in_memory().unwrap();
        let first = keyed_service_model(&db, &secrets, "Gateway", "sk-gateway");
        let spare = add_credential(
            &db,
            &secrets,
            first.clone(),
            "Spare".to_string(),
            "sk-spare".to_string(),
        )
        .unwrap();
        set_credential_enabled(&db, &spare.id, false).unwrap();
        let other = keyed_service_model(&db, &secrets, "Other", "sk-other");
        let second = add_service_models(&db, &secrets, &first, &["model-b".to_string()])
            .unwrap()
            .remove(0)
            .id;
        // `second` went right after `first`, before the other service.
        let added = add_service_models(
            &db,
            &secrets,
            &second,
            &[
                "model-c".to_string(),
                " ".to_string(),
                "model-d".to_string(),
            ],
        )
        .unwrap();
        assert_eq!(
            added.iter().map(|p| p.model.as_str()).collect::<Vec<_>>(),
            vec!["model-c", "model-d"]
        );
        let order: Vec<String> = list_profiles(&db)
            .unwrap()
            .into_iter()
            .map(|p| p.id)
            .collect();
        assert_eq!(
            order,
            vec![
                first.clone(),
                second.clone(),
                added[0].id.clone(),
                added[1].id.clone(),
                other.clone()
            ]
        );
        for profile in &added {
            assert_eq!(profile.label, "Gateway");
            assert_eq!(
                profile.base_url.as_deref(),
                Some("https://gateway.example/v1/")
            );
            assert_eq!(
                keys_of(&db, &secrets, &profile.id),
                vec!["sk-gateway", "sk-spare"]
            );
            let switched: Vec<bool> = list_credentials(&db, Some(&profile.id))
                .unwrap()
                .into_iter()
                .map(|credential| credential.enabled)
                .collect();
            assert_eq!(switched, vec![true, false], "the spare key came back on");
        }
        assert_eq!(keys_of(&db, &secrets, &other), vec!["sk-other"]);
    }

    #[test]
    fn a_service_key_name_and_deletion_change_every_model_of_it() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let secrets = Secrets::init_in_memory().unwrap();
        let first = keyed_service_model(&db, &secrets, "Gateway", "sk-old");
        add_credential(
            &db,
            &secrets,
            first.clone(),
            "Spare".to_string(),
            "sk-spare".to_string(),
        )
        .unwrap();
        let second = add_service_models(&db, &secrets, &first, &["model-b".to_string()])
            .unwrap()
            .remove(0)
            .id;
        let keyless = three_models(&db).remove(0);
        let service = vec![first.clone(), second.clone(), keyless.clone()];

        set_service_key(&db, &secrets, &service, "  sk-new ").unwrap();
        for id in &service {
            assert_eq!(keys_of(&db, &secrets, id), vec!["sk-new"], "{id}");
        }
        assert!(set_service_key(&db, &secrets, &service, " ").is_err());

        rename_service(&db, &service, " My gateway ").unwrap();
        for profile in list_profiles(&db).unwrap() {
            if service.contains(&profile.id) {
                assert_eq!(profile.label, "My gateway");
            }
        }

        let survivor = keyed_service_model(&db, &secrets, "Kept", "sk-kept");
        set_choice(&db, DISCUSSION_PROFILE_KEY, &first);
        set_choice(&db, LOOKUP_PROFILE_KEY, &second);
        set_choice(&db, BACKGROUND_PROFILE_KEY, &survivor);
        set_choice(&db, LEGACY_SUMMARY_PROFILE_KEY, &keyless);
        let secret_refs: Vec<String> = service
            .iter()
            .flat_map(|id| all_credentials_for(&db, id).unwrap())
            .map(|credential| credential.secret_ref)
            .collect();
        delete_service(&db, &secrets, &service).unwrap();
        let remaining: Vec<String> = list_profiles(&db)
            .unwrap()
            .into_iter()
            .map(|p| p.id)
            .collect();
        assert!(service.iter().all(|id| !remaining.contains(id)));
        for secret_ref in secret_refs {
            assert_eq!(secrets.get(&secret_ref).unwrap(), None);
        }
        assert_eq!(
            chosen_profile_id(&db, DISCUSSION_PROFILE_KEY).unwrap(),
            None
        );
        assert_eq!(chosen_profile_id(&db, LOOKUP_PROFILE_KEY).unwrap(), None);
        assert_eq!(
            chosen_profile_id(&db, LEGACY_SUMMARY_PROFILE_KEY).unwrap(),
            None
        );
        assert_eq!(
            chosen_profile_id(&db, BACKGROUND_PROFILE_KEY).unwrap(),
            Some(survivor)
        );
    }

    /// A pinned request never sees the other enabled profiles at all — quiz's
    /// hard pin, not a preference route_for_request could still wander from.
    #[test]
    fn pin_profile_narrows_to_only_the_pinned_id() {
        let enabled = vec![profile_with_id("a"), profile_with_id("b")];

        let pinned = pin_profile(enabled, Some("b")).unwrap();

        assert_eq!(
            pinned.into_iter().map(|p| p.view.id).collect::<Vec<_>>(),
            vec!["b".to_string()]
        );
    }

    /// Deleted, disabled, or never existed — `enabled` cannot tell the caller
    /// which, and the pin does not need to distinguish: any of the three
    /// means the request cannot be honored, so it fails before a provider is
    /// ever contacted rather than falling back onto a model the caller did
    /// not ask for.
    #[test]
    fn pin_profile_missing_id_fails_with_ai_profile_not_available() {
        let enabled = vec![profile_with_id("a"), profile_with_id("b")];

        let error = pin_profile(enabled, Some("missing")).unwrap_err();

        assert!(error.to_string().contains("AI_PROFILE_NOT_AVAILABLE"));
    }

    /// `None` is every caller that predates pinning: the enabled set passes
    /// through untouched, in the same order, for `route_for_request` to
    /// choose from exactly as it always has.
    #[test]
    fn pin_profile_none_leaves_the_enabled_set_unchanged() {
        let enabled = vec![profile_with_id("a"), profile_with_id("b")];
        let ids_before = enabled
            .iter()
            .map(|p| p.view.id.clone())
            .collect::<Vec<_>>();

        let pinned = pin_profile(enabled, None).unwrap();

        assert_eq!(
            pinned.into_iter().map(|p| p.view.id).collect::<Vec<_>>(),
            ids_before
        );
    }

    // A cap that a reasoning model can spend on thinking alone is not a cap on
    // the answer — it is a way to get no answer at all. Only Anthropic, which
    // requires the field, may see one.
    #[test]
    fn only_anthropic_is_sent_a_token_cap() {
        let capped = |provider: &str| {
            answer_token_limit(
                &AiProfile {
                    view: profile(provider, None),
                },
                Some(1536),
            )
        };
        assert_eq!(capped("anthropic"), Some(1536));
        assert_eq!(capped("deepseek"), None);
        assert_eq!(capped("openai"), None);
        assert_eq!(capped("custom"), None);
        assert_eq!(capped("ollama"), None);
        assert_eq!(
            answer_token_limit(
                &AiProfile {
                    view: profile("anthropic", None)
                },
                None
            ),
            None
        );
        assert_eq!(
            connection_test_token_limit(&AiProfile {
                view: profile("anthropic", None)
            }),
            Some(64)
        );
        assert_eq!(
            connection_test_token_limit(&AiProfile {
                view: profile("deepseek", None)
            }),
            None
        );
    }

    #[test]
    fn model_endpoints_normalize_provider_base_urls() {
        assert_eq!(
            models_endpoint(&profile("openai", None)).unwrap(),
            "https://api.openai.com/v1/models"
        );
        assert_eq!(
            models_endpoint(&profile("custom", Some("https://gateway.example/v1/"))).unwrap(),
            "https://gateway.example/v1/models"
        );
        assert_eq!(
            models_endpoint(&profile("anthropic", Some("https://api.anthropic.com/"))).unwrap(),
            "https://api.anthropic.com/v1/models?limit=1000"
        );
        assert_eq!(
            models_endpoint(&profile("ollama", Some("http://localhost:11434/api/"))).unwrap(),
            "http://localhost:11434/api/tags"
        );
        // LM Studio is OpenAI-shaped, unlike Ollama: it goes through
        // `compat_endpoint` and gains `/v1` rather than Ollama's `/api/tags`.
        assert_eq!(
            models_endpoint(&profile("lmstudio", Some("http://localhost:1234"))).unwrap(),
            "http://localhost:1234/v1/models"
        );
    }

    // Keyless means "authenticates with nothing" — Ollama and LM Studio both
    // run on localhost and take no credential. It says nothing about the wire
    // protocol: LM Studio still goes through the OpenAI-shaped paths above.
    #[test]
    fn keyless_local_provider_covers_ollama_and_lmstudio_only() {
        assert!(is_keyless_local_provider("ollama"));
        assert!(is_keyless_local_provider("lmstudio"));
        assert!(!is_keyless_local_provider("openai"));
        assert!(!is_keyless_local_provider("anthropic"));
        assert!(!is_keyless_local_provider("custom"));
        assert!(!is_keyless_local_provider("deepseek"));
    }

    #[test]
    fn deepseek_uses_its_unversioned_base_and_gains_v1() {
        // DeepSeek publishes no version segment, so the helper has to add one
        // rather than leave the path bare.
        assert_eq!(
            models_endpoint(&profile("deepseek", None)).unwrap(),
            "https://api.deepseek.com/v1/models"
        );
        assert_eq!(
            resolve_base_url(&profile("deepseek", None)).unwrap(),
            DEEPSEEK_BASE_URL
        );
        // An explicitly configured base still wins over the preset default, and
        // one that already carries a version segment keeps it.
        assert_eq!(
            models_endpoint(&profile("deepseek", Some("https://proxy.example/v4"))).unwrap(),
            "https://proxy.example/v4/models"
        );
    }

    #[test]
    fn deepseek_is_an_accepted_provider_and_needs_no_base_url() {
        let normalized = normalize_profile_config(
            "DeepSeek".to_string(),
            "deepseek".to_string(),
            "api_key".to_string(),
            None,
            "chat_completions".to_string(),
            "deepseek-v4-flash".to_string(),
            0.3,
            None,
        )
        .expect("deepseek is a supported provider");
        assert_eq!(normalized.1, "deepseek");
        // Unlike `custom`, an empty base URL is not an error: the preset knows
        // where DeepSeek lives.
        assert_eq!(normalized.3, None);

        // OAuth stays OpenAI-only.
        assert!(normalize_profile_config(
            "DeepSeek".to_string(),
            "deepseek".to_string(),
            "oauth".to_string(),
            None,
            "chat_completions".to_string(),
            "deepseek-v4-flash".to_string(),
            0.3,
            None,
        )
        .is_err());
    }

    /// Picking "LM Studio" or "custom endpoint" from the catalog creates the
    /// row *before* the reader can say which model it serves — the model list
    /// is fetched through the profile, so the profile has to exist first. The
    /// price of that is a row that cannot answer anything yet, and the rule is
    /// that it stays out of every route instead of being refused at the door.
    #[test]
    fn a_half_built_profile_saves_but_never_joins_the_route() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let add = |label: &str, base_url: Option<&str>, model: &str| {
            create_profile(
                &db,
                label.to_string(),
                "custom".to_string(),
                "api_key".to_string(),
                base_url.map(str::to_string),
                model.to_string(),
                0.3,
                None,
                false,
                None,
                true,
            )
            .expect("a half-built profile is a savable row")
        };
        let no_model = add("LM Studio", Some("http://localhost:1234"), "");
        let no_address = add("Custom", None, "some-model");
        let ready = add("Ready", Some("https://gateway.example"), "some-model");

        // The settings pane edits what it can see, so it sees all three.
        let listed: Vec<_> = list_profiles(&db)
            .unwrap()
            .into_iter()
            .map(|profile| profile.id)
            .collect();
        assert_eq!(
            listed,
            vec![no_model.id.clone(), no_address.id.clone(), ready.id.clone()]
        );

        // Routing sees only the one that could actually answer.
        let routable: Vec<_> = profiles(&db, true)
            .unwrap()
            .into_iter()
            .map(|profile| profile.view.id)
            .collect();
        assert_eq!(routable, vec![ready.id]);
    }

    #[test]
    fn openai_model_ids_are_trimmed_sorted_and_deduplicated() {
        let value = serde_json::json!({
            "data": [
                {"id": " z-model "},
                {"id": "a-model"},
                {"id": "a-model"},
                {"id": ""},
                {"unexpected": true}
            ]
        });
        assert_eq!(
            parse_model_ids("openai", &value).unwrap(),
            vec!["a-model".to_string(), "z-model".to_string()]
        );
    }

    #[test]
    fn ollama_model_ids_accept_model_and_legacy_name_fields() {
        let value = serde_json::json!({
            "models": [
                {"model": "qwen3:latest"},
                {"name": "llama3.2:latest"}
            ]
        });
        assert_eq!(
            parse_model_ids("ollama", &value).unwrap(),
            vec!["llama3.2:latest".to_string(), "qwen3:latest".to_string()]
        );
    }

    #[test]
    fn malformed_or_empty_model_lists_are_rejected() {
        assert!(parse_model_ids("openai", &serde_json::json!({"models": []})).is_err());
        assert!(parse_model_ids("openai", &serde_json::json!({"data": []})).is_err());
    }

    #[test]
    fn deleting_credential_removes_metadata_and_local_secret() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let secrets = Secrets::init_in_memory().unwrap();
        let profile = create_profile(
            &db,
            "Delete test".to_string(),
            "custom".to_string(),
            "api_key".to_string(),
            Some("https://api.example/v1".to_string()),
            "model".to_string(),
            0.2,
            None,
            false,
            None,
            true,
        )
        .unwrap();
        let credential = add_credential(
            &db,
            &secrets,
            profile.id,
            "Primary".to_string(),
            "secret".to_string(),
        )
        .unwrap();
        let secret_ref = credential_by_id(&db, &credential.id).unwrap().secret_ref;

        delete_credential(&db, &secrets, &credential.id).unwrap();

        assert!(credential_by_id(&db, &credential.id).is_err());
        assert_eq!(secrets.get(&secret_ref).unwrap(), None);
    }

    #[test]
    fn deleting_profile_removes_all_local_credentials() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let secrets = Secrets::init_in_memory().unwrap();
        let profile = create_profile(
            &db,
            "Delete profile".to_string(),
            "custom".to_string(),
            "api_key".to_string(),
            Some("https://api.example/v1".to_string()),
            "model".to_string(),
            0.2,
            None,
            false,
            None,
            true,
        )
        .unwrap();
        let first = add_credential(
            &db,
            &secrets,
            profile.id.clone(),
            "First".to_string(),
            "first-secret".to_string(),
        )
        .unwrap();
        let second = add_credential(
            &db,
            &secrets,
            profile.id.clone(),
            "Second".to_string(),
            "second-secret".to_string(),
        )
        .unwrap();
        let refs = [first.id, second.id].map(|id| credential_by_id(&db, &id).unwrap().secret_ref);

        delete_profile(&db, &secrets, &profile.id).unwrap();

        assert!(profile_by_id(&db, &profile.id).is_err());
        for secret_ref in refs {
            assert_eq!(secrets.get(&secret_ref).unwrap(), None);
        }
    }

    #[test]
    fn add_credential_reports_primary_and_cleanup_failures() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let secrets = Secrets::init_in_memory().unwrap();
        let profile = create_profile(
            &db,
            "Rollback add".to_string(),
            "custom".to_string(),
            "api_key".to_string(),
            Some("https://api.example/v1".to_string()),
            "model".to_string(),
            0.2,
            None,
            false,
            None,
            true,
        )
        .unwrap();
        db.conn
            .lock()
            .unwrap()
            .execute_batch(
                "CREATE TRIGGER fail_credential_insert
                 BEFORE INSERT ON ai_credentials
                 BEGIN SELECT RAISE(ABORT, 'forced metadata insert failure'); END;",
            )
            .unwrap();
        secrets.fail_next_delete_for_test();

        let error = add_credential(
            &db,
            &secrets,
            profile.id,
            "Primary".to_string(),
            "secret".to_string(),
        )
        .unwrap_err()
        .to_string();

        assert!(error.starts_with("AI_CREDENTIAL_ADD_ROLLBACK_FAILED:"));
        assert!(error.contains("forced metadata insert failure"));
        assert!(error.contains("TEST_SECRET_DELETE_FAILED"));
    }

    #[test]
    fn replace_credential_reports_primary_and_restore_failures() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let secrets = Secrets::init_in_memory().unwrap();
        let profile = create_profile(
            &db,
            "Rollback replace".to_string(),
            "custom".to_string(),
            "api_key".to_string(),
            Some("https://api.example/v1".to_string()),
            "model".to_string(),
            0.2,
            None,
            false,
            None,
            true,
        )
        .unwrap();
        let credential = add_credential(
            &db,
            &secrets,
            profile.id,
            "Primary".to_string(),
            "old-secret".to_string(),
        )
        .unwrap();
        db.conn
            .lock()
            .unwrap()
            .execute_batch(
                "CREATE TRIGGER fail_credential_update
                 BEFORE UPDATE OF masked_suffix ON ai_credentials
                 BEGIN SELECT RAISE(ABORT, 'forced metadata update failure'); END;",
            )
            .unwrap();
        secrets.fail_next_restore_for_test();

        let error = replace_credential(&db, &secrets, &credential.id, "new-secret")
            .unwrap_err()
            .to_string();

        assert!(error.starts_with("AI_CREDENTIAL_REPLACE_ROLLBACK_FAILED:"));
        assert!(error.contains("forced metadata update failure"));
        assert!(error.contains("TEST_SECRET_RESTORE_FAILED"));
    }

    #[test]
    fn stream_preflight_reads_credentials_from_the_local_table() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let secrets = Secrets::init_in_memory().unwrap();
        let profile = create_profile(
            &db,
            "Local credential".to_string(),
            "custom".to_string(),
            "api_key".to_string(),
            Some("https://api.example/v1".to_string()),
            "model".to_string(),
            0.2,
            None,
            false,
            None,
            true,
        )
        .unwrap();
        add_credential(
            &db,
            &secrets,
            profile.id,
            "Primary".to_string(),
            "secret".to_string(),
        )
        .unwrap();

        assert!(ensure_stream_credentials_accessible(&db, &secrets).is_ok());
    }

    #[test]
    fn stream_preflight_skips_missing_credentials_before_using_fallback() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let secrets = Secrets::init_in_memory().unwrap();
        let profile = create_profile(
            &db,
            "Fallback".to_string(),
            "custom".to_string(),
            "api_key".to_string(),
            Some("https://api.example/v1".to_string()),
            "model".to_string(),
            0.2,
            None,
            false,
            None,
            true,
        )
        .unwrap();
        let missing = add_credential(
            &db,
            &secrets,
            profile.id.clone(),
            "Missing".to_string(),
            "removed".to_string(),
        )
        .unwrap();
        let fallback = add_credential(
            &db,
            &secrets,
            profile.id,
            "Fallback".to_string(),
            "available".to_string(),
        )
        .unwrap();
        let missing_ref = credential_by_id(&db, &missing.id).unwrap().secret_ref;
        let fallback_ref = credential_by_id(&db, &fallback.id).unwrap().secret_ref;
        secrets.delete(&missing_ref).unwrap();

        assert!(ensure_stream_credentials_accessible(&db, &secrets).is_ok());
        assert_eq!(
            secrets.get(&fallback_ref).unwrap().as_deref(),
            Some("available")
        );
    }

    #[tokio::test]
    async fn model_list_tries_the_next_enabled_credential_after_auth_failure() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let secrets = Secrets::init_in_memory().unwrap();
        let (base_url, server) = model_list_server(vec![
            (
                "401 Unauthorized",
                r#"{"error":{"code":"invalid_api_key"}}"#,
            ),
            ("200 OK", r#"{"data":[{"id":"backup-model"}]}"#),
        ])
        .await;
        let profile = model_list_test_profile(&db, base_url);
        let first = add_credential(
            &db,
            &secrets,
            profile.id.clone(),
            "First".to_string(),
            "bad-key".to_string(),
        )
        .unwrap();
        let second = add_credential(
            &db,
            &secrets,
            profile.id.clone(),
            "Second".to_string(),
            "backup-key".to_string(),
        )
        .unwrap();

        let models = list_models(
            &db,
            &secrets,
            &profile.id,
            profile.provider.clone(),
            profile.auth_mode.clone(),
            profile.base_url.clone(),
        )
        .await
        .unwrap();
        let requests = server.await.unwrap();

        assert_eq!(models, vec!["backup-model".to_string()]);
        assert_eq!(requests.len(), 2);
        assert!(requests[0].contains("Bearer bad-key"));
        assert!(requests[1].contains("Bearer backup-key"));
        let credentials = list_credentials(&db, Some(&profile.id)).unwrap();
        assert_eq!(credentials[0].id, first.id);
        assert_eq!(credentials[0].state, "active");
        assert!(credentials[0].last_used_at.is_none());
        assert_eq!(credentials[1].id, second.id);
        assert_eq!(credentials[1].state, "active");
        assert!(credentials[1].last_used_at.is_none());
    }

    #[tokio::test]
    async fn model_list_does_not_rotate_keys_for_request_errors() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let secrets = Secrets::init_in_memory().unwrap();
        let (base_url, server) = model_list_server(vec![(
            "400 Bad Request",
            r#"{"error":{"code":"invalid_endpoint"}}"#,
        )])
        .await;
        let profile = model_list_test_profile(&db, base_url);
        add_credential(
            &db,
            &secrets,
            profile.id.clone(),
            "First".to_string(),
            "first-key".to_string(),
        )
        .unwrap();
        add_credential(
            &db,
            &secrets,
            profile.id.clone(),
            "Second".to_string(),
            "second-key".to_string(),
        )
        .unwrap();

        let error = list_models(
            &db,
            &secrets,
            &profile.id,
            profile.provider.clone(),
            profile.auth_mode.clone(),
            profile.base_url.clone(),
        )
        .await
        .unwrap_err();
        let requests = server.await.unwrap();

        assert!(error.to_string().contains("status=400"));
        assert_eq!(requests.len(), 1);
        assert!(requests[0].contains("Bearer first-key"));
        let credentials = list_credentials(&db, Some(&profile.id)).unwrap();
        assert!(credentials[0].last_error_kind.is_none());
        assert!(credentials[0].last_used_at.is_none());
        assert!(credentials[1].last_used_at.is_none());
    }

    /// Like `model_list_server`, but the count of requests that actually
    /// arrived is readable without joining the task — a router that stops
    /// early leaves the remaining responses unclaimed, and the test has to be
    /// able to see that without waiting for a connection that never comes.
    async fn counting_stream_server(
        responses: Vec<(&'static str, String)>,
    ) -> (String, Arc<std::sync::atomic::AtomicUsize>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let seen = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counter = Arc::clone(&seen);
        tokio::spawn(async move {
            for (status, body) in responses {
                let Ok((mut stream, _)) = listener.accept().await else {
                    return;
                };
                counter.fetch_add(1, Ordering::Relaxed);
                let mut request = Vec::new();
                let mut buffer = [0_u8; 2048];
                while !request.windows(4).any(|window| window == b"\r\n\r\n") {
                    let Ok(read) = stream.read(&mut buffer).await else {
                        return;
                    };
                    if read == 0 {
                        break;
                    }
                    request.extend_from_slice(&buffer[..read]);
                }
                let response = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(response.as_bytes()).await;
            }
        });
        (format!("http://{address}"), seen)
    }

    fn sse_answer(text: &str) -> String {
        format!("{}data: [DONE]\n\n", sse_delta(text))
    }

    fn responses_sse_answer(text: &str) -> String {
        format!(
            "data: {{\"type\":\"response.output_text.delta\",\"delta\":{text:?}}}\n\ndata: {{\"type\":\"response.completed\",\"response\":{{\"status\":\"completed\",\"output\":[{{\"type\":\"message\",\"status\":\"completed\",\"content\":[{{\"type\":\"output_text\",\"text\":{text:?}}}]}}]}}}}\n\n"
        )
    }

    async fn protocol_server(
        responses: Vec<(&'static str, &'static str, String)>,
    ) -> (String, Arc<Mutex<Vec<String>>>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let paths = Arc::new(Mutex::new(Vec::new()));
        let captured = Arc::clone(&paths);
        tokio::spawn(async move {
            for (status, content_type, body) in responses {
                let Ok((mut stream, _)) = listener.accept().await else {
                    return;
                };
                let mut request = Vec::new();
                let mut buffer = [0_u8; 4096];
                while !request.windows(4).any(|window| window == b"\r\n\r\n") {
                    let Ok(read) = stream.read(&mut buffer).await else {
                        return;
                    };
                    if read == 0 {
                        break;
                    }
                    request.extend_from_slice(&buffer[..read]);
                }
                if let Some(path) = String::from_utf8_lossy(&request)
                    .lines()
                    .next()
                    .and_then(|line| line.split_whitespace().nth(1))
                {
                    captured.lock().unwrap().push(path.to_string());
                }
                let response = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(response.as_bytes()).await;
            }
        });
        (format!("http://{address}"), paths)
    }

    async fn protocol_profile(
        db: &Db,
        secrets: &Secrets,
        base_url: String,
        api_mode: &str,
    ) -> AiProfileView {
        let profile = create_profile_with_api_mode(
            db,
            "Auto".to_string(),
            "custom".to_string(),
            "api_key".to_string(),
            Some(base_url),
            api_mode.to_string(),
            "model".to_string(),
            0.2,
            None,
            false,
            None,
            true,
        )
        .unwrap();
        add_credential(
            db,
            secrets,
            profile.id.clone(),
            "Key".to_string(),
            "secret".to_string(),
        )
        .unwrap();
        profile
    }

    #[tokio::test]
    async fn auto_switches_once_after_an_explicit_endpoint_rejection() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let secrets = Secrets::init_in_memory().unwrap();
        let (base_url, paths) = protocol_server(vec![
            (
                "404 Not Found",
                "application/json",
                r#"{"error":{"code":"unsupported_endpoint"}}"#.to_string(),
            ),
            ("200 OK", "text/event-stream", responses_sse_answer("OK")),
        ])
        .await;
        protocol_profile(&db, &secrets, base_url, "auto").await;
        let app = tauri::test::mock_app();

        route(&app, &db, &secrets).await.unwrap();

        assert_eq!(
            *paths.lock().unwrap(),
            vec!["/v1/chat/completions", "/v1/responses"]
        );
    }

    #[tokio::test]
    async fn concurrent_auto_requests_share_the_first_protocol_probe() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let secrets = Secrets::init_in_memory().unwrap();
        let (base_url, paths) = protocol_server(vec![
            (
                "404 Not Found",
                "application/json",
                r#"{"error":{"code":"unsupported_endpoint"}}"#.to_string(),
            ),
            ("200 OK", "text/event-stream", responses_sse_answer("first")),
            (
                "200 OK",
                "text/event-stream",
                responses_sse_answer("second"),
            ),
        ])
        .await;
        protocol_profile(&db, &secrets, base_url, "auto").await;
        let app = tauri::test::mock_app();

        let (first, second) = tokio::join!(route(&app, &db, &secrets), route(&app, &db, &secrets));
        first.unwrap();
        second.unwrap();

        assert_eq!(
            *paths.lock().unwrap(),
            vec!["/v1/chat/completions", "/v1/responses", "/v1/responses"]
        );
    }

    #[tokio::test]
    async fn auth_and_rate_limit_failures_never_switch_protocol() {
        for (status, body) in [
            (
                "401 Unauthorized",
                r#"{"error":{"code":"invalid_api_key"}}"#,
            ),
            (
                "429 Too Many Requests",
                r#"{"error":{"code":"rate_limit_exceeded"}}"#,
            ),
        ] {
            let directory = tempfile::TempDir::new().unwrap();
            let db = Db::init(directory.path()).unwrap();
            let secrets = Secrets::init_in_memory().unwrap();
            let (base_url, paths) =
                protocol_server(vec![(status, "application/json", body.to_string())]).await;
            protocol_profile(&db, &secrets, base_url, "auto").await;
            let app = tauri::test::mock_app();

            assert!(route(&app, &db, &secrets).await.is_err());
            assert_eq!(*paths.lock().unwrap(), vec!["/v1/chat/completions"]);
        }
    }

    #[tokio::test]
    async fn explicit_protocol_is_obeyed_without_probing_the_other_endpoint() {
        for (mode, expected_path, body) in [
            (
                "chat_completions",
                "/v1/chat/completions",
                sse_answer("chat"),
            ),
            (
                "responses",
                "/v1/responses",
                responses_sse_answer("responses"),
            ),
        ] {
            let directory = tempfile::TempDir::new().unwrap();
            let db = Db::init(directory.path()).unwrap();
            let secrets = Secrets::init_in_memory().unwrap();
            let (base_url, paths) =
                protocol_server(vec![("200 OK", "text/event-stream", body)]).await;
            protocol_profile(&db, &secrets, base_url, mode).await;
            let app = tauri::test::mock_app();

            route(&app, &db, &secrets).await.unwrap();
            assert_eq!(*paths.lock().unwrap(), vec![expected_path]);
        }
    }

    #[tokio::test]
    async fn both_protocols_accept_complete_non_stream_json_responses() {
        for (mode, expected_path, body) in [
            (
                "chat_completions",
                "/v1/chat/completions",
                r#"{"choices":[{"finish_reason":"stop","message":{"content":"chat"}}]}"#.to_string(),
            ),
            (
                "responses",
                "/v1/responses",
                r#"{"status":"completed","output":[{"type":"message","status":"completed","content":[{"type":"output_text","text":"responses"}]}]}"#.to_string(),
            ),
        ] {
            let directory = tempfile::TempDir::new().unwrap();
            let db = Db::init(directory.path()).unwrap();
            let secrets = Secrets::init_in_memory().unwrap();
            let (base_url, paths) = protocol_server(vec![("200 OK", "application/json", body)]).await;
            protocol_profile(&db, &secrets, base_url, mode).await;
            let app = tauri::test::mock_app();

            route(&app, &db, &secrets).await.unwrap();
            assert_eq!(*paths.lock().unwrap(), vec![expected_path]);
        }
    }

    #[tokio::test]
    async fn empty_and_truncated_streams_are_not_replayed_through_another_protocol() {
        for body in ["data: [DONE]\n\n".to_string(), sse_delta("partial")] {
            let directory = tempfile::TempDir::new().unwrap();
            let db = Db::init(directory.path()).unwrap();
            let secrets = Secrets::init_in_memory().unwrap();
            let (base_url, paths) = protocol_server(vec![
                ("200 OK", "text/event-stream", body),
                (
                    "200 OK",
                    "text/event-stream",
                    responses_sse_answer("must not run"),
                ),
            ])
            .await;
            protocol_profile(&db, &secrets, base_url, "auto").await;
            let app = tauri::test::mock_app();

            assert!(route(&app, &db, &secrets).await.is_err());
            assert_eq!(*paths.lock().unwrap(), vec!["/v1/chat/completions"]);
        }
    }

    /// A brand-new install has no `ai_profiles` row at all, and nothing else
    /// creates the first one — this is all that stands between a fresh reader
    /// and an AI settings page with nothing to configure.
    ///
    /// The provider it names is the one the catalog recommends first. A reader
    /// who never opens the provider dropdown ends up on whatever this row says,
    /// so it is the recommendation, not an arbitrary placeholder.
    #[test]
    fn a_fresh_database_gets_one_default_ai_profile() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();

        ensure_default_ai_profile(&db).unwrap();

        let profiles = list_profiles(&db).unwrap();
        assert_eq!(profiles.len(), 1);
        assert_eq!(profiles[0].provider, "deepseek");
        assert_eq!(profiles[0].model, DEEPSEEK_DEFAULT_MODEL);
        assert_eq!(profiles[0].auth_mode, "api_key");
        assert_eq!(profiles[0].api_mode, "chat_completions");
        // No base URL of its own: `resolve_base_url` supplies DeepSeek's, so a
        // change of endpoint reaches this profile too.
        assert_eq!(profiles[0].base_url, None);

        // Running it again on a database that already has a profile must be a
        // no-op — it must never insert a second default profile.
        ensure_default_ai_profile(&db).unwrap();
        assert_eq!(list_profiles(&db).unwrap().len(), 1);
    }

    async fn route_test_setup(
        directory: &tempfile::TempDir,
        responses: Vec<(&'static str, String)>,
    ) -> (Db, Secrets, Arc<std::sync::atomic::AtomicUsize>, String) {
        let db = Db::init(directory.path()).unwrap();
        let secrets = Secrets::init_in_memory().unwrap();
        let (base_url, seen) = counting_stream_server(responses).await;
        (db, secrets, seen, base_url)
    }

    /// The fake AI service's failures (`fake-ai-server.mjs` from the 12-05
    /// audit, bodies copied from each provider's documentation and public
    /// reports), read off the wire by the real provider code: each reaches the
    /// reader as its own kind, with the status the service sent.
    #[tokio::test]
    async fn each_failure_a_service_sends_reaches_the_reader_as_its_own_kind() {
        let json = "application/json";
        let cases: Vec<(&str, &str, String, &str, Option<u16>)> = vec![
            // OpenAI: a key that is not a key.
            ("401 Unauthorized", json, r#"{"error":{"message":"Incorrect API key provided: sk-abc***.","type":"invalid_request_error","param":null,"code":"invalid_api_key"}}"#.into(), "credential_invalid", Some(401)),
            // DeepSeek: the same, without a code that says so.
            ("401 Unauthorized", json, r#"{"error":{"message":"Authentication Fails, Your api key: ****abcd is invalid","type":"authentication_error","param":null,"code":"invalid_request_error"}}"#.into(), "auth", Some(401)),
            // DeepSeek: out of balance.
            ("402 Payment Required", json, r#"{"error":{"message":"Insufficient Balance","type":"unknown_error","param":null,"code":"invalid_request_error"}}"#.into(), "quota", Some(402)),
            // OpenAI: out of quota, sent as a 429.
            ("429 Too Many Requests", json, r#"{"error":{"message":"You exceeded your current quota, please check your plan and billing details.","type":"insufficient_quota","param":null,"code":"insufficient_quota"}}"#.into(), "quota", Some(429)),
            ("429 Too Many Requests", json, r#"{"error":{"message":"Rate limit reached for requests","type":"requests","param":null,"code":"rate_limit_exceeded"}}"#.into(), "rate_limit", Some(429)),
            ("403 Forbidden", json, r#"{"error":{"code":"unsupported_country_region_territory","message":"Country, region, or territory not supported","param":null,"type":"request_forbidden"}}"#.into(), "region", Some(403)),
            // new-api / one-api relays: out of credit, sent as a 403.
            ("403 Forbidden", json, r#"{"error":{"message":"用户额度不足, 剩余额度: ＄0.000000","type":"new_api_error","param":"","code":"insufficient_user_quota"}}"#.into(), "quota", Some(403)),
            ("404 Not Found", json, r#"{"error":{"message":"The model `fake-model` does not exist or you do not have access to it.","type":"invalid_request_error","param":null,"code":"model_not_found"}}"#.into(), "model_not_found", Some(404)),
            // new-api: no channel serves the model, sent as a 503.
            ("503 Service Unavailable", json, r#"{"error":{"message":"当前分组 default 下对于模型 fake-model 无可用渠道","type":"new_api_error","param":"","code":"model_not_found"}}"#.into(), "model_not_found", Some(503)),
            ("500 Internal Server Error", json, r#"{"error":{"message":"Internal server error","type":"server_error","param":null,"code":null}}"#.into(), "provider_5xx", Some(500)),
            ("503 Service Unavailable", json, r#"{"error":{"message":"Server overloaded, please try again later","type":"server_error","param":null,"code":null}}"#.into(), "provider_5xx", Some(503)),
            ("400 Bad Request", json, r#"{"error":{"message":"This model's maximum context length is 8192 tokens. However, your messages resulted in 9000 tokens.","type":"invalid_request_error","param":"messages","code":"context_length_exceeded"}}"#.into(), "context_too_long", Some(400)),
            // A web page where the service should be: a wrong address.
            ("200 OK", "text/html", "<!doctype html><html><body><h1>Welcome</h1></body></html>".into(), "protocol", None),
            // A few words, then the stream ends without saying it is done.
            ("200 OK", "text/event-stream", format!("{}{}", sse_delta("这是"), sse_delta("一个")), "interrupted", None),
        ];
        for (status, content_type, body, kind, wire_status) in cases {
            let directory = tempfile::TempDir::new().unwrap();
            let db = Db::init(directory.path()).unwrap();
            let secrets = Secrets::init_in_memory().unwrap();
            let (base_url, _) =
                protocol_server(vec![(status, content_type, body.clone()); 3]).await;
            protocol_profile(&db, &secrets, base_url, "chat_completions").await;
            let app = tauri::test::mock_app();

            let error = route(&app, &db, &secrets).await.unwrap_err();

            let failure = route_failure(&error)
                .unwrap_or_else(|| panic!("{status} {body}: not a route failure: {error}"));
            assert_eq!(failure.kind, kind, "{status} {body}");
            assert_eq!(failure.services.len(), 1, "{status} {body}");
            assert_eq!(failure.services[0].kind, kind, "{status} {body}");
            assert_eq!(failure.services[0].status, wire_status, "{status} {body}");
            assert_eq!(failure.services[0].label, "Auto");
        }
    }

    async fn route(
        app: &tauri::App<tauri::test::MockRuntime>,
        db: &Db,
        secrets: &Secrets,
    ) -> AppResult<AiProfileView> {
        let (_sender, mut cancel) = watch::channel(false);
        stream_with_failover_inner(
            app.handle(),
            db,
            secrets,
            &[crate::commands::ai::ChatMessage {
                role: "user".to_string(),
                content: "hi".to_string(),
            }],
            "ai-route-test",
            None,
            AiRequestPurpose::Chat,
            AiRetryMode::Automatic,
            "user",
            "test",
            false,
            None,
            &mut cancel,
        )
        .await
    }

    async fn route_purpose(
        app: &tauri::App<tauri::test::MockRuntime>,
        db: &Db,
        secrets: &Secrets,
        purpose: AiRequestPurpose,
    ) -> AppResult<AiProfileView> {
        let (_sender, mut cancel) = watch::channel(false);
        stream_with_failover_inner(
            app.handle(),
            db,
            secrets,
            &[crate::commands::ai::ChatMessage {
                role: "user".to_string(),
                content: "hi".to_string(),
            }],
            "ai-route-test",
            None,
            purpose,
            AiRetryMode::Automatic,
            "user",
            "test",
            false,
            None,
            &mut cancel,
        )
        .await
    }

    /// Two keyed models on one fake service, in list order: discussion, lookup.
    fn discussion_and_lookup(db: &Db, secrets: &Secrets, base_url: &str) -> (String, String) {
        let mut ids = Vec::new();
        for label in ["Discussion", "Lookup"] {
            let profile = create_profile(
                db,
                label.to_string(),
                "custom".to_string(),
                "api_key".to_string(),
                Some(base_url.to_string()),
                label.to_lowercase(),
                0.2,
                None,
                false,
                None,
                true,
            )
            .unwrap();
            add_credential(
                db,
                secrets,
                profile.id.clone(),
                String::new(),
                format!("{label}-key"),
            )
            .unwrap();
            ids.push(profile.id);
        }
        set_choice(db, DISCUSSION_PROFILE_KEY, &ids[0]);
        set_choice(db, LOOKUP_PROFILE_KEY, &ids[1]);
        (ids[0].clone(), ids[1].clone())
    }

    #[tokio::test]
    async fn a_lookup_whose_model_is_out_of_credit_is_answered_by_the_discussion_model() {
        let directory = tempfile::TempDir::new().unwrap();
        let (db, secrets, seen, base_url) = route_test_setup(
            &directory,
            vec![
                (
                    "402 Payment Required",
                    r#"{"error":{"message":"Insufficient Balance"}}"#.to_string(),
                ),
                ("200 OK", sse_answer("answered")),
            ],
        )
        .await;
        let (discussion, _lookup) = discussion_and_lookup(&db, &secrets, &base_url);

        let app = tauri::test::mock_app();
        let answered = route_purpose(&app, &db, &secrets, AiRequestPurpose::Utility)
            .await
            .unwrap();

        assert_eq!(answered.id, discussion);
        assert_eq!(seen.load(Ordering::Relaxed), 2);
    }

    #[tokio::test]
    async fn a_failing_background_model_is_not_replaced_by_another() {
        let directory = tempfile::TempDir::new().unwrap();
        let (db, secrets, seen, base_url) = route_test_setup(
            &directory,
            vec![
                (
                    "402 Payment Required",
                    r#"{"error":{"message":"Insufficient Balance"}}"#.to_string(),
                ),
                ("200 OK", sse_answer("should never be asked")),
            ],
        )
        .await;
        let (_discussion, lookup) = discussion_and_lookup(&db, &secrets, &base_url);
        set_choice(&db, BACKGROUND_PROFILE_KEY, &lookup);

        let app = tauri::test::mock_app();
        let error = route_purpose(&app, &db, &secrets, AiRequestPurpose::BackgroundUtility)
            .await
            .unwrap_err();

        assert!(!error.to_string().is_empty());
        assert_eq!(seen.load(Ordering::Relaxed), 1, "a second model was asked");
    }

    /// The first exit from the traversal: a key that is no longer a key hands
    /// the request to the next one under the same model, and says so in its own
    /// health rather than the model's.
    #[tokio::test]
    async fn a_dead_key_hands_the_request_to_the_next_one() {
        let directory = tempfile::TempDir::new().unwrap();
        let (db, secrets, seen, base_url) = route_test_setup(
            &directory,
            vec![
                (
                    "401 Unauthorized",
                    r#"{"error":{"code":"invalid_api_key"}}"#.to_string(),
                ),
                ("200 OK", sse_answer("answered")),
            ],
        )
        .await;
        let profile = model_list_test_profile(&db, base_url);
        for (label, value) in [("First", "dead-key"), ("Second", "live-key")] {
            add_credential(
                &db,
                &secrets,
                profile.id.clone(),
                label.to_string(),
                value.to_string(),
            )
            .unwrap();
        }

        let app = tauri::test::mock_app();
        let answered = route(&app, &db, &secrets).await.unwrap();

        assert_eq!(answered.id, profile.id);
        assert_eq!(seen.load(Ordering::Relaxed), 2);
        let credentials = list_credentials(&db, Some(&profile.id)).unwrap();
        assert_eq!(credentials[0].state, "invalid");
        assert_eq!(
            credentials[0].last_error_kind.as_deref(),
            Some("credential_invalid")
        );
        assert_eq!(credentials[1].state, "active");
        assert!(credentials[1].last_used_at.is_some());
        // The model itself answered, so nothing is wrong with the model.
        let stored = profile_by_id(&db, &profile.id).unwrap().view;
        assert_eq!(stored.state, "active");
        assert!(stored.last_latency_ms.is_some());
    }

    /// The second exit: a model that is down hands the request to the next
    /// model, and the one that answers is not the one the reader expected.
    #[tokio::test]
    async fn a_model_that_is_down_hands_the_request_to_the_next_model() {
        let directory = tempfile::TempDir::new().unwrap();
        let (db, secrets, seen, base_url) = route_test_setup(
            &directory,
            vec![
                ("503 Service Unavailable", "{}".to_string()),
                ("200 OK", sse_answer("answered")),
            ],
        )
        .await;
        let first = model_list_test_profile(&db, base_url.clone());
        let second = model_list_test_profile(&db, base_url);
        for profile in [&first, &second] {
            add_credential(
                &db,
                &secrets,
                profile.id.clone(),
                "Key".to_string(),
                format!("key-{}", profile.id),
            )
            .unwrap();
        }

        let app = tauri::test::mock_app();
        let answered = route(&app, &db, &secrets).await.unwrap();

        assert_eq!(answered.id, second.id);
        assert_eq!(seen.load(Ordering::Relaxed), 2);
        let down = profile_by_id(&db, &first.id).unwrap().view;
        assert_eq!(down.state, "cooldown");
        assert_eq!(down.last_error_kind.as_deref(), Some("provider_5xx"));
        assert_eq!(profile_by_id(&db, &second.id).unwrap().view.state, "active");
    }

    /// The third exit: a request the provider refused on its shape is refused
    /// on its shape everywhere, so the route stops instead of spending every
    /// remaining key and model on the same rejected bytes — and nothing is
    /// cooled down for it, because nothing failed.
    #[tokio::test]
    async fn a_refused_request_stops_the_route_instead_of_touring_it() {
        let directory = tempfile::TempDir::new().unwrap();
        let (db, secrets, seen, base_url) = route_test_setup(
            &directory,
            vec![
                (
                    "400 Bad Request",
                    r#"{"error":{"code":"context_length_exceeded"}}"#.to_string(),
                ),
                ("200 OK", sse_answer("never reached")),
            ],
        )
        .await;
        let first = model_list_test_profile(&db, base_url.clone());
        let second = model_list_test_profile(&db, base_url);
        for profile in [&first, &second] {
            for label in ["A", "B"] {
                add_credential(
                    &db,
                    &secrets,
                    profile.id.clone(),
                    label.to_string(),
                    format!("key-{}-{label}", profile.id),
                )
                .unwrap();
            }
        }

        let app = tauri::test::mock_app();
        let error = route(&app, &db, &secrets).await.unwrap_err();

        // The reader is told why: one service tried, and the text was too long.
        assert_eq!(classify_error(&error), AiErrorKind::ContextTooLong);
        let failure = route_failure(&error).expect("route failure");
        assert_eq!(failure.services.len(), 1);
        assert_eq!(failure.services[0].status, Some(400));
        assert_eq!(seen.load(Ordering::Relaxed), 1);
        for profile in [&first, &second] {
            assert_eq!(
                profile_by_id(&db, &profile.id).unwrap().view.state,
                "active"
            );
            for credential in list_credentials(&db, Some(&profile.id)).unwrap() {
                assert_eq!(credential.state, "active", "{}", credential.label);
            }
        }
    }

    /// The one 400 that is worth paying for twice: a server rejecting the
    /// `stream_options` key we add purely to collect token counts. That one is
    /// re-sent without the key, on the same credential — the reader gets their
    /// answer and we simply lose the usage stats. Every other 400 still stops
    /// the route (see above); the difference is the body naming the key, not
    /// the status.
    #[tokio::test]
    async fn a_400_blaming_stream_options_is_retried_without_it() {
        let directory = tempfile::TempDir::new().unwrap();
        let (db, secrets, seen, base_url) = route_test_setup(
            &directory,
            vec![
                (
                    "400 Bad Request",
                    r#"{"error":{"message":"Unrecognized request argument supplied: stream_options","type":"invalid_request_error"}}"#.to_string(),
                ),
                ("200 OK", sse_answer("answered")),
            ],
        )
        .await;
        let profile = model_list_test_profile(&db, base_url);
        add_credential(
            &db,
            &secrets,
            profile.id.clone(),
            "Only".to_string(),
            "only-key".to_string(),
        )
        .unwrap();

        let app = tauri::test::mock_app();
        let answered = route(&app, &db, &secrets).await.unwrap();

        // One profile, one credential: the second request cannot be a
        // failover, so it is the retry.
        assert_eq!(answered.id, profile.id);
        assert_eq!(seen.load(Ordering::Relaxed), 2);
        assert_eq!(
            profile_by_id(&db, &profile.id).unwrap().view.state,
            "active"
        );
        let credentials = list_credentials(&db, Some(&profile.id)).unwrap();
        assert_eq!(credentials[0].state, "active");
    }

    /// A key whose secret is gone is not a key. It is marked and skipped, and
    /// the model is still reached through the next one.
    #[tokio::test]
    async fn a_key_whose_secret_vanished_is_marked_and_skipped() {
        let directory = tempfile::TempDir::new().unwrap();
        let (db, secrets, seen, base_url) =
            route_test_setup(&directory, vec![("200 OK", sse_answer("answered"))]).await;
        let profile = model_list_test_profile(&db, base_url);
        let missing = add_credential(
            &db,
            &secrets,
            profile.id.clone(),
            "Gone".to_string(),
            "about-to-vanish".to_string(),
        )
        .unwrap();
        add_credential(
            &db,
            &secrets,
            profile.id.clone(),
            "Present".to_string(),
            "live-key".to_string(),
        )
        .unwrap();
        secrets
            .delete(&format!("ai_api_key/{}", missing.id))
            .unwrap();

        let app = tauri::test::mock_app();
        route(&app, &db, &secrets).await.unwrap();

        assert_eq!(seen.load(Ordering::Relaxed), 1);
        let credentials = list_credentials(&db, Some(&profile.id)).unwrap();
        assert_eq!(credentials[0].state, "invalid");
        assert_eq!(credentials[1].state, "active");
    }

    /// The rule the announcement bookkeeping follows, case by case. Keys are
    /// unique to this test because the table outlives it.
    #[test]
    fn a_switch_is_news_only_when_its_reason_changed() {
        let deadline = now_ms() + 60_000;
        // Two requests that failed together get one notice between them.
        assert!(fallback_is_news("news-cooling", "to", Some("rate_limit"), Some(deadline)));
        assert!(!fallback_is_news("news-cooling", "to", Some("rate_limit"), Some(deadline)));
        // A different destination is a different piece of news.
        assert!(fallback_is_news(
            "news-cooling",
            "elsewhere",
            Some("rate_limit"),
            Some(deadline)
        ));
        // Once the deadline the reader was given has passed, a failure is a new
        // outage rather than the tail of the old one.
        assert!(fallback_is_news("news-expired", "to", Some("timeout"), Some(now_ms() - 1)));
        assert!(fallback_is_news("news-expired", "to", Some("timeout"), Some(deadline)));
        // A model that fails without earning a cooldown loses every request
        // from now on; saying so once is enough.
        assert!(fallback_is_news("news-broken", "to", None, None));
        assert!(!fallback_is_news("news-broken", "to", None, None));
        // Until it does earn one, which the reader has not been told.
        assert!(fallback_is_news("news-broken", "to", None, Some(deadline)));
    }

    /// Something only the reader can fix is said once per model and reason:
    /// not again when its cooldown runs out and it fails the same way, not
    /// again when a different model catches the request — and again only
    /// after the model has answered in between.
    #[test]
    fn a_problem_the_reader_must_fix_is_said_once_until_the_model_answers() {
        assert!(fallback_is_news("broke-relay", "deepseek", Some("quota"), Some(now_ms() + 60_000)));
        assert!(!fallback_is_news("broke-relay", "deepseek", Some("quota"), Some(now_ms() + 120_000)));
        assert!(!fallback_is_news("broke-relay", "openai", Some("quota"), None));
        // Another reason on the same model is something else to fix.
        assert!(fallback_is_news("broke-relay", "deepseek", Some("credential_invalid"), None));
        // It answered: the next time it runs dry is news again.
        forget_announced_problems("broke-relay");
        assert!(fallback_is_news("broke-relay", "deepseek", Some("quota"), None));
        assert!(needs_the_reader("still_busy") && needs_the_reader("model_not_found"));
        assert!(!needs_the_reader("rate_limit") && !needs_the_reader("provider_5xx"));
    }

    /// A model whose every key is invalid earns no cooldown, so it is never
    /// filtered out of the route and loses every later request too. Announcing
    /// that per request is a notice that never stops; the reader hears it once.
    #[tokio::test]
    async fn a_model_that_keeps_losing_the_route_is_announced_only_once() {
        let directory = tempfile::TempDir::new().unwrap();
        let (db, secrets, seen, base_url) = route_test_setup(
            &directory,
            vec![
                ("200 OK", sse_answer("first")),
                ("200 OK", sse_answer("second")),
            ],
        )
        .await;
        let first = model_list_test_profile(&db, base_url.clone());
        let second = model_list_test_profile(&db, base_url);
        let gone = add_credential(
            &db,
            &secrets,
            first.id.clone(),
            "Gone".to_string(),
            "about-to-vanish".to_string(),
        )
        .unwrap();
        add_credential(
            &db,
            &secrets,
            second.id.clone(),
            "Live".to_string(),
            "live-key".to_string(),
        )
        .unwrap();
        secrets.delete(&format!("ai_api_key/{}", gone.id)).unwrap();

        use tauri::Listener;
        let app = tauri::test::mock_app();
        let announced = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counter = Arc::clone(&announced);
        app.listen("ai-route-fallback", move |_| {
            counter.fetch_add(1, Ordering::Relaxed);
        });

        for _ in 0..2 {
            assert_eq!(route(&app, &db, &secrets).await.unwrap().id, second.id);
        }

        // The switch happened both times — only the notice is deduplicated.
        assert_eq!(seen.load(Ordering::Relaxed), 2);
        assert!(profile_by_id(&db, &first.id)
            .unwrap()
            .view
            .cooldown_until
            .is_none());
        assert_eq!(announced.load(Ordering::Relaxed), 1);
    }

    /// The switch reaches the frontend with what it needs to put one line
    /// under the right answer: why the first model was left, which request it
    /// was, and where its service lives. A request the app started on its own
    /// has no answer on screen and says nothing.
    #[tokio::test]
    async fn a_switch_says_why_and_for_which_request() {
        let directory = tempfile::TempDir::new().unwrap();
        let quota_body = r#"{"error":{"code":"insufficient_user_quota","message":"quota exhausted"}}"#;
        let (db, secrets, _seen, base_url) = route_test_setup(
            &directory,
            vec![
                ("403 Forbidden", quota_body.to_string()),
                ("200 OK", sse_answer("from the second")),
            ],
        )
        .await;
        let first = model_list_test_profile(&db, base_url.clone());
        let second = model_list_test_profile(&db, base_url);
        for (profile, key) in [(&first, "dry-key"), (&second, "live-key")] {
            add_credential(&db, &secrets, profile.id.clone(), "Key".to_string(), key.to_string()).unwrap();
        }

        use tauri::Listener;
        let app = tauri::test::mock_app();
        let payloads = Arc::new(Mutex::new(Vec::<serde_json::Value>::new()));
        let sink = Arc::clone(&payloads);
        app.listen("ai-route-fallback", move |event| {
            sink.lock()
                .unwrap()
                .push(serde_json::from_str(event.payload()).unwrap());
        });

        assert_eq!(route(&app, &db, &secrets).await.unwrap().id, second.id);

        let payloads = payloads.lock().unwrap();
        assert_eq!(payloads.len(), 1);
        assert_eq!(payloads[0]["from_profile_id"], first.id.as_str());
        assert_eq!(payloads[0]["to_profile_id"], second.id.as_str());
        assert_eq!(payloads[0]["reason"], "quota");
        assert_eq!(payloads[0]["event_name"], "ai-route-test");
        assert!(payloads[0]["from_site"]
            .as_str()
            .is_some_and(|site| site.starts_with("http://127.0.0.1")));
        assert!(payloads[0]["to_site"]
            .as_str()
            .is_some_and(|site| site.starts_with("http://127.0.0.1")));
    }

    /// A completion streams on an internal event and forwards to the
    /// frontend's; its switch is announced under the frontend's name, and
    /// only while the request runs.
    #[test]
    fn a_forwarded_completion_is_announced_under_the_name_the_frontend_knows() {
        {
            let _forwarded = ForwardedEvent::remember("ai-internal-completion-e2", "ai-learning-card-chunk-e2");
            assert_eq!(public_event_name("ai-internal-completion-e2"), "ai-learning-card-chunk-e2");
        }
        assert_eq!(public_event_name("ai-internal-completion-e2"), "ai-internal-completion-e2");
        assert_eq!(public_event_name("ai-stream-chunk-e2"), "ai-stream-chunk-e2");
    }

    #[tokio::test]
    async fn work_the_app_started_on_its_own_announces_no_switch() {
        let directory = tempfile::TempDir::new().unwrap();
        let (db, secrets, _seen, base_url) = route_test_setup(
            &directory,
            vec![
                ("401 Unauthorized", r#"{"error":{"message":"invalid api key"}}"#.to_string()),
                ("200 OK", sse_answer("from the second")),
            ],
        )
        .await;
        let first = model_list_test_profile(&db, base_url.clone());
        let second = model_list_test_profile(&db, base_url);
        for (profile, key) in [(&first, "bad-key"), (&second, "live-key")] {
            add_credential(&db, &secrets, profile.id.clone(), "Key".to_string(), key.to_string()).unwrap();
        }

        use tauri::Listener;
        let app = tauri::test::mock_app();
        let announced = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counter = Arc::clone(&announced);
        app.listen("ai-route-fallback", move |_| {
            counter.fetch_add(1, Ordering::Relaxed);
        });
        let (_sender, mut cancel) = watch::channel(false);
        let answered = stream_with_failover_inner(
            app.handle(),
            &db,
            &secrets,
            &[crate::commands::ai::ChatMessage {
                role: "user".to_string(),
                content: "hi".to_string(),
            }],
            "ai-auto-test",
            None,
            AiRequestPurpose::Chat,
            AiRetryMode::Automatic,
            "auto",
            "test",
            false,
            None,
            &mut cancel,
        )
        .await
        .unwrap();

        assert_eq!(answered.id, second.id);
        assert_eq!(announced.load(Ordering::Relaxed), 0);
    }

    async fn ask_once(
        app: &tauri::AppHandle<tauri::test::MockRuntime>,
        db: &Db,
        secrets: &Secrets,
        origin: &str,
        pinned: Option<&str>,
    ) -> AppResult<AiProfileView> {
        let (_sender, mut cancel) = watch::channel(false);
        stream_with_failover_inner(
            app,
            db,
            secrets,
            &[crate::commands::ai::ChatMessage {
                role: "user".to_string(),
                content: "hi".to_string(),
            }],
            "ai-hold-test",
            None,
            AiRequestPurpose::Chat,
            AiRetryMode::Automatic,
            origin,
            "test",
            false,
            pinned,
            &mut cancel,
        )
        .await
    }

    /// E2b: a balance that ran out refuses every request of a batch. Work
    /// nobody started asks once, then waits with that reason instead of asking
    /// again; someone waiting on an answer still gets the request sent.
    #[tokio::test]
    async fn work_nobody_started_waits_while_the_model_needs_the_reader() {
        let directory = tempfile::TempDir::new().unwrap();
        let (db, secrets, seen, base_url) = route_test_setup(
            &directory,
            vec![
                (
                    "402 Payment Required",
                    r#"{"error":{"message":"Insufficient Balance"}}"#.to_string(),
                ),
                ("200 OK", sse_answer("topped up")),
            ],
        )
        .await;
        let profile = model_list_test_profile(&db, base_url);
        add_credential(&db, &secrets, profile.id.clone(), "Key".to_string(), "spent-key".to_string()).unwrap();
        let app = tauri::test::mock_app();

        let first = ask_once(app.handle(), &db, &secrets, "auto", None).await.unwrap_err();
        assert_eq!(route_failure_kind(&first), Some("quota"));
        assert_eq!(seen.load(Ordering::Relaxed), 1);

        let held = ask_once(app.handle(), &db, &secrets, "auto", None).await.unwrap_err();
        assert_eq!(route_failure_kind(&held), Some("quota"));
        assert!(stops_batch(&held), "{held}");
        let failure = route_failure(&held).unwrap();
        assert_eq!(failure.services[0].profile_id, profile.id);
        assert!(failure.services[0].retry_at.is_some_and(|at| at > now_ms()));
        assert_eq!(seen.load(Ordering::Relaxed), 1, "nothing was sent while it waits");

        let answered = ask_once(app.handle(), &db, &secrets, "manual", None).await.unwrap();
        assert_eq!(answered.id, profile.id);
        assert_eq!(seen.load(Ordering::Relaxed), 2);
    }

    /// E2b: a balance, a key and a region belong to the service. When one of
    /// its models answers, its other models come back with it; a model the
    /// service does not have, or another account's model at the same address,
    /// stays where it was.
    #[tokio::test]
    async fn an_answer_ends_the_rest_its_service_took() {
        let directory = tempfile::TempDir::new().unwrap();
        let (db, secrets, _seen, base_url) =
            route_test_setup(&directory, vec![("200 OK", sse_answer("back"))]).await;
        let first = model_list_test_profile(&db, base_url.clone());
        add_credential(&db, &secrets, first.id.clone(), "Key".to_string(), "shared-key".to_string()).unwrap();
        let mut siblings = add_service_models(
            &db,
            &secrets,
            &first.id,
            &["sibling-model".to_string(), "gone-model".to_string()],
        )
        .unwrap();
        let gone = siblings.pop().unwrap();
        let sibling = siblings.pop().unwrap();
        let other_account = model_list_test_profile(&db, base_url);
        add_credential(&db, &secrets, other_account.id.clone(), "Key".to_string(), "other-key".to_string()).unwrap();
        let rest = |id: &str, kind: AiErrorKind| {
            update_profile_health(&db, &profile_by_id(&db, id).unwrap(), Some(kind), None, None);
            for credential in all_credentials_for(&db, id).unwrap() {
                update_credential_health(&db, &credential, Some(kind), None);
            }
        };
        rest(&sibling.id, AiErrorKind::Quota);
        rest(&gone.id, AiErrorKind::ModelNotFound);
        rest(&other_account.id, AiErrorKind::Quota);

        let app = tauri::test::mock_app();
        let answered = ask_once(app.handle(), &db, &secrets, "manual", Some(&first.id)).await.unwrap();
        assert_eq!(answered.id, first.id);

        let back = profile_by_id(&db, &sibling.id).unwrap().view;
        assert_eq!((back.state.as_str(), back.cooldown_until, back.last_error_kind), ("active", None, None));
        for credential in all_credentials_for(&db, &sibling.id).unwrap() {
            assert_eq!(credential.view.state, "active");
            assert_eq!(credential.view.cooldown_until, None);
        }
        assert_eq!(profile_by_id(&db, &gone.id).unwrap().view.last_error_kind.as_deref(), Some("model_not_found"));
        assert_eq!(profile_by_id(&db, &other_account.id).unwrap().view.state, "quota");
    }

    fn sse_delta(text: &str) -> String {
        format!("data: {{\"choices\":[{{\"delta\":{{\"content\":\"{text}\"}}}}]}}\n\n")
    }

    /// A truncated stream is retryable in the abstract — but not once its words
    /// have already reached the reader. `complete_with_profile` accumulates
    /// every delta into one buffer for the whole call, so a second key picking
    /// up from scratch would append a whole answer to the first one's half.
    #[tokio::test]
    async fn a_stream_that_already_reached_the_reader_does_not_restart_on_the_next_key() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let secrets = Secrets::init_in_memory().unwrap();
        let (base_url, seen) = counting_stream_server(vec![
            // Half an answer, then the connection ends without `[DONE]`.
            ("200 OK", sse_delta("first half")),
            // The backup key would have answered in full — reaching it at all
            // is the bug.
            (
                "200 OK",
                format!("{}data: [DONE]\n\n", sse_delta("second half")),
            ),
        ])
        .await;
        let profile = model_list_test_profile(&db, base_url);
        let first = add_credential(
            &db,
            &secrets,
            profile.id.clone(),
            "First".to_string(),
            "first-key".to_string(),
        )
        .unwrap();
        add_credential(
            &db,
            &secrets,
            profile.id.clone(),
            "Second".to_string(),
            "second-key".to_string(),
        )
        .unwrap();

        let app = tauri::test::mock_app();
        let (_sender, mut cancel) = watch::channel(false);
        let error = stream_with_profile_inner(
            app.handle(),
            &db,
            &secrets,
            &profile.id,
            &[crate::commands::ai::ChatMessage {
                role: "user".to_string(),
                content: "hi".to_string(),
            }],
            "ai-stream-test",
            None,
            "user",
            "test",
            &mut cancel,
        )
        .await
        .unwrap_err();

        assert!(error.to_string().contains("AI_STREAM_INCOMPLETE"));
        assert_eq!(seen.load(Ordering::Relaxed), 1);

        // The attempt is also recorded now, which it was not before: the key
        // that dropped the stream cools off, and the profile carries the same
        // verdict so the routed path can see it.
        let credentials = list_credentials(&db, Some(&profile.id)).unwrap();
        assert_eq!(credentials[0].id, first.id);
        assert_eq!(credentials[0].state, "cooldown");
        assert_eq!(credentials[0].last_error_kind.as_deref(), Some("interrupted"));
        assert!(credentials[0].last_used_at.is_some());
        assert_eq!(credentials[1].state, "active");
        assert!(credentials[1].last_used_at.is_none());

        let stored = profile_by_id(&db, &profile.id).unwrap().view;
        assert_eq!(stored.state, "cooldown");
        assert_eq!(stored.last_error_kind.as_deref(), Some("interrupted"));
    }

    /// `spawn_routed_stream` registers the id on the command thread and drops
    /// the receiver it gets back; the detached task only subscribes once the
    /// runtime gets around to polling it. A Stop landing in that window used to
    /// be handed to a sender with no receiver — where `watch::Sender::send`
    /// reports failure without storing the value — so the cancel vanished and
    /// the request the reader had already stopped ran to completion.
    #[test]
    fn stop_pressed_before_the_task_subscribes_is_not_lost() {
        let request_id = "bh-pre-subscribe-stop";
        drop(register_request(request_id));

        assert!(cancel_request(request_id), "the stop must be accepted");
        assert!(
            request_is_cancelled(request_id),
            "the stop must survive until the task subscribes"
        );

        // What the detached task does when it finally starts running: subscribe
        // to the sender the command thread registered.
        let receiver = subscribe_request(request_id);
        assert!(*receiver.borrow(), "the task must see Stop already pressed");

        drop(receiver);
        finish_request(request_id);
        take_pending_cancellation(request_id);
    }

    /// Every AI command runs the preflight before it detaches into a background
    /// task. A profile whose key row exists but whose secret does not — a
    /// restore that brought `lantern.db` without `secrets.db` — is exactly the
    /// case the check is for, and it used to return `Ok` from every path, so
    /// the reader got "request failed, retry" instead of the keys screen.
    #[test]
    fn preflight_fails_when_no_configured_key_is_readable() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let secrets = Secrets::init_in_memory().unwrap();
        let profile = create_profile(
            &db,
            "Lost key".to_string(),
            "custom".to_string(),
            "api_key".to_string(),
            Some("https://api.example/v1".to_string()),
            "model".to_string(),
            0.2,
            None,
            false,
            None,
            true,
        )
        .unwrap();
        let credential = add_credential(
            &db,
            &secrets,
            profile.id,
            "Primary".to_string(),
            "secret".to_string(),
        )
        .unwrap();
        let secret_ref = credential_by_id(&db, &credential.id).unwrap().secret_ref;
        secrets.delete(&secret_ref).unwrap();

        let error = ensure_stream_credentials_accessible(&db, &secrets)
            .expect_err("a profile with no readable key cannot carry a stream");
        assert!(error.to_string().contains("AI_NO_USABLE_KEYS"));
    }

    /// A server the router treats as a cloud service (not loopback's
    /// 127.0.0.1), so requests go through the throttle. `status` may carry
    /// extra header lines after the reason phrase.
    async fn cloud_server(
        responses: Vec<(&'static str, String)>,
    ) -> (String, Arc<std::sync::atomic::AtomicUsize>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.2:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let seen = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counter = Arc::clone(&seen);
        tokio::spawn(async move {
            for (status, body) in responses {
                let Ok((mut stream, _)) = listener.accept().await else {
                    return;
                };
                counter.fetch_add(1, Ordering::Relaxed);
                let mut request = Vec::new();
                let mut buffer = [0_u8; 4096];
                while !request.windows(4).any(|window| window == b"\r\n\r\n") {
                    let Ok(read) = stream.read(&mut buffer).await else {
                        return;
                    };
                    if read == 0 {
                        break;
                    }
                    request.extend_from_slice(&buffer[..read]);
                }
                let content_type = if status.starts_with("200") {
                    "text/event-stream"
                } else {
                    "application/json"
                };
                let response = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(response.as_bytes()).await;
            }
        });
        (format!("http://{address}"), seen)
    }

    async fn throttled_setup(
        directory: &tempfile::TempDir,
        responses: Vec<(&'static str, String)>,
    ) -> (Db, Secrets, Arc<std::sync::atomic::AtomicUsize>, String) {
        let db = Db::init(directory.path()).unwrap();
        let secrets = Secrets::init_in_memory().unwrap();
        let (base_url, seen) = cloud_server(responses).await;
        let profile = create_profile(
            &db,
            "cloud".to_string(),
            "custom".to_string(),
            "api_key".to_string(),
            Some(base_url.clone()),
            "m".to_string(),
            0.2,
            None,
            false,
            None,
            true,
        )
        .unwrap();
        add_credential(&db, &secrets, profile.id.clone(), "k".into(), "sk-x".into()).unwrap();
        db.conn
            .lock()
            .unwrap()
            .execute(
                "INSERT OR REPLACE INTO settings (key, value) VALUES ('ai_background_profile_id', ?1)",
                params![profile.id],
            )
            .unwrap();
        (db, secrets, seen, profile.id)
    }

    async fn throttled_route(
        db: &Db,
        secrets: &Secrets,
        background: bool,
    ) -> AppResult<AiProfileView> {
        let app = tauri::test::mock_app();
        let (_sender, mut cancel) = watch::channel(false);
        let (purpose, origin, feature) = if background {
            (AiRequestPurpose::BackgroundUtility, "auto", "grounding_context")
        } else {
            (AiRequestPurpose::Utility, "user", "lookup")
        };
        stream_with_failover_inner(
            app.handle(),
            db,
            secrets,
            &[crate::commands::ai::ChatMessage {
                role: "user".to_string(),
                content: "hi".to_string(),
            }],
            "ai-throttle-test",
            None,
            purpose,
            AiRetryMode::Automatic,
            origin,
            feature,
            false,
            None,
            &mut cancel,
        )
        .await
    }

    fn credential_state(db: &Db) -> (String, Option<i64>) {
        db.reader()
            .query_row(
                "SELECT state, cooldown_until FROM ai_credentials",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap()
    }

    const RATE_LIMITED: &str = "429 Too Many Requests\r\nRetry-After: 1";
    const RATE_LIMIT_BODY: &str = r#"{"error":{"code":"rate_limit_exceeded"}}"#;

    /// The batch's own failure: waited out and sent again, not counted, and
    /// not written down as a cooldown that would push the reader's next
    /// request onto another model.
    #[tokio::test]
    async fn background_waits_out_a_rate_limit_and_sends_again_without_a_cooldown() {
        let directory = tempfile::TempDir::new().unwrap();
        let (db, secrets, seen, profile_id) = throttled_setup(
            &directory,
            vec![
                (RATE_LIMITED, RATE_LIMIT_BODY.to_string()),
                (RATE_LIMITED, RATE_LIMIT_BODY.to_string()),
                ("200 OK", sse_answer("answered")),
            ],
        )
        .await;
        throttled_route(&db, &secrets, true).await.unwrap();
        assert_eq!(seen.load(Ordering::Relaxed), 3);
        assert_eq!(credential_state(&db), ("active".to_string(), None));
        // R3: the 自动分析 page can say it slowed down.
        assert!(crate::ai::rate_limit::slowed_at(&profile_id, crate::time::now_ms()).is_some());
    }

    /// A relay's bare 429 — no retry-after, its own body — is a limit too.
    #[tokio::test]
    async fn a_relay_429_without_headers_is_waited_out_too() {
        let directory = tempfile::TempDir::new().unwrap();
        let (db, secrets, seen, _) = throttled_setup(
            &directory,
            vec![
                (
                    "429 Too Many Requests",
                    r#"{"error":{"message":"负载已饱和","type":"new_api_error"}}"#.to_string(),
                ),
                ("200 OK", sse_answer("answered")),
            ],
        )
        .await;
        throttled_route(&db, &secrets, true).await.unwrap();
        assert_eq!(seen.load(Ordering::Relaxed), 2);
    }

    /// No balance left looks like a 429 (OpenAI) or a 403 (new-api) and is
    /// neither waited out nor sent again; the batch stops on it.
    #[tokio::test]
    async fn a_spent_quota_is_not_sent_again_and_stops_the_batch() {
        for (status, body) in [
            (
                "429 Too Many Requests",
                r#"{"error":{"type":"insufficient_quota","code":"insufficient_quota"}}"#,
            ),
            ("402 Payment Required", r#"{"error":{"code":"insufficient_balance"}}"#),
        ] {
            let directory = tempfile::TempDir::new().unwrap();
            let (db, secrets, seen, _) =
                throttled_setup(&directory, vec![(status, body.to_string())]).await;
            let error = throttled_route(&db, &secrets, true).await.unwrap_err();
            assert_eq!(seen.load(Ordering::Relaxed), 1, "{status}");
            assert!(stops_batch(&error), "{status}: {error}");
        }
    }

    /// A refused key stops the batch; a refused request (400) does not, and
    /// neither is sent twice.
    #[tokio::test]
    async fn a_refused_key_stops_the_batch_and_a_bad_request_only_fails_itself() {
        let directory = tempfile::TempDir::new().unwrap();
        let (db, secrets, seen, _) = throttled_setup(
            &directory,
            vec![("401 Unauthorized", r#"{"error":{"code":"invalid_api_key"}}"#.to_string())],
        )
        .await;
        let error = throttled_route(&db, &secrets, true).await.unwrap_err();
        assert_eq!(seen.load(Ordering::Relaxed), 1);
        assert!(stops_batch(&error));

        let directory = tempfile::TempDir::new().unwrap();
        let (db, secrets, seen, _) = throttled_setup(
            &directory,
            vec![(
                "404 Not Found",
                r#"{"error":{"code":"model_not_found"}}"#.to_string(),
            )],
        )
        .await;
        let error = throttled_route(&db, &secrets, true).await.unwrap_err();
        assert_eq!(seen.load(Ordering::Relaxed), 1);
        assert!(stops_batch(&error), "{error}");

        let directory = tempfile::TempDir::new().unwrap();
        let (db, secrets, seen, _) = throttled_setup(
            &directory,
            vec![(
                "400 Bad Request",
                r#"{"error":{"code":"context_length_exceeded"}}"#.to_string(),
            )],
        )
        .await;
        let error = throttled_route(&db, &secrets, true).await.unwrap_err();
        assert_eq!(seen.load(Ordering::Relaxed), 1);
        assert!(!stops_batch(&error));
    }

    /// An overloaded provider gets three more tries, then the failure stands.
    #[tokio::test]
    async fn background_retries_an_overload_three_times() {
        let directory = tempfile::TempDir::new().unwrap();
        let overloaded = "503 Service Unavailable\r\nRetry-After: 1";
        let body = r#"{"error":{"type":"server_error"}}"#.to_string();
        let (db, secrets, seen, _) = throttled_setup(
            &directory,
            vec![
                (overloaded, body.clone()),
                (overloaded, body.clone()),
                (overloaded, body.clone()),
                (overloaded, body.clone()),
                ("200 OK", sse_answer("never reached")),
            ],
        )
        .await;
        let error = throttled_route(&db, &secrets, true).await.unwrap_err();
        assert_eq!(seen.load(Ordering::Relaxed), 4);
        assert_eq!(classify_error(&error), AiErrorKind::Provider5xx);
        assert!(!stops_batch(&error));
    }

    /// Someone is waiting: a short limit is waited out once in place, a long
    /// one goes back to the route (and its cooldown) at once.
    #[tokio::test]
    async fn a_reader_waits_only_for_a_short_limit() {
        let directory = tempfile::TempDir::new().unwrap();
        let (db, secrets, seen, _) = throttled_setup(
            &directory,
            vec![
                (RATE_LIMITED, RATE_LIMIT_BODY.to_string()),
                ("200 OK", sse_answer("answered")),
            ],
        )
        .await;
        throttled_route(&db, &secrets, false).await.unwrap();
        assert_eq!(seen.load(Ordering::Relaxed), 2);

        let directory = tempfile::TempDir::new().unwrap();
        let (db, secrets, seen, _) = throttled_setup(
            &directory,
            vec![
                (
                    "429 Too Many Requests\r\nRetry-After: 30",
                    RATE_LIMIT_BODY.to_string(),
                ),
                ("200 OK", sse_answer("not for this request")),
            ],
        )
        .await;
        let started = Instant::now();
        let error = throttled_route(&db, &secrets, false).await.unwrap_err();
        assert!(started.elapsed() < Duration::from_secs(5));
        assert_eq!(seen.load(Ordering::Relaxed), 1);
        assert_eq!(classify_error(&error), AiErrorKind::RateLimit);
        assert_eq!(credential_state(&db).0, "cooldown");
    }

    /// Once words have reached the reader, a limit in the middle of the
    /// answer is not a reason to send it again.
    #[tokio::test]
    async fn a_limit_after_the_first_words_is_not_sent_again() {
        let directory = tempfile::TempDir::new().unwrap();
        let body = format!(
            "{}data: {{\"error\":{{\"type\":\"rate_limit_error\",\"code\":\"rate_limit_exceeded\"}}}}\n\n",
            sse_delta("partial")
        );
        let (db, secrets, seen, _) = throttled_setup(
            &directory,
            vec![("200 OK", body), ("200 OK", sse_answer("never"))],
        )
        .await;
        assert!(throttled_route(&db, &secrets, true).await.is_err());
        assert_eq!(seen.load(Ordering::Relaxed), 1);
    }

    #[test]
    fn still_busy_has_its_own_kind_and_stops_the_batch() {
        let error = still_busy(&AppError::Ai(
            "OpenAI-compatible status=429 code=rate_limit_exceeded".to_string(),
        ));
        assert_eq!(classify_error(&error), AiErrorKind::StillBusy);
        assert_eq!(AiErrorKind::StillBusy.as_str(), "still_busy");
        assert!(AiErrorKind::StillBusy.retryable());
        assert!(stops_batch(&error));
        let (state, until) = profile_health_state(Some(AiErrorKind::StillBusy), None, 0).unwrap();
        assert_eq!((state, until), ("cooldown", Some(10 * 60 * 1000)));
    }

    /// The queue wait: a background request may sit before its first token
    /// longer than the plain total, a reader's may not.
    #[tokio::test]
    async fn background_may_wait_in_the_providers_queue_past_the_total() {
        let limits = Deadlines {
            total: Duration::from_millis(100),
            first_token: Duration::from_millis(600),
            queued_after: Duration::from_millis(50),
            tick: Duration::from_millis(10),
        };
        let emitted = AtomicBool::new(false);
        let slow = || async {
            tokio::time::sleep(Duration::from_millis(250)).await;
            Ok(())
        };
        let (result, queued) = within_deadlines(slow(), &emitted, true, limits).await;
        assert!(result.is_ok(), "{result:?}");
        assert!(queued);

        let (result, _) = within_deadlines(slow(), &emitted, false, limits).await;
        assert!(result.unwrap_err().to_string().contains("AI_TOTAL_TIMEOUT"));

        let never = std::future::pending::<AppResult<()>>();
        let (result, _) = within_deadlines(never, &emitted, true, limits).await;
        assert!(result.unwrap_err().to_string().contains("AI_TOTAL_TIMEOUT"));

        // Once words arrive, the plain total runs from the first of them.
        let flag = Arc::new(AtomicBool::new(false));
        let writer = Arc::clone(&flag);
        let answering = async move {
            tokio::time::sleep(Duration::from_millis(300)).await;
            writer.store(true, Ordering::Relaxed);
            tokio::time::sleep(Duration::from_millis(400)).await;
            Ok(())
        };
        let (result, _) = within_deadlines(answering, &flag, true, limits).await;
        assert!(result.unwrap_err().to_string().contains("AI_TOTAL_TIMEOUT"));
    }
}
