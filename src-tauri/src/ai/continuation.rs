//! How a discussion answer that was cut off reaches the model again, to be
//! carried on from where it stops (`commands/ai/answer.rs`).
//!
//! Lantern's message list ends such a request with one [`ASSISTANT_PREFIX`]
//! message holding the answer so far — a role only Lantern has, like
//! `system_cache_variable`, translated at the wire by each provider's request
//! body:
//!
//! - DeepSeek's own API continues the text itself (Chat Prefix Completion):
//!   the text goes as the assistant's last message with `prefix: true`, to
//!   [`prefix_endpoint`]. The model writes the next characters, mid-word if
//!   need be, so nothing is repeated.
//! - Every other service gets the text as the assistant's turn, then
//!   [`CONTINUE_INSTRUCTION`] as the user's.
//!
//! See docs/impls/chat-answer-resume.md#continuing-without-repeating.

use serde_json::Value;

/// The role of a continuation's last message: the answer so far.
pub(crate) const ASSISTANT_PREFIX: &str = "assistant_prefix";

/// What the model is told when it picks a cut-off answer up again, after the
/// cut-off text itself, as the assistant's own turn.
pub(crate) const CONTINUE_INSTRUCTION: &str = "Your previous reply above was cut off before it was finished. \
Continue it from the exact point where it stops. Do not repeat anything already written, do not \
start over, and do not mention the interruption: write only the text that comes next.";

/// DeepSeek documents prefix completion only under this address.
const DEEPSEEK_PREFIX_ENDPOINT: &str = "https://api.deepseek.com/beta/chat/completions";

/// Where a chat-completions request continuing a prefix goes, when the service
/// at `base_url` continues one: DeepSeek's own API. A relay that serves
/// DeepSeek's models does not offer the beta address, so only the host counts.
pub(crate) fn prefix_endpoint(base_url: &str) -> Option<&'static str> {
    let url = reqwest::Url::parse(base_url.trim()).ok()?;
    (url.scheme() == "https" && url.host_str()? == "api.deepseek.com")
        .then_some(DEEPSEEK_PREFIX_ENDPOINT)
}

/// Whether the request continues a cut-off answer.
pub(crate) fn continues(messages: &[crate::commands::ai::ChatMessage]) -> bool {
    messages
        .last()
        .is_some_and(|message| message.role == ASSISTANT_PREFIX)
}

/// Where a scoped system part goes among `api_messages`: just before the
/// question, the last user turn. A continuation's text after the question does
/// not move it, so the request reads the same cached prefix as the one it
/// continues.
pub(crate) fn variable_slot(api_messages: &[Value]) -> usize {
    let end = if api_messages
        .last()
        .is_some_and(|message| message["role"] == ASSISTANT_PREFIX)
    {
        api_messages.len() - 1
    } else {
        api_messages.len()
    };
    if end > 0 && api_messages[end - 1]["role"] == "user" {
        end - 1
    } else {
        end
    }
}

/// Turns the [`ASSISTANT_PREFIX`] message, if any, into what the service takes:
/// the assistant's last message with `prefix: true` when `prefix` (DeepSeek's
/// prefix completion), otherwise the assistant's turn followed by
/// [`CONTINUE_INSTRUCTION`].
pub(crate) fn finish(api_messages: &mut Vec<Value>, prefix: bool) {
    let Some(at) = api_messages
        .iter()
        .position(|message| message["role"] == ASSISTANT_PREFIX)
    else {
        return;
    };
    let content = api_messages[at]["content"].clone();
    api_messages[at] = if prefix {
        serde_json::json!({ "role": "assistant", "content": content, "prefix": true })
    } else {
        serde_json::json!({ "role": "assistant", "content": content })
    };
    if !prefix {
        api_messages.insert(
            at + 1,
            serde_json::json!({ "role": "user", "content": CONTINUE_INSTRUCTION }),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_deepseeks_own_api_continues_a_prefix() {
        assert_eq!(
            prefix_endpoint("https://api.deepseek.com"),
            Some(DEEPSEEK_PREFIX_ENDPOINT)
        );
        assert_eq!(
            prefix_endpoint(" https://api.deepseek.com/v1/ "),
            Some(DEEPSEEK_PREFIX_ENDPOINT)
        );
        assert_eq!(prefix_endpoint("https://relay.example.com/v1"), None);
        assert_eq!(prefix_endpoint("https://api.deepseek.com.evil.example"), None);
        assert_eq!(prefix_endpoint("http://api.deepseek.com"), None);
        assert_eq!(prefix_endpoint("not a url"), None);
    }

    #[test]
    fn the_scoped_system_part_stays_before_the_question() {
        let plain = vec![
            serde_json::json!({ "role": "system", "content": "s" }),
            serde_json::json!({ "role": "user", "content": "q" }),
        ];
        assert_eq!(variable_slot(&plain), 1);
        let continued = vec![
            serde_json::json!({ "role": "system", "content": "s" }),
            serde_json::json!({ "role": "user", "content": "q" }),
            serde_json::json!({ "role": ASSISTANT_PREFIX, "content": "half" }),
        ];
        assert_eq!(variable_slot(&continued), 1);
        let after_answer = vec![
            serde_json::json!({ "role": "user", "content": "q" }),
            serde_json::json!({ "role": "assistant", "content": "a" }),
        ];
        assert_eq!(variable_slot(&after_answer), 2);
        assert_eq!(variable_slot(&[]), 0);
    }

    #[test]
    fn a_prefix_becomes_the_assistants_turn_and_an_instruction_or_a_prefix() {
        let request = vec![
            serde_json::json!({ "role": "user", "content": "q" }),
            serde_json::json!({ "role": ASSISTANT_PREFIX, "content": "half" }),
        ];

        let mut prompt = request.clone();
        finish(&mut prompt, false);
        assert_eq!(
            prompt,
            vec![
                serde_json::json!({ "role": "user", "content": "q" }),
                serde_json::json!({ "role": "assistant", "content": "half" }),
                serde_json::json!({ "role": "user", "content": CONTINUE_INSTRUCTION }),
            ]
        );

        let mut prefixed = request;
        finish(&mut prefixed, true);
        assert_eq!(
            prefixed,
            vec![
                serde_json::json!({ "role": "user", "content": "q" }),
                serde_json::json!({ "role": "assistant", "content": "half", "prefix": true }),
            ]
        );

        let mut untouched = vec![serde_json::json!({ "role": "user", "content": "q" })];
        finish(&mut untouched, true);
        assert_eq!(untouched, vec![serde_json::json!({ "role": "user", "content": "q" })]);
    }
}
