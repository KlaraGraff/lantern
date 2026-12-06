//! Whether each AI service still serves the model it is set to.
//!
//! A provider retires a model by taking it off its model list, and the people
//! still sending it requests find out when the requests start failing. Listing
//! models is free wherever it is offered, so Lantern lists them: right after a
//! connection test passes, and once a day after that. The answer is kept here
//! so the model page can say "this service no longer has X" before a reader
//! meets the failure halfway through a chapter.
//!
//! A service that cannot list its models (an OAuth login, a gateway without
//! `/models`, a list in a shape we do not read) is `unlisted`, which is not a
//! problem to report: the request path still names a missing model when it
//! meets one (`model_not_found` in `router.rs`). A list that could not be read
//! this time — the key failed, the network was down — says nothing about the
//! model either way, so it leaves the last answer standing.
//!
//! A list can also leave out a model that answers: an Azure deployment is
//! requested by a name no list carries, and some gateways serve more than they
//! list. A model that keeps answering is `answered`, not `missing`; only one
//! that left a list it was on, or that nothing has heard from, is reported.
//!
//! A cache, on this device only: rebuilt by the next check and never synced.

use rusqlite::{params, OptionalExtension};

use crate::ai::router::{self, AiProfileView};
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::secrets::Secrets;

/// How long a check stands before the daily pass reads the list again.
pub const CHECK_INTERVAL_MS: i64 = 24 * 60 * 60 * 1000;

/// What one service's model list said about the model a profile is set to.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelCheck {
    pub profile_id: String,
    /// The model the profile was set to when the list was read.
    pub model: String,
    /// `offered` (the list names it), `answered` (the list leaves it out but
    /// it answers), `missing`, or `unlisted` (no list to read).
    pub outcome: String,
    /// What the service listed, sorted. Empty when `unlisted`.
    pub models: Vec<String>,
    pub checked_at: i64,
}

/// The address a list belongs to. A profile moved to another provider or
/// address has a list from somewhere else, which says nothing about it now.
fn endpoint_of(profile: &AiProfileView) -> String {
    let (base_url, _) = router::effort_hint_key(&profile.provider, profile.base_url.as_deref(), "");
    format!("{} {base_url}", profile.provider)
}

fn comparable(provider: &str, name: &str) -> String {
    let name = name.trim();
    // Gemini's OpenAI-compatible list names its models `models/<id>`.
    let name = name.strip_prefix("models/").unwrap_or(name);
    // Ollama serves `qwen3.5` as `qwen3.5:latest`.
    let name = if provider == "ollama" && !name.contains(':') {
        format!("{name}:latest")
    } else {
        name.to_string()
    };
    name.to_lowercase()
}

/// `name` without a trailing snapshot date (`-20251001`, `-2024-07-18`). A
/// list that names a dated snapshot serves the alias the reader typed: the
/// Anthropic list names `claude-haiku-4-5-20251001`, never `claude-haiku-4-5`.
fn undated(name: &str) -> &str {
    fn digits(text: &str) -> bool {
        !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit())
    }
    for (length, parts) in [(9, [8, 0, 0]), (11, [4, 2, 2])] {
        let Some(cut) = name.len().checked_sub(length) else {
            continue;
        };
        if cut == 0 || !name.is_char_boundary(cut) {
            continue;
        }
        let (head, tail) = name.split_at(cut);
        let mut pieces = tail.split('-').skip(1);
        if tail.starts_with('-')
            && parts
                .iter()
                .filter(|width| **width > 0)
                .all(|width| pieces.next().is_some_and(|piece| piece.len() == *width && digits(piece)))
            && pieces.next().is_none()
        {
            return head;
        }
    }
    name
}

/// Whether `models` has `model` under the name a request would use. Case is
/// ignored: a relay that lists `DeepSeek-V3` and answers to `deepseek-v3`
/// should not be reported as missing a model it serves. Erring this way only
/// leaves a gone model to the request path, which names it anyway.
pub fn model_offered(provider: &str, model: &str, models: &[String]) -> bool {
    let wanted = comparable(provider, model);
    models.iter().any(|item| {
        let item = comparable(provider, item);
        item == wanted || undated(&item) == wanted
    })
}

