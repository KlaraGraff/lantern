//! Streaming plumbing: the chunk envelope the frontend listens for, the
//! failure code it is allowed to see, and the spawn/cancel pair every
//! streaming command goes through.

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

use super::ChatMessage;
use crate::ai::grounding::CitedSource;
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::secrets::Secrets;

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct AiStreamChunk {
    pub delta: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_delta: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sources: Option<Vec<CitedSource>>,
    pub done: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// What the webview may learn about a failed stream: a configuration code, a
/// route failure (each service tried and why, see `router::ROUTE_FAILED`), the
/// overall timeout, or nothing more specific than `AI_STREAM_FAILED`.
/// Provider bodies and transport errors stay in the log.
pub(super) fn public_stream_error_code(error: &AppError) -> String {
    const PUBLIC_CODES: [&str; 8] = [
        "AI_NOT_CONFIGURED",
        "AI_BACKGROUND_NOT_CONFIGURED",
        "AI_PROFILE_NOT_AVAILABLE",
        "AI_KEYS_DISABLED",
        "AI_ALL_KEYS_INVALID",
        "AI_KEYS_COOLING_DOWN",
        "AI_NO_USABLE_KEYS",
        "AI_TOTAL_TIMEOUT",
    ];
    let message = error.to_string();
    if let Some(start) = message.find(crate::ai::router::ROUTE_FAILED) {
        return message[start..].to_string();
    }
    PUBLIC_CODES
        .into_iter()
        .find(|code| message.contains(code))
        .unwrap_or("AI_STREAM_FAILED")
        .to_string()
}

pub(crate) fn emit_stream_failure(app: &AppHandle, event_name: &str, error: &AppError) {
    if error.to_string().contains("AI_REQUEST_CANCELLED") {
        return;
    }
    log::error!("AI stream failed on {event_name}: {error}");
    let _ = app.emit(
        event_name,
        AiStreamChunk {
            delta: String::new(),
            reasoning_delta: None,
            sources: None,
            done: true,
            error: Some(public_stream_error_code(error)),
        },
    );
}

#[allow(clippy::too_many_arguments)]
pub(super) fn spawn_routed_stream(
    app: AppHandle,
    db: Db,
    secrets: Secrets,
    messages: Vec<ChatMessage>,
    event_name: String,
    max_tokens: Option<u32>,
    purpose: crate::ai::router::AiRequestPurpose,
    retry: crate::ai::router::AiRetryMode,
    request_id: String,
    origin: &'static str,
    feature: &'static str,
    cache_last_message: bool,
) {
    // Register before spawning so an immediate Stop click can never race the
    // task's first poll of the cancellation registry.
    crate::ai::router::register_request(&request_id);
    tauri::async_runtime::spawn(async move {
        if let Err(error) = crate::ai::router::stream_with_failover_cached(
            &app,
            &db,
            &secrets,
            &messages,
            &event_name,
            max_tokens,
            purpose,
            retry,
            Some(&request_id),
            origin,
            feature,
            cache_last_message,
        )
        .await
        {
            emit_stream_failure(&app, &event_name, &error);
        }
    });
}

pub(super) fn ensure_stream_credentials_ready(db: &Db, secrets: &Secrets) -> AppResult<()> {
    crate::ai::router::ensure_stream_credentials_accessible(db, secrets)
}

#[tauri::command]
pub fn ai_cancel(request_id: String) -> bool {
    crate::ai::router::cancel_request(&request_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stream_failures_preserve_public_key_pool_states() {
        for code in [
            "AI_NOT_CONFIGURED",
            "AI_BACKGROUND_NOT_CONFIGURED",
            "AI_PROFILE_NOT_AVAILABLE",
            "AI_KEYS_DISABLED",
            "AI_ALL_KEYS_INVALID",
            "AI_KEYS_COOLING_DOWN",
            "AI_NO_USABLE_KEYS",
        ] {
            assert_eq!(
                public_stream_error_code(&AppError::Other(code.to_string())),
                code
            );
        }
        assert_eq!(
            public_stream_error_code(&AppError::Ai("provider request failed".to_string())),
            "AI_STREAM_FAILED"
        );
    }

    #[test]
    fn stream_failures_pass_route_failures_through_without_the_error_prefix() {
        let payload = r#"AI_ROUTE_FAILED {"kind":"quota","services":[]}"#;
        assert_eq!(
            public_stream_error_code(&AppError::Ai(payload.to_string())),
            payload
        );
        assert_eq!(
            public_stream_error_code(&AppError::Ai("AI_TOTAL_TIMEOUT".to_string())),
            "AI_TOTAL_TIMEOUT"
        );
    }
}
