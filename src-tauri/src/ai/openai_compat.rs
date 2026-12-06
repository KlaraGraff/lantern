use futures::StreamExt;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use tauri::{AppHandle, Runtime};

use crate::ai::chunk_sink::emit_chunk;
use crate::commands::ai::{AiStreamChunk, ChatMessage};
use crate::error::{AppError, AppResult};

/// The request body for `messages` as they are: a continuation in the
/// prompt form. The tests' view of `continuing_request_body`.
#[cfg(test)]
fn request_body(
    model: &str,
    temperature: f64,
    messages: &[ChatMessage],
    keep_alive: Option<&str>,
    max_tokens_override: Option<u32>,
    effort: Option<&str>,
) -> serde_json::Value {
    continuing_request_body(
        model,
        temperature,
        messages,
        keep_alive,
        max_tokens_override,
        effort,
        false,
    )
}

/// `request_body`, with a continuation's text (`continuation::ASSISTANT_PREFIX`)
/// sent for prefix completion when `prefix`, or in the prompt form otherwise.
fn continuing_request_body(
    model: &str,
    temperature: f64,
    messages: &[ChatMessage],
    keep_alive: Option<&str>,
    max_tokens_override: Option<u32>,
    effort: Option<&str>,
    prefix: bool,
) -> serde_json::Value {
    let instruction_role = crate::ai::in_history_instruction_role(model);
    let scoped_cache = instruction_role.is_some()
        && messages
            .iter()
            .any(|message| message.role == "system_cache_variable" && !message.content.is_empty());
    let stable_system = messages
        .iter()
        .filter(|message| message.role == "system")
        .map(|message| message.content.as_str())
        .collect::<String>();
    let system = if scoped_cache {
        stable_system
    } else {
        messages
            .iter()
            .filter(|message| matches!(message.role.as_str(), "system" | "system_cache_variable"))
            .map(|message| message.content.as_str())
            .collect()
    };
    let mut api_messages = Vec::new();
    if !system.is_empty() {
        let role = if scoped_cache {
            instruction_role.unwrap()
        } else {
            "system"
        };
        api_messages.push(serde_json::json!({ "role": role, "content": system }));
    }
    let turns =
        crate::ai::merge_image_messages(messages.iter().filter(|message| {
            !matches!(message.role.as_str(), "system" | "system_cache_variable")
        }));
    api_messages.extend(turns.into_iter().map(|message| {
        if message.images.is_empty() {
            // Image-free messages keep plain-string content — the shape
            // every compatible server, however strict, already accepts.
            return serde_json::json!({ "role": message.role, "content": message.text });
        }
        let mut parts: Vec<serde_json::Value> = message
            .images
            .iter()
            .map(|uri| serde_json::json!({ "type": "image_url", "image_url": { "url": uri } }))
            .collect();
        if !message.text.is_empty() {
            parts.push(serde_json::json!({ "type": "text", "text": message.text }));
        }
        serde_json::json!({ "role": "user", "content": parts })
    }));
    if scoped_cache {
        let variable: String = messages
            .iter()
            .filter(|message| message.role == "system_cache_variable")
            .map(|message| message.content.as_str())
            .collect();
        if !variable.is_empty() {
            let variable_message =
                serde_json::json!({ "role": instruction_role.unwrap(), "content": variable });
            let at = crate::ai::continuation::variable_slot(&api_messages);
            api_messages.insert(at, variable_message);
        }
    }
    crate::ai::continuation::finish(&mut api_messages, prefix);
    let mut body = serde_json::json!({
        "model": model,
        "messages": api_messages,
        "temperature": temperature,
        "stream": true,
        // Ask for a final usage-bearing chunk. OpenAI and DeepSeek honor it;
        // Ollama ignores it (ollama/ollama#4448). A stricter compatible
        // server may instead reject the whole request for naming a parameter
        // it does not know — `stream_chat` retries without this key when a
        // 400 body names it, because losing usage stats is acceptable and
        // losing the reader's AI entirely is not.
        "stream_options": { "include_usage": true },
    });
    if let Some(keep_alive) = keep_alive {
        body["keep_alive"] = serde_json::json!(keep_alive);
    }
    if let Some(max_tokens) = max_tokens_override {
        body["max_tokens"] = serde_json::json!(max_tokens);
    }
    if let Some(effort) = effort {
        body["reasoning_effort"] = serde_json::json!(effort);
    }
    body
}