/// What a list that leaves the model out means. Saving another model resets
/// the profile's health, so its last request is always one this model made.
fn outcome_when_left_out(profile: &AiProfileView, previous: Option<&str>) -> &'static str {
    let answered = profile.last_used_at.is_some() && profile.last_error_kind.is_none();
    let refused = profile.last_error_kind.as_deref() == Some("model_not_found");
    match previous {
        // It was on the list and has left it: that is the news to give.
        Some("offered") => "missing",
        _ if refused => "missing",
        _ if previous == Some("answered") || answered => "answered",
        _ => "missing",
    }
}

/// A failure that means "this service has no list to read", not "something
/// went wrong reading it".
fn means_unlisted(error: &AppError) -> bool {
    let message = error.to_string();
    [
        "AI_MODEL_LIST_UNSUPPORTED",
        "AI_PROVIDER_UNSUPPORTED",
        "AI_MODEL_LIST_INVALID",
        "AI_MODEL_LIST_EMPTY",
        "AI_MODEL_LIST_TOO_LARGE",
        "status=404",
        "status=405",
        "status=501",
    ]
    .iter()
    .any(|code| message.contains(code))
}

fn store(db: &Db, endpoint: &str, check: &ModelCheck) -> AppResult<()> {
    let models = serde_json::to_string(&check.models)
        .map_err(|error| AppError::Other(error.to_string()))?;
    db.conn
        .lock()
        .map_err(|error| AppError::Other(error.to_string()))?
        .execute(
            "INSERT INTO ai_model_checks (profile_id, endpoint, model, outcome, models, checked_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(profile_id) DO UPDATE SET endpoint = ?2, model = ?3, outcome = ?4,
               models = ?5, checked_at = ?6",
            params![
                check.profile_id,
                endpoint,
                check.model,
                check.outcome,
                models,
                check.checked_at
            ],
        )?;
    Ok(())
}

struct StoredCheck {
    endpoint: String,
    check: ModelCheck,
}

fn stored(db: &Db, profile_id: &str) -> AppResult<Option<StoredCheck>> {
    let row = db
        .reader()
        .query_row(
            "SELECT endpoint, model, outcome, models, checked_at FROM ai_model_checks WHERE profile_id = ?1",
            params![profile_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, i64>(4)?,
                ))
            },
        )
        .optional()?;
    Ok(row.map(|(endpoint, model, outcome, models, checked_at)| StoredCheck {
        endpoint,
        check: ModelCheck {
            profile_id: profile_id.to_string(),
            model,
            outcome,
            models: serde_json::from_str(&models).unwrap_or_default(),
            checked_at,
        },
    }))
}

/// The stored check, if it still describes this profile as it is now.
fn current_check(db: &Db, profile: &AiProfileView) -> AppResult<Option<ModelCheck>> {
    let Some(stored) = stored(db, &profile.id)? else {
        return Ok(None);
    };
    if stored.endpoint != endpoint_of(profile) {
        return Ok(None);
    }
    let mut check = stored.check;
    if check.model != profile.model {
        // The reader picked another model since: the list still stands, the
        // verdict is about the new name.
        if check.outcome != "unlisted" {
            check.outcome = if model_offered(&profile.provider, &profile.model, &check.models) {
                "offered"
            } else {
                outcome_when_left_out(profile, None)
            }
            .to_string();
        }
        check.model = profile.model.clone();
    }
    Ok(Some(check))
}

/// Keep what a list read just now (`None`: the service has no list) says
/// about one profile's model.
fn record(
    db: &Db,
    profile: &AiProfileView,
    models: Option<&[String]>,
    now: i64,
) -> AppResult<ModelCheck> {
    let previous = current_check(db, profile)?.map(|check| check.outcome);
    let outcome = match models {
        Some(models) if model_offered(&profile.provider, &profile.model, models) => "offered",
        Some(_) => outcome_when_left_out(profile, previous.as_deref()),
        None => "unlisted",
    };
    let check = ModelCheck {
        profile_id: profile.id.clone(),
        model: profile.model.clone(),
        outcome: outcome.to_string(),
        models: models.map(<[String]>::to_vec).unwrap_or_default(),
        checked_at: now,
    };
    store(db, &endpoint_of(profile), &check)?;
    Ok(check)
}

/// Read the service's list now and keep what it says about the profile's
/// model, and about every other model the same service serves (same address,
/// same key): one read answers for all of them. `Ok(None)` for a profile with
/// no model to look for; an error when the list could not be read this time,
/// which leaves the last answers as they were.
pub async fn check_profile(
    db: &Db,
    secrets: &Secrets,
    profile_id: &str,
    now: i64,
) -> AppResult<Option<ModelCheck>> {
    let profiles = router::list_profiles(db)?;
    let Some(profile) = profiles.iter().find(|profile| profile.id == profile_id) else {
        return Err(AppError::Other("AI_PROFILE_NOT_FOUND".to_string()));
    };
    if profile.model.trim().is_empty() {
        return Ok(None);
    }
    let listed = if profile.auth_mode == "oauth" {
        Err(AppError::Other("AI_MODEL_LIST_UNSUPPORTED".to_string()))
    } else {
        router::list_models(
            db,
            secrets,
            &profile.id,
            profile.provider.clone(),
            profile.auth_mode.clone(),
            profile.base_url.clone(),
        )
        .await
    };
    let models = match listed {
        Ok(models) => Some(models),
        Err(error) if means_unlisted(&error) => None,
        Err(error) => return Err(error),
    };
    let check = record(db, profile, models.as_deref(), now)?;
    let service = router::service_members(db, secrets, profile)?;
    for sibling in profiles.iter().filter(|other| {
        other.id != profile.id && !other.model.trim().is_empty() && service.contains(&other.id)
    }) {
        record(db, sibling, models.as_deref(), now)?;
    }
    Ok(Some(check))
}

/// Every profile's standing check, as the model page shows it.
pub fn cached_checks(db: &Db) -> AppResult<Vec<ModelCheck>> {
    let mut checks = Vec::new();
    for profile in router::list_profiles(db)? {
        if let Some(check) = current_check(db, &profile)? {
            checks.push(check);
        }
    }
    Ok(checks)
}

/// Whether the daily pass should read this profile's list again.
fn is_due(profile: &AiProfileView, check: Option<&ModelCheck>, now: i64) -> bool {
    if !profile.enabled || profile.model.trim().is_empty() || profile.auth_mode == "oauth" {
        return false;
    }
    match check {
        None => true,
        Some(check) => now - check.checked_at >= CHECK_INTERVAL_MS || check.model != profile.model,
    }
}