#[allow(clippy::too_many_arguments)]
pub async fn stream_chat<R: Runtime>(
    app: &AppHandle<R>,
    base_url: &str,
    api_key: &str,
    model: &str,
    temperature: f64,
    messages: &[ChatMessage],
    keep_alive: Option<&str>,
    event_name: &str,
    max_tokens_override: Option<u32>,
    effort: Option<&str>,
    emitted: Arc<AtomicBool>,
    usage: Arc<Mutex<Option<serde_json::Value>>>,
) -> AppResult<()> {
    let client = crate::ai::http_client();
    let url = crate::ai::compat_endpoint(base_url, "chat/completions");

    // "OpenAI-compatible" covers everything from OpenAI itself to a local
    // llama.cpp build, and they disagree about unknown request keys: most
    // ignore them, some reject the request outright. `stream_options` is the
    // only key here that a server might not know, and it exists purely to get
    // token counts back — so when a 400 body actually names it, one extra
    // round trip without the key beats leaving the reader with an AI service
    // that fails on every call.
    //
    // The check is on the body naming the key, not merely on the status:
    // every other 400 is a request the provider refused on its shape (context
    // too long, unsupported parameter, blocked content), and re-sending those
    // bytes is a second billed call that gets refused identically. That is
    // also why the router treats a 400 as the end of the route rather than a
    // reason to tour the remaining credentials.
    let mut ask_for_usage = true;
    // A cut-off answer carried on: DeepSeek's own API continues the text
    // itself (prefix completion, a beta address). Anything it refuses about
    // that request is asked again in the prompt form at the usual address,
    // before a token has arrived — the reader should not lose the answer to a
    // beta feature changing under it.
    let mut prefix_endpoint = crate::ai::continuation::continues(messages)
        .then(|| crate::ai::continuation::prefix_endpoint(base_url))
        .flatten();
    let response = loop {
        let mut body = continuing_request_body(
            model,
            temperature,
            messages,
            keep_alive,
            max_tokens_override,
            effort,
            prefix_endpoint.is_some(),
        );
        if !ask_for_usage {
            if let Some(object) = body.as_object_mut() {
                object.remove("stream_options");
            }
        }

        let mut request = client
            .post(prefix_endpoint.unwrap_or(url.as_str()))
            .json(&body);
        if !api_key.is_empty() {
            request = request.bearer_auth(api_key);
        }

        let response = tokio::time::timeout(crate::ai::FIRST_BYTE_TIMEOUT, request.send())
            .await
            .map_err(|_| AppError::Ai("AI_FIRST_BYTE_TIMEOUT".to_string()))?
            .map_err(|e| AppError::Ai(e.to_string()))?;

        if response.status().is_success() {
            crate::ai::rate_limit::observe_headers(response.headers());
            break response;
        }

        let (status, retry_after, error_body) = crate::ai::read_error_response(response).await;
        if prefix_endpoint.is_some() && matches!(status.as_u16(), 400 | 404 | 405 | 410 | 415 | 422)
        {
            log::warn!(
                "ai: prefix completion refused with status {}, continuing in the prompt form",
                status.as_u16()
            );
            prefix_endpoint = None;
            continue;
        }
        if ask_for_usage
            && status == reqwest::StatusCode::BAD_REQUEST
            && String::from_utf8_lossy(&error_body).contains("stream_options")
        {
            ask_for_usage = false;
            continue;
        }
        if crate::ai::protocol_incompatible(status, &error_body) {
            return Err(AppError::Ai(format!(
                "AI_PROTOCOL_INCOMPATIBLE provider=OpenAI-compatible status={}",
                status.as_u16()
            )));
        }
        return Err(crate::ai::http_status_error_from_body(
            "OpenAI-compatible",
            status,
            retry_after,
            &error_body,
        ));
    };

    let is_event_stream = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.to_ascii_lowercase().contains("text/event-stream"));
    if !is_event_stream {
        let bytes = tokio::time::timeout(crate::ai::STREAM_IDLE_TIMEOUT, response.bytes())
            .await
            .map_err(|_| AppError::Ai("AI_STREAM_IDLE_TIMEOUT".to_string()))?
            .map_err(|error| AppError::Ai(format!("AI_STREAM_INTERRUPTED: {error}")))?;
        let payload: serde_json::Value = serde_json::from_slice(&bytes).map_err(|_| {
            AppError::Ai("AI_STREAM_PROTOCOL_ERROR: invalid JSON response".to_string())
        })?;
        return emit_chat_response(app, event_name, &payload, &emitted, &usage);
    }

    let mut stream = response.bytes_stream();
    let mut decoder = crate::ai::sse::SseDecoder::new();
    let mut state = ChatStreamState::default();

    while let Some(chunk) = tokio::time::timeout(crate::ai::STREAM_IDLE_TIMEOUT, stream.next())
        .await
        .map_err(|_| AppError::Ai("AI_STREAM_IDLE_TIMEOUT".to_string()))?
    {
        let chunk = chunk.map_err(|e| AppError::Ai(format!("AI_STREAM_INTERRUPTED: {e}")))?;
        for data in decoder.push(&chunk)? {
            if process_data(app, event_name, &data, &emitted, &usage, &mut state)? {
                return Ok(());
            }
        }
    }

    for data in decoder.finish()? {
        if process_data(app, event_name, &data, &emitted, &usage, &mut state)? {
            return Ok(());
        }
    }

    Err(AppError::Ai("AI_STREAM_INCOMPLETE".to_string()))
}

#[derive(Default)]
struct ChatStreamState {
    saw_text: bool,
    saw_tool_call: bool,
    finish_reason: Option<String>,
}

fn chat_content(value: &serde_json::Value) -> String {
    if let Some(text) = value.as_str() {
        return text.to_string();
    }
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|part| {
            matches!(part["type"].as_str(), Some("text") | Some("output_text"))
                .then(|| part["text"].as_str())
                .flatten()
        })
        .collect()
}

fn validate_chat_completion(state: &ChatStreamState) -> AppResult<()> {
    if matches!(
        state.finish_reason.as_deref(),
        Some("length") | Some("content_filter")
    ) {
        return Err(AppError::Ai("AI_RESPONSE_INCOMPLETE".to_string()));
    }
    if state.saw_text {
        return Ok(());
    }
    Err(AppError::Ai(if state.saw_tool_call {
        "AI_TOOL_CALL_UNSUPPORTED".to_string()
    } else {
        "AI_EMPTY_RESPONSE".to_string()
    }))
}

fn emit_chat_response<R: Runtime>(
    app: &AppHandle<R>,
    event_name: &str,
    payload: &serde_json::Value,
    emitted: &AtomicBool,
    usage: &Mutex<Option<serde_json::Value>>,
) -> AppResult<()> {
    if !payload["error"].is_null() {
        return Err(crate::ai::stream_event_error(
            "OpenAI-compatible",
            &payload["error"],
        ));
    }
    if let Some(value) = payload.get("usage").filter(|value| !value.is_null()) {
        crate::ai::usage::merge_into(usage, value.clone());
    }
    let choice = &payload["choices"][0];
    let text = chat_content(&choice["message"]["content"]);
    let state = ChatStreamState {
        saw_text: !text.trim().is_empty(),
        saw_tool_call: choice["message"]["tool_calls"]
            .as_array()
            .is_some_and(|calls| !calls.is_empty()),
        finish_reason: choice["finish_reason"].as_str().map(str::to_string),
    };
    validate_chat_completion(&state)?;
    emitted.store(true, Ordering::Relaxed);
    emit_chunk(
        app,
        event_name,
        AiStreamChunk {
            delta: text,
            reasoning_delta: None,
            sources: None,
            done: false,
            error: None,
        },
    );
    emit_chunk(
        app,
        event_name,
        AiStreamChunk {
            delta: String::new(),
            reasoning_delta: None,
            sources: None,
            done: true,
            error: None,
        },
    );
    Ok(())
}