/// The daily pass: read the list of every enabled service whose answer is a
/// day old or about another model, one at a time, then return every standing
/// check. A service whose list cannot be read today is tried again on the next
/// pass, not reported.
pub async fn check_due(db: &Db, secrets: &Secrets, now: i64) -> AppResult<Vec<ModelCheck>> {
    // A model deleted since (here or on another device) has nothing left to describe.
    db.conn
        .lock()
        .map_err(|error| AppError::Other(error.to_string()))?
        .execute(
            "DELETE FROM ai_model_checks WHERE profile_id NOT IN (SELECT id FROM ai_profiles)",
            [],
        )?;
    for profile in router::list_profiles(db)? {
        // The list as it was read, not as `current_check` re-reads it for a
        // model picked since: that answer stands in until this pass reads the
        // list again for the new name.
        let check = stored(db, &profile.id)?
            .filter(|stored| stored.endpoint == endpoint_of(&profile))
            .map(|stored| stored.check);
        if !is_due(&profile, check.as_ref(), now) {
            continue;
        }
        if let Err(error) = check_profile(db, secrets, &profile.id, now).await {
            // The model-list errors carry codes and statuses, never a key.
            let detail: String = error.to_string().chars().take(200).collect();
            // A service with no key on this device has nothing to ask yet.
            if !detail.contains("AI_NO_USABLE_KEYS") && !detail.contains("AI_CREDENTIAL_UNAVAILABLE") {
                log::info!(
                    "ai model check: profile={} list unavailable: {detail}",
                    profile.id
                );
            }
        }
    }
    cached_checks(db)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn models(names: &[&str]) -> Vec<String> {
        names.iter().map(|name| name.to_string()).collect()
    }

    #[test]
    fn a_model_is_offered_under_the_name_a_request_would_use() {
        let list = models(&["gpt-6-luna", "DeepSeek-V3", "models/gemini-3-flash"]);
        assert!(model_offered("openai", "gpt-6-luna", &list));
        assert!(model_offered("custom", "deepseek-v3", &list));
        assert!(model_offered("custom", "gemini-3-flash", &list));
        assert!(!model_offered("openai", "gpt-4o-mini", &list));
        assert!(model_offered("ollama", "qwen3.5", &models(&["qwen3.5:latest"])));
        assert!(!model_offered("ollama", "qwen3.5:7b", &models(&["qwen3.5:latest"])));
    }

    #[test]
    fn a_dated_snapshot_on_the_list_serves_its_alias() {
        let anthropic = models(&["claude-haiku-4-5-20251001", "claude-sonnet-5-5"]);
        assert!(model_offered("anthropic", "claude-haiku-4-5", &anthropic));
        assert!(model_offered("anthropic", "claude-haiku-4-5-20251001", &anthropic));
        assert!(!model_offered("anthropic", "claude-haiku-4", &anthropic));
        let openai = models(&["gpt-4o-mini-2024-07-18"]);
        assert!(model_offered("openai", "gpt-4o-mini", &openai));
        // A version number is not a date.
        assert!(!model_offered("custom", "qwen", &models(&["qwen-72"])));
        assert_eq!(undated("gpt-6-luna"), "gpt-6-luna");
        assert_eq!(undated("-20251001"), "-20251001");
    }

    #[test]
    fn a_model_left_off_the_list_is_missing_unless_it_answers() {
        let mut quiet = view("my-deployment");
        assert_eq!(outcome_when_left_out(&quiet, None), "missing");
        quiet.last_used_at = Some(10);
        assert_eq!(outcome_when_left_out(&quiet, None), "answered");
        assert_eq!(outcome_when_left_out(&quiet, Some("missing")), "answered");
        // Gone from a list it was on: worth saying even if it answered before.
        assert_eq!(outcome_when_left_out(&quiet, Some("offered")), "missing");
        quiet.last_error_kind = Some("model_not_found".to_string());
        assert_eq!(outcome_when_left_out(&quiet, Some("answered")), "missing");
        quiet.last_error_kind = Some("timeout".to_string());
        assert_eq!(outcome_when_left_out(&quiet, Some("answered")), "answered");
        assert_eq!(outcome_when_left_out(&quiet, None), "missing");
    }

    #[test]
    fn only_a_service_without_a_list_is_unlisted() {
        for code in [
            "AI_MODEL_LIST_UNSUPPORTED",
            "AI_MODEL_LIST_INVALID",
            "AI_PROVIDER_HTTP provider=model-list status=404",
        ] {
            assert!(means_unlisted(&AppError::Other(code.to_string())), "{code}");
        }
        for code in [
            "AI_PROVIDER_HTTP provider=model-list status=401 code=invalid_api_key",
            "AI_FIRST_BYTE_TIMEOUT",
            "AI_NO_USABLE_KEYS",
        ] {
            assert!(!means_unlisted(&AppError::Other(code.to_string())), "{code}");
        }
    }

    fn view(model: &str) -> AiProfileView {
        AiProfileView {
            id: "p1".to_string(),
            label: "Service".to_string(),
            provider: "openai".to_string(),
            auth_mode: "api_key".to_string(),
            base_url: None,
            api_mode: "chat_completions".to_string(),
            model: model.to_string(),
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

    #[test]
    fn a_check_is_due_after_a_day_or_after_the_model_changed() {
        let profile = view("gpt-6-luna");
        let check = ModelCheck {
            profile_id: "p1".to_string(),
            model: "gpt-6-luna".to_string(),
            outcome: "offered".to_string(),
            models: models(&["gpt-6-luna"]),
            checked_at: 1_000,
        };
        assert!(is_due(&profile, None, 1_000));
        assert!(!is_due(&profile, Some(&check), 1_000 + CHECK_INTERVAL_MS - 1));
        assert!(is_due(&profile, Some(&check), 1_000 + CHECK_INTERVAL_MS));
        assert!(is_due(&view("gpt-6.1-terra"), Some(&check), 1_001));
        let mut off = view("gpt-6-luna");
        off.enabled = false;
        assert!(!is_due(&off, None, 1_000));
        let mut oauth = view("gpt-5.3-codex");
        oauth.auth_mode = "oauth".to_string();
        assert!(!is_due(&oauth, None, 1_000));
    }

    #[test]
    fn a_stored_list_answers_for_the_model_picked_since() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let profile = router::create_profile(
            &db,
            "OpenAI".to_string(),
            "openai".to_string(),
            "api_key".to_string(),
            None,
            "gpt-4o-mini".to_string(),
            0.2,
            None,
            false,
            None,
            true,
        )
        .unwrap();
        let check = ModelCheck {
            profile_id: profile.id.clone(),
            model: "gpt-4o-mini".to_string(),
            outcome: "missing".to_string(),
            models: models(&["gpt-6-luna", "gpt-6.1-terra"]),
            checked_at: 5,
        };
        store(&db, &endpoint_of(&profile), &check).unwrap();
        assert_eq!(cached_checks(&db).unwrap(), vec![check.clone()]);

        let mut moved = profile.clone();
        moved.model = "gpt-6-luna".to_string();
        let now = current_check(&db, &moved).unwrap().unwrap();
        assert_eq!(now.outcome, "offered");
        assert_eq!(now.model, "gpt-6-luna");

        // Another address: the list was somewhere else's.
        moved.base_url = Some("https://relay.example/v1".to_string());
        assert_eq!(current_check(&db, &moved).unwrap(), None);
    }

    /// Serves one canned answer per connection, in order.
    async fn list_server(answers: Vec<(&'static str, &'static str)>) -> String {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            for (status, body) in answers {
                let Ok((mut stream, _)) = listener.accept().await else {
                    return;
                };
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
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(response.as_bytes()).await;
            }
        });
        format!("http://{address}")
    }

    #[tokio::test]
    async fn a_check_reads_the_list_and_keeps_what_it_said() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let secrets = Secrets::init_in_memory().unwrap();
        let base_url = list_server(vec![
            ("200 OK", r#"{"data":[{"id":"relay-pro"},{"id":"relay-flash"}]}"#),
            ("200 OK", r#"{"data":[{"id":"relay-pro"}]}"#),
            ("503 Service Unavailable", r#"{"error":{"message":"busy"}}"#),
            ("404 Not Found", r#"{"error":{"message":"no such route"}}"#),
        ])
        .await;
        let profile = router::create_profile(
            &db,
            "Relay".to_string(),
            "custom".to_string(),
            "api_key".to_string(),
            Some(base_url),
            "relay-flash".to_string(),
            0.2,
            None,
            false,
            None,
            true,
        )
        .unwrap();

        // No key on this device yet: nothing to ask, nothing kept.
        assert!(check_profile(&db, &secrets, &profile.id, 50).await.is_err());
        assert_eq!(cached_checks(&db).unwrap(), Vec::new());

        router::add_credential(&db, &secrets, profile.id.clone(), "Key".to_string(), "secret".to_string())
            .unwrap();
        let first = check_profile(&db, &secrets, &profile.id, 100).await.unwrap().unwrap();
        assert_eq!(first.outcome, "offered");
        assert_eq!(first.models, models(&["relay-flash", "relay-pro"]));

        // The service drops it: a model that left a list it was on is news.
        let second = check_profile(&db, &secrets, &profile.id, 200).await.unwrap().unwrap();
        assert_eq!(second.outcome, "missing");
        assert_eq!(second.models, models(&["relay-pro"]));

        // A list that cannot be read today leaves the last answer standing.
        assert!(check_profile(&db, &secrets, &profile.id, 300).await.is_err());
        assert_eq!(cached_checks(&db).unwrap(), vec![second]);

        // A service with no list at all has nothing to report.
        let fourth = check_profile(&db, &secrets, &profile.id, 400).await.unwrap().unwrap();
        assert_eq!(fourth.outcome, "unlisted");
        assert!(fourth.models.is_empty());
    }

    #[tokio::test]
    async fn one_list_read_answers_for_every_model_of_the_service() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        let secrets = Secrets::init_in_memory().unwrap();
        let base_url = list_server(vec![
            ("200 OK", r#"{"data":[{"id":"relay-pro"},{"id":"relay-flash"}]}"#),
            ("200 OK", r#"{"data":[{"id":"relay-pro"}]}"#),
        ])
        .await;
        let flash = router::create_profile(
            &db,
            "Relay".to_string(),
            "custom".to_string(),
            "api_key".to_string(),
            Some(base_url.clone()),
            "relay-flash".to_string(),
            0.2,
            None,
            false,
            None,
            true,
        )
        .unwrap();
        router::add_credential(&db, &secrets, flash.id.clone(), "Key".to_string(), "secret".to_string())
            .unwrap();
        let siblings = router::add_service_models(
            &db,
            &secrets,
            &flash.id,
            &["relay-pro".to_string(), "relay-old".to_string()],
        )
        .unwrap();
        // The same address under another account is another service.
        let other = router::create_profile(
            &db,
            "Relay, second account".to_string(),
            "custom".to_string(),
            "api_key".to_string(),
            Some(base_url),
            "relay-pro".to_string(),
            0.2,
            None,
            false,
            None,
            true,
        )
        .unwrap();
        router::add_credential(&db, &secrets, other.id.clone(), "Key".to_string(), "another".to_string())
            .unwrap();

        let first = check_profile(&db, &secrets, &flash.id, 100).await.unwrap().unwrap();
        assert_eq!(first.outcome, "offered");
        let checks = cached_checks(&db).unwrap();
        let outcome_of = |id: &str| {
            checks
                .iter()
                .find(|check| check.profile_id == id)
                .map(|check| (check.outcome.clone(), check.checked_at))
        };
        assert_eq!(outcome_of(&siblings[0].id), Some(("offered".to_string(), 100)));
        assert_eq!(outcome_of(&siblings[1].id), Some(("missing".to_string(), 100)));
        assert_eq!(outcome_of(&other.id), None);

        // The daily pass reads only what the first read did not answer: the
        // other account's list, which is the second answer.
        let all = check_due(&db, &secrets, 150).await.unwrap();
        let theirs = all.iter().find(|check| check.profile_id == other.id).unwrap();
        assert_eq!((theirs.outcome.as_str(), theirs.checked_at), ("offered", 150));
        assert_eq!(theirs.models, models(&["relay-pro"]));
        let pro = all.iter().find(|check| check.profile_id == siblings[0].id).unwrap();
        assert_eq!(pro.checked_at, 100);
        assert_eq!(pro.models, models(&["relay-flash", "relay-pro"]));

        // A deleted model's row goes with the next pass.
        router::delete_profile(&db, &secrets, &siblings[1].id).unwrap();
        check_due(&db, &secrets, 160).await.unwrap();
        assert!(stored(&db, &siblings[1].id).unwrap().is_none());
        assert!(stored(&db, &siblings[0].id).unwrap().is_some());
    }
}