/// The parts of one SSE delta the reader can actually see, as
/// `(reasoning, content)`.
///
/// Empty strings are dropped rather than returned: some gateways send a leading
/// empty chunk before erroring, and treating that as output would freeze the
/// route on a model that never said anything. A non-empty reasoning delta is
/// output — the reader is watching it arrive — so it does stop the switch, even
/// though no answer has started.
fn visible_output(choice_delta: &serde_json::Value) -> (Option<&str>, Option<&str>) {
    let reasoning = choice_delta["reasoning_content"]
        .as_str()
        .or_else(|| choice_delta["reasoning"].as_str())
        .or_else(|| choice_delta["thinking"].as_str())
        .filter(|value| !value.is_empty());
    let content = choice_delta["content"]
        .as_str()
        .filter(|value| !value.is_empty());
    (reasoning, content)
}

fn process_data<R: Runtime>(
    app: &AppHandle<R>,
    event_name: &str,
    data: &str,
    emitted: &AtomicBool,
    usage: &Mutex<Option<serde_json::Value>>,
    state: &mut ChatStreamState,
) -> AppResult<bool> {
    if data == "[DONE]" {
        validate_chat_completion(state)?;
        emit_chunk(
            app,
            event_name,
            AiStreamChunk {
                delta: String::new(),
                reasoning_delta: None,
                sources: None,
                done: true,
                error: None,
            },
        );
        return Ok(true);
    }

    let parsed: serde_json::Value = serde_json::from_str(data)
        .map_err(|_| AppError::Ai("AI_STREAM_PROTOCOL_ERROR: invalid JSON event".to_string()))?;
    // A mid-stream error event carries the real reason (rate limit, quota,
    // content policy). Surface it so the router can cool the right credential
    // instead of treating the truncated stream as AI_STREAM_INCOMPLETE.
    if !parsed["error"].is_null() {
        return Err(crate::ai::stream_event_error(
            "OpenAI-compatible",
            &parsed["error"],
        ));
    }
    // The usage-bearing final chunk (from `stream_options.include_usage`)
    // carries `usage` at the top level, typically alongside an empty
    // `choices` array — indexing that below is null-safe either way.
    if let Some(value) = parsed.get("usage").filter(|value| !value.is_null()) {
        crate::ai::usage::merge_into(usage, value.clone());
    }
    let (reasoning, content) = visible_output(&parsed["choices"][0]["delta"]);
    if parsed["choices"][0]["delta"]["tool_calls"]
        .as_array()
        .is_some_and(|calls| !calls.is_empty())
    {
        state.saw_tool_call = true;
    }
    if let Some(reason) = parsed["choices"][0]["finish_reason"].as_str() {
        state.finish_reason = Some(reason.to_string());
    }
    if let Some(reasoning) = reasoning {
        emitted.store(true, Ordering::Relaxed);
        emit_chunk(
            app,
            event_name,
            AiStreamChunk {
                delta: String::new(),
                reasoning_delta: Some(reasoning.to_string()),
                sources: None,
                done: false,
                error: None,
            },
        );
    }
    if let Some(delta) = content {
        if !delta.trim().is_empty() {
            state.saw_text = true;
        }
        emitted.store(true, Ordering::Relaxed);
        emit_chunk(
            app,
            event_name,
            AiStreamChunk {
                delta: delta.to_string(),
                reasoning_delta: None,
                sources: None,
                done: false,
                error: None,
            },
        );
    }
    Ok(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai::continuation::{ASSISTANT_PREFIX, CONTINUE_INSTRUCTION};

    fn message(role: &str, content: &str) -> ChatMessage {
        ChatMessage {
            role: role.into(),
            content: content.into(),
        }
    }

    /// A cut-off answer carried on by DeepSeek V4: the scoped context stays
    /// before the question in both forms, so the request starts exactly as the
    /// one it continues did and reads the same cache.
    #[test]
    fn a_continuation_keeps_the_original_request_in_front_and_ends_with_the_text() {
        let original = [
            message("system", "stable"),
            message("user", "old question"),
            message("assistant", "old answer"),
            message("system_cache_variable", "book context"),
            message("user", "question"),
        ];
        let mut continued = original.to_vec();
        continued.push(message(ASSISTANT_PREFIX, "The answer so fa"));
        let first = request_body("deepseek-v4-pro", 0.2, &original, None, None, None);
        let first = first["messages"].as_array().unwrap();

        let prefixed =
            continuing_request_body("deepseek-v4-pro", 0.2, &continued, None, None, None, true);
        let prefixed = prefixed["messages"].as_array().unwrap();
        assert_eq!(&prefixed[..first.len()], &first[..]);
        assert_eq!(prefixed.len(), first.len() + 1);
        assert_eq!(
            prefixed[first.len()],
            serde_json::json!({ "role": "assistant", "content": "The answer so fa", "prefix": true })
        );

        let prompted =
            continuing_request_body("deepseek-v4-pro", 0.2, &continued, None, None, None, false);
        let prompted = prompted["messages"].as_array().unwrap();
        assert_eq!(&prompted[..first.len()], &first[..]);
        assert_eq!(
            &prompted[first.len()..],
            &[
                serde_json::json!({ "role": "assistant", "content": "The answer so fa" }),
                serde_json::json!({ "role": "user", "content": CONTINUE_INSTRUCTION }),
            ]
        );
        assert!(
            !serde_json::to_string(prompted).unwrap().contains(ASSISTANT_PREFIX),
            "Lantern's own role never reaches a service"
        );
    }

    #[test]
    fn separated_system_content_is_sent_as_one_byte_identical_message() {
        let body = request_body(
            "model",
            0.2,
            &[
                ChatMessage {
                    role: "system".into(),
                    content: "stable".into(),
                },
                ChatMessage {
                    role: "system_cache_variable".into(),
                    content: " variable".into(),
                },
                ChatMessage {
                    role: "user".into(),
                    content: "Question".into(),
                },
            ],
            None,
            None,
            None,
        );
        assert_eq!(
            body["messages"][0],
            serde_json::json!({ "role": "system", "content": "stable variable" })
        );
        assert_eq!(
            body["messages"][1],
            serde_json::json!({ "role": "user", "content": "Question" })
        );
    }

    #[test]
    fn scoped_variable_context_follows_history_and_precedes_the_current_user() {
        let make = |variable: &str, current: &str| {
            request_body(
                "gpt-6-luna",
                0.2,
                &[
                    ChatMessage {
                        role: "system".into(),
                        content: "stable".into(),
                    },
                    ChatMessage {
                        role: "user".into(),
                        content: "old question".into(),
                    },
                    ChatMessage {
                        role: "assistant".into(),
                        content: "old answer".into(),
                    },
                    ChatMessage {
                        role: "system_cache_variable".into(),
                        content: variable.into(),
                    },
                    ChatMessage {
                        role: "user_image".into(),
                        content: "data:image/png;base64,AAA".into(),
                    },
                    ChatMessage {
                        role: "user".into(),
                        content: current.into(),
                    },
                ],
                None,
                None,
                None,
            )
        };
        let first = make("context one", "question one");
        let second = make("context two", "question two");
        let first = first["messages"].as_array().unwrap();
        let second = second["messages"].as_array().unwrap();
        assert_eq!(&first[..3], &second[..3]);
        assert_eq!(first[0]["role"], "developer");
        assert_eq!(
            first[3],
            serde_json::json!({"role":"developer", "content":"context one"})
        );
        assert_eq!(first[4]["role"], "user");
        assert_eq!(first[4]["content"][0]["type"], "image_url");
        assert_eq!(first[4]["content"][1]["text"], "question one");
        assert_eq!(second[3]["content"], "context two");
    }

    #[test]
    fn scoped_variable_context_keeps_empty_history_and_trailing_assistant_data() {
        let empty_stable = request_body(
            "deepseek-v4-flash",
            0.2,
            &[
                ChatMessage {
                    role: "system_cache_variable".into(),
                    content: "context".into(),
                },
                ChatMessage {
                    role: "user".into(),
                    content: "q".into(),
                },
            ],
            None,
            None,
            None,
        );
        assert_eq!(
            empty_stable["messages"],
            serde_json::json!([
                {"role":"system", "content":"context"}, {"role":"user", "content":"q"}
            ])
        );
        let trailing_assistant = request_body(
            "gpt-4.1",
            0.2,
            &[
                ChatMessage {
                    role: "user".into(),
                    content: "q".into(),
                },
                ChatMessage {
                    role: "assistant".into(),
                    content: "a".into(),
                },
                ChatMessage {
                    role: "system_cache_variable".into(),
                    content: "one".into(),
                },
                ChatMessage {
                    role: "system_cache_variable".into(),
                    content: "two".into(),
                },
            ],
            None,
            None,
            None,
        );
        assert_eq!(trailing_assistant["messages"][1]["content"], "a");
        assert_eq!(
            trailing_assistant["messages"][2],
            serde_json::json!({"role":"developer", "content":"onetwo"})
        );

        let empty_variable = request_body(
            "gpt-5.2",
            0.2,
            &[
                ChatMessage {
                    role: "system_cache_variable".into(),
                    content: String::new(),
                },
                ChatMessage {
                    role: "user".into(),
                    content: "q".into(),
                },
            ],
            None,
            None,
            None,
        );
        assert_eq!(
            empty_variable["messages"],
            serde_json::json!([
                {"role":"user", "content":"q"}
            ])
        );
    }

    #[test]
    fn unsupported_models_keep_the_combined_system_message_shape() {
        for model in ["unknown-model", "gpt-oss-20b"] {
            let body = request_body(
                model,
                0.2,
                &[
                    ChatMessage {
                        role: "system".into(),
                        content: "stable".into(),
                    },
                    ChatMessage {
                        role: "system_cache_variable".into(),
                        content: " variable".into(),
                    },
                    ChatMessage {
                        role: "user".into(),
                        content: "q".into(),
                    },
                ],
                None,
                None,
                None,
            );
            assert_eq!(
                body["messages"][0],
                serde_json::json!({"role":"system", "content":"stable variable"})
            );
        }
    }

    #[test]
    fn advancing_context_and_growing_history_preserve_the_previous_history_prefix() {
        let message = |role: &str, text: &str| ChatMessage {
            role: role.into(),
            content: text.into(),
        };
        for model in ["gpt-6-luna", "deepseek-v4-flash"] {
            let mut history = vec![
                message("user", "old question"),
                message("assistant", "old answer"),
            ];
            let mut previous = None;
            for round in 0..3 {
                let mut messages = vec![message("system", "stable book rules")];
                messages.push(message("system_cache_variable", &format!("page {round}")));
                messages.extend(history.clone());
                messages.push(message("user", &format!("question {round}")));
                let body = request_body(model, 0.2, &messages, None, None, None);
                let wire = body["messages"].as_array().unwrap();
                if let Some((prefix, history_end)) = previous {
                    assert_eq!(&wire[..history_end], prefix);
                }
                previous = Some((wire[..wire.len() - 2].to_vec(), wire.len() - 2));
                assert_eq!(wire[wire.len() - 2]["content"], format!("page {round}"));
                history.push(message("user", &format!("question {round}")));
                history.push(message("assistant", &format!("answer {round}")));
            }
        }
    }

    #[test]
    fn user_image_messages_become_image_url_parts_on_one_user_turn() {
        let body = request_body(
            "model",
            0.2,
            &[
                ChatMessage {
                    role: "user_image".into(),
                    content: "data:image/jpeg;base64,AAA".into(),
                },
                ChatMessage {
                    role: "user".into(),
                    content: "extract the words".into(),
                },
            ],
            None,
            None,
            None,
        );
        let messages = body["messages"].as_array().unwrap();
        assert_eq!(messages.len(), 1);
        assert_eq!(messages[0]["role"], "user");
        let parts = messages[0]["content"].as_array().unwrap();
        assert_eq!(
            parts[0],
            serde_json::json!({
                "type": "image_url",
                "image_url": { "url": "data:image/jpeg;base64,AAA" }
            })
        );
        assert_eq!(
            parts[1],
            serde_json::json!({ "type": "text", "text": "extract the words" })
        );
    }

    #[test]
    fn completion_validation_distinguishes_empty_tool_only_and_truncated() {
        let empty = ChatStreamState {
            finish_reason: Some("stop".into()),
            ..Default::default()
        };
        assert!(validate_chat_completion(&empty)
            .unwrap_err()
            .to_string()
            .contains("AI_EMPTY_RESPONSE"));
        let tool = ChatStreamState {
            saw_tool_call: true,
            finish_reason: Some("tool_calls".into()),
            ..Default::default()
        };
        assert!(validate_chat_completion(&tool)
            .unwrap_err()
            .to_string()
            .contains("AI_TOOL_CALL_UNSUPPORTED"));
        let truncated = ChatStreamState {
            saw_text: true,
            finish_reason: Some("length".into()),
            ..Default::default()
        };
        assert!(validate_chat_completion(&truncated)
            .unwrap_err()
            .to_string()
            .contains("AI_RESPONSE_INCOMPLETE"));
    }

    #[test]
    fn empty_deltas_are_not_output_and_never_block_a_model_switch() {
        // Some gateways open with an empty chunk and then error. Counting that
        // as output would strand the request on a model that said nothing.
        let delta = serde_json::json!({
            "role": "assistant", "content": "", "reasoning_content": ""
        });
        let (reasoning, content) = visible_output(&delta);
        assert_eq!(reasoning, None);
        assert_eq!(content, None);

        // Protocol metadata alone is not output either.
        let delta = serde_json::json!({ "role": "assistant" });
        let (reasoning, content) = visible_output(&delta);
        assert_eq!(reasoning, None);
        assert_eq!(content, None);
    }

    /// Locks §5.3: a non-empty reasoning delta counts as output. The reader is
    /// already watching it, and a second model's thinking spliced onto the
    /// first would read as two unrelated trains of thought.
    #[test]
    fn non_empty_reasoning_counts_as_output_under_every_spelling() {
        for field in ["reasoning_content", "reasoning", "thinking"] {
            let delta = serde_json::json!({ field: "weighing the options" });
            let (reasoning, content) = visible_output(&delta);
            assert_eq!(reasoning, Some("weighing the options"), "{field}");
            assert_eq!(content, None, "{field}");
        }
    }

    #[test]
    fn mid_stream_error_event_surfaces_provider_code() {
        // A gateway can send a rate-limit error mid-stream. It must become a
        // classified error, not be swallowed into AI_STREAM_INCOMPLETE.
        let error = crate::ai::stream_event_error(
            "OpenAI-compatible",
            &serde_json::json!({ "type": "rate_limit_error", "code": "rate_limited" }),
        );
        let message = error.to_string();
        assert!(message.contains("type=rate_limit_error"));
        assert!(message.contains("code=rate_limited"));
    }
}
