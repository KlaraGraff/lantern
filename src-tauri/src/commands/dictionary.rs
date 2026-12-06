//! Standard dictionary glosses from Youdao's `suggest` endpoint.
//!
//! Unlike the AI gloss, this cannot see the sentence a word was saved from, so
//! it returns every sense at once: `bank` comes back as
//! `n. 银行；储蓄罐；库存，库；河岸；…`. That makes it a good *reference* to show
//! beside the contextual meaning, and a poor replacement for it — the words a
//! learner saves are exactly the polysemous ones. It is used for the expanded
//! entry's reference row, and as a fallback gloss when no AI is configured.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use serde::Deserialize;

use crate::error::{AppError, AppResult};

const SUGGEST_ENDPOINT: &str = "https://dict.youdao.com/suggest";
/// Undocumented and unofficial, like `SUGGEST_ENDPOINT` — it can change shape
/// without notice, which is exactly why every read from it is tolerant
/// (`#[serde(default)]` everywhere) and every failure to parse it just falls
/// back to the suggest endpoint rather than surfacing an error.
const JSONAPI_ENDPOINT: &str = "https://dict.youdao.com/jsonapi";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(8);
const MAX_QUERY_CHARS: usize = 64;
/// Glosses are a few dozen bytes each; this is a session-lifetime convenience,
/// not a store worth spilling to disk.
const MAX_CACHE_ENTRIES: usize = 2_000;
/// Sanity bounds, not display decisions. How much of an entry is *shown* is
/// the card's business — it is the only layer that knows how wide it is and
/// how many lines it can spare, and it can now expand to show the rest. These
/// two only stop a pathological response from crossing the IPC boundary.
const MAX_GROUPS: usize = 8;
const MAX_SENSES_PER_GROUP: usize = 40;
/// `ec` appends a transliteration group to a lot of ordinary words —
/// `bank` → `【名】（Bank）（英、德、俄）班克`. It is worth nothing to someone who
/// just clicked an ordinary word mid-sentence, and it costs one of the three
/// group slots (`bank`, `book`, `run`, `mean` all spend one on it). Dropped
/// only when a real part of speech survives it: for a genuine proper noun it
/// can be the entire entry.
const NAME_POS_MARKER: &str = "名";
/// The fallback gloss has no part-of-speech grouping to lean on, so it is cut
/// to a single hard line instead.
const FALLBACK_SUMMARY_CHARS: usize = 53;

pub(crate) const ERR_NOT_FOUND: &str = "DICTIONARY_NOT_FOUND";
/// No reply from Youdao at all: no connection, a failed DNS lookup, a refused
/// or timed-out request. Only this one can mean the reader is offline, and
/// even then the card asks the webview whether the device has a network
/// before it says so.
pub(crate) const ERR_UNAVAILABLE: &str = "DICTIONARY_UNAVAILABLE";
/// Youdao replied, but with an error status or a body that does not parse —
/// a rate limit, an outage, a changed endpoint. The connection itself is
/// fine, and the card must not tell the reader otherwise.
const ERR_SERVICE: &str = "DICTIONARY_SERVICE_ERROR";
const ERR_QUERY_INVALID: &str = "DICTIONARY_QUERY_INVALID";
/// Youdao could not be reached, no local dictionary had the word, and the
/// offline dictionary is neither installed nor queued — the failure the card
/// answers with an offer to download it.
const ERR_OFFLINE_MISSING: &str = "DICTIONARY_OFFLINE_MISSING";
/// The same offer after Youdao replied with an error rather than not at all.
const ERR_SERVICE_OFFLINE_MISSING: &str = "DICTIONARY_SERVICE_ERROR_OFFLINE_MISSING";

#[derive(Deserialize)]
struct SuggestResponse {
    result: SuggestResult,
    #[serde(default)]
    data: Option<SuggestData>,
}

#[derive(Deserialize)]
struct SuggestResult {
    code: i64,
}

#[derive(Deserialize)]
struct SuggestData {
    #[serde(default)]
    entries: Vec<SuggestEntry>,
}

#[derive(Deserialize)]
struct SuggestEntry {
    #[serde(default)]
    explain: String,
}

fn cache() -> &'static Mutex<HashMap<String, String>> {
    static CACHE: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn normalize_query(word: &str) -> AppResult<String> {
    let normalized = word.split_whitespace().collect::<Vec<_>>().join(" ");
    if normalized.is_empty() || normalized.chars().count() > MAX_QUERY_CHARS {
        return Err(AppError::Other(ERR_QUERY_INVALID.to_string()));
    }
    Ok(normalized)
}

/// Reduces a full entry to one sense, for the row that only has space for one.
///
/// The endpoint packs part-of-speech groups with `;`, senses inside a group
/// with `；`, and sometimes numbers the senses and appends a definition after
/// `：`. This keeps the first real sense and drops the scaffolding.
pub(crate) fn first_sense(explain: &str) -> String {
    for group in explain.split(';') {
        let group = group.trim();
        // Strip a leading part-of-speech marker; `v．` uses a fullwidth stop.
        let without_pos = group
            .split_once(['.', '．'])
            .map(|(head, rest)| {
                if head.chars().count() <= 4
                    && head
                        .chars()
                        .all(|c| c.is_ascii_alphabetic() || c.is_ascii_digit())
                {
                    rest
                } else {
                    group
                }
            })
            .unwrap_or(group)
            .trim();
        if without_pos.is_empty() {
            continue;
        }
        // `详述，叙述：详细地讲述或描述某事。` — the part before `：` is the gloss.
        let sense = without_pos
            .split('：')
            .next()
            .unwrap_or(without_pos)
            .split('；')
            .next()
            .unwrap_or(without_pos)
            .trim()
            .trim_end_matches(['。', '.', '…'])
            .trim();
        if !sense.is_empty() {
            return sense.to_string();
        }
    }
    String::new()
}

/// Why Youdao gave no usable answer. The card words the two differently: a
/// request that never got a reply may be the reader's own connection, one
/// that got an error back cannot be.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum OnlineFailure {
    /// No reply, or a reply cut off part-way.
    Unreachable,
    /// Youdao replied with an error status or a body that does not parse.
    Service,
}

impl OnlineFailure {
    fn code(self) -> &'static str {
        match self {
            Self::Unreachable => ERR_UNAVAILABLE,
            Self::Service => ERR_SERVICE,
        }
    }
}

/// One request to Youdao, its failure sorted by whose it is: no reply, or a
/// body that stops arriving, is the connection's; an error status or a body
/// that is not the JSON expected is Youdao's.
async fn get_reply<T: serde::de::DeserializeOwned>(
    request: reqwest::RequestBuilder,
) -> Result<T, OnlineFailure> {
    let response = request
        .timeout(REQUEST_TIMEOUT)
        .send()
        .await
        .map_err(|_| OnlineFailure::Unreachable)?;
    if !response.status().is_success() {
        return Err(OnlineFailure::Service);
    }
    let body = response
        .bytes()
        .await
        .map_err(|_| OnlineFailure::Unreachable)?;
    serde_json::from_slice(&body).map_err(|_| OnlineFailure::Service)
}

async fn fetch_explain(query: &str) -> AppResult<String> {
    let parsed: SuggestResponse =
        get_reply(crate::ai::http_client().get(SUGGEST_ENDPOINT).query(&[
            ("q", query),
            ("num", "1"),
            ("doctype", "json"),
        ]))
        .await
        .map_err(|failure| AppError::Other(failure.code().to_string()))?;
    if parsed.result.code != 200 {
        return Err(AppError::Other(ERR_NOT_FOUND.to_string()));
    }

    let explain = parsed
        .data
        .and_then(|data| data.entries.into_iter().next())
        .map(|entry| entry.explain.trim().to_string())
        .filter(|explain| !explain.is_empty())
        .ok_or_else(|| AppError::Other(ERR_NOT_FOUND.to_string()))?;
    Ok(explain)
}

/// Both shapes of the entry: the full text for the reference row, and one sense
/// for the places that only have a single line. Parsing stays here rather than
/// in the frontend so the two callers cannot drift apart.
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DictionaryGloss {
    pub explain: String,
    pub first_sense: String,
}

/// The same `dictionary_source` order as `dictionary_lookup_word`, so saving a
/// word offline (or with the local dictionaries asked first) stores what the
/// reader's own dictionaries say instead of nothing. Only Youdao's answers are
/// cached here: local ones are a quick read of a file that can be removed.
#[tauri::command]
pub async fn dictionary_gloss(
    word: String,
    db: tauri::State<'_, crate::db::Db>,
) -> AppResult<DictionaryGloss> {
    let query = normalize_query(&word)?;
    let offline = crate::commands::offline_dictionary::LocalLookup::for_db(&db)?;

    if offline.local_first() {
        if let Some(entry) = offline.lookup(&query).await {
            return Ok(gloss_from_entry(&entry));
        }
    }

    let cached = cache().lock().ok().and_then(|map| map.get(&query).cloned());
    let explain = match cached {
        Some(hit) => hit,
        None => match fetch_explain(&query).await {
            Ok(fetched) => {
                if let Ok(mut map) = cache().lock() {
                    // Plain clear rather than an LRU: the cap bounds a session,
                    // and a rebuild costs one request per word actually revisited.
                    if map.len() >= MAX_CACHE_ENTRIES {
                        map.clear();
                    }
                    map.insert(query, fetched.clone());
                }
                fetched
            }
            Err(error) => {
                if !offline.local_first() {
                    if let Some(entry) = offline.lookup(&query).await {
                        return Ok(gloss_from_entry(&entry));
                    }
                }
                return Err(error);
            }
        },
    };

    Ok(DictionaryGloss {
        first_sense: first_sense(&explain),
        explain,
    })
}

/// A local entry in the shape `suggest` answers with — groups joined by `;`,
/// senses by `；` — so `first_sense` and every caller read it the same way.
fn gloss_from_entry(entry: &DictionaryEntry) -> DictionaryGloss {
    let explain = match &entry.fallback_summary {
        Some(summary) if entry.groups.is_empty() => summary.clone(),
        _ => entry
            .groups
            .iter()
            .filter(|group| !group.senses.is_empty())
            .map(|group| {
                let senses = group.senses.join("；");
                // A domain tag (`[网络]`) is not a part of speech: `first_sense`
                // would keep it as part of the sense.
                if group.pos.is_empty() || group.pos.starts_with('[') {
                    senses
                } else {
                    format!("{} {senses}", group.pos)
                }
            })
            .collect::<Vec<_>>()
            .join("; "),
    };
    DictionaryGloss {
        first_sense: first_sense(&explain),
        explain,
    }
}

// --- Single-click dictionary layer -----------------------------------------
//
// `dictionary_gloss` above answers "give me one line"; this answers "show me
// everything, grouped by part of speech, capped so it never floods the
// reader's context menu." The two are deliberately separate commands with
// separate shapes — `dictionary_gloss` already has callers
// (`ExplainPopover.tsx`, `VocabEntryDetails.tsx`, `collect.ts`) that expect
// its exact `{ explain, firstSense }` shape, and `first_sense()` picks
// whichever sense comes first in the raw text, which is precisely wrong for
// a display that must never show only the first sense a book didn't mean.

/// Deserialized from `dict.youdao.com/jsonapi`. Every field below is
/// `#[serde(default)]` because the endpoint is unofficial: a field going
/// missing, or the whole `ec`/`ce` key going missing (a genuine "not found"),
/// must not be treated as a parse error.
#[derive(Deserialize, Default)]
struct JsonApiResponse {
    #[serde(default)]
    ec: Option<EcSection>,
    #[serde(default)]
    ce: Option<CeSection>,
}

#[derive(Deserialize, Default)]
struct EcSection {
    #[serde(default)]
    word: Vec<EcWord>,
}

#[derive(Deserialize, Default)]
struct EcWord {
    #[serde(default)]
    usphone: Option<String>,
    #[serde(default)]
    ukphone: Option<String>,
    #[serde(default)]
    trs: Vec<EcTr>,
}

#[derive(Deserialize, Default)]
struct EcTr {
    #[serde(default)]
    tr: Vec<EcTrInner>,
}

#[derive(Deserialize, Default)]
struct EcTrInner {
    #[serde(default)]
    l: Option<EcL>,
}

/// `ec` senses embed their part-of-speech as a text prefix inside `i`
/// (`"n. 银行；储蓄罐；…"`), rather than as a separate field the way `ce`
/// sometimes does — `split_pos_marker` below pulls it back out.
#[derive(Deserialize, Default)]
struct EcL {
    #[serde(default)]
    i: Vec<String>,
}

#[derive(Deserialize, Default)]
struct CeSection {
    #[serde(default)]
    word: Vec<CeWord>,
}

#[derive(Deserialize, Default)]
struct CeWord {
    #[serde(default)]
    phone: Option<String>,
    #[serde(default)]
    trs: Vec<CeTr>,
}

#[derive(Deserialize, Default)]
struct CeTr {
    #[serde(default)]
    tr: Vec<CeTrInner>,
}

#[derive(Deserialize, Default)]
struct CeTrInner {
    #[serde(default)]
    l: Option<CeL>,
}

/// `ce`'s `#tran` is a clean, pre-joined string of senses — far easier to
/// parse than `i`, which mixes plain strings with `{"#text": …}` link
/// objects for hyperlinked cross-references. `pos` is present for some
/// entries (`打` → `vt.`/`vi.`/`n.`) and absent for others (`银行`'s three
/// `trs` carry no part-of-speech at all) — when absent, `pos` is left empty
/// rather than guessed.
#[derive(Deserialize, Default)]
struct CeL {
    #[serde(default)]
    pos: Option<String>,
    #[serde(rename = "#tran", default)]
    tran: Option<String>,
}

/// Splits a block of senses on the separators the endpoint uses between
/// them, dropping empties (a trailing `；` is common in `ce`'s `#tran`).
fn split_senses(text: &str) -> Vec<String> {
    text.split(['；', ';'])
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect()
}

/// Pulls an embedded part-of-speech marker off one `ec` sense string, if
/// there is one: `"n. 银行；…"` → `("n.", ["银行", …])`, `"【名】 （Bank）…"` →
/// `("名", ["（Bank）…"])`. Phrase entries (`look up`) have no marker at all,
/// so they come back with an empty pos and the whole string as one sense.
pub(crate) fn split_pos_marker(raw: &str) -> (String, Vec<String>) {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix('【') {
        if let Some(end) = rest.find('】') {
            let pos = rest[..end].trim().to_string();
            let remainder = rest[end + '】'.len_utf8()..].trim();
            return (pos, split_senses(remainder));
        }
    }
    if let Some(dot_pos) = trimmed.find(['.', '．']) {
        let head = &trimmed[..dot_pos];
        let dot_len = trimmed[dot_pos..]
            .chars()
            .next()
            .map(char::len_utf8)
            .unwrap_or(1);
        if !head.is_empty()
            && head.chars().count() <= 5
            && head.chars().all(|c| c.is_ascii_alphabetic())
        {
            let remainder = trimmed[dot_pos + dot_len..].trim();
            return (format!("{head}."), split_senses(remainder));
        }
    }
    (String::new(), split_senses(trimmed))
}

/// One part-of-speech group: `n.` / `v.` / `名`, and every sense under it,
/// one per element. Deliberately *not* pre-joined into a display string —
/// the card measures the individual senses to work out how many its clamp
/// actually swallowed, which is the only way that count can be right at any
/// width or font size.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DictionaryGroup {
    pub pos: String,
    pub senses: Vec<String>,
}

/// The full-fidelity entry shown in the reader's single-click dictionary
/// layer. `groups` is empty and `fallback_summary` is set when the jsonapi
/// lookup failed and the degraded `suggest` gloss was used instead — the two
/// are mutually exclusive so the frontend can render one or the other
/// without guessing which.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DictionaryEntry {
    pub word: String,
    pub phonetic: Option<String>,
    pub groups: Vec<DictionaryGroup>,
    pub fallback_summary: Option<String>,
    /// Which local dictionary answered; `None` for Youdao, the default the
    /// card does not need to name.
    pub source: Option<String>,
}

/// Drops the `【名】` transliteration group — but only if something else is
/// left. See `NAME_POS_MARKER`.
fn drop_name_group(groups: Vec<(String, Vec<String>)>) -> Vec<(String, Vec<String>)> {
    let (real, names): (Vec<_>, Vec<_>) = groups
        .into_iter()
        .partition(|(pos, _)| pos != NAME_POS_MARKER);
    if real.is_empty() {
        names
    } else {
        real
    }
}

/// Turns parsed groups into an entry, whole. Nothing is trimmed for display
/// here: the card decides what fits and what hides behind 展开, and it is the
/// only layer that can — a character budget computed back here has no idea
/// how wide the card is or what type size it renders at, and cutting on
/// whole-sense boundaries to respect one leaves a ragged half-empty line.
/// `None` means every group was empty (nothing to show).
fn entry_from_groups(
    word: String,
    phonetic: Option<String>,
    raw_groups: Vec<(String, Vec<String>)>,
) -> Option<DictionaryEntry> {
    entry_from_groups_capped(word, phonetic, raw_groups, MAX_GROUPS)
}

/// `entry_from_groups` with the group cap made explicit: an imported MDict
/// entry arrives as one group per line, so it needs far more than the eight a
/// Youdao entry ever fills.
pub(crate) fn entry_from_groups_capped(
    word: String,
    phonetic: Option<String>,
    raw_groups: Vec<(String, Vec<String>)>,
    max_groups: usize,
) -> Option<DictionaryEntry> {
    let non_empty: Vec<(String, Vec<String>)> = raw_groups
        .into_iter()
        .filter(|(_, senses)| !senses.is_empty())
        .collect();
    if non_empty.is_empty() {
        return None;
    }
    let groups = drop_name_group(non_empty)
        .into_iter()
        .take(max_groups)
        .map(|(pos, mut senses)| {
            senses.truncate(MAX_SENSES_PER_GROUP);
            DictionaryGroup { pos, senses }
        })
        .collect();
    Some(DictionaryEntry {
        word,
        phonetic,
        groups,
        fallback_summary: None,
        source: None,
    })
}

/// Builds the display entry from a parsed jsonapi response: `ec` first (most
/// English queries), `ce` if `ec` is absent or yields nothing (Chinese
/// queries, and English queries `ec` has no entry for). `None` means neither
/// section produced a usable entry — a genuine not-found.
fn build_entry(query: &str, parsed: JsonApiResponse) -> Option<DictionaryEntry> {
    if let Some(ec) = parsed.ec {
        if let Some(word) = ec.word.into_iter().next() {
            let phonetic = word.usphone.or(word.ukphone);
            let raw_groups: Vec<(String, Vec<String>)> = word
                .trs
                .into_iter()
                .filter_map(|tr| tr.tr.into_iter().next())
                .filter_map(|inner| inner.l)
                .flat_map(|l| l.i)
                .map(|raw| split_pos_marker(&raw))
                .collect();
            if let Some(entry) = entry_from_groups(query.to_string(), phonetic, raw_groups) {
                return Some(entry);
            }
        }
    }
    if let Some(ce) = parsed.ce {
        if let Some(word) = ce.word.into_iter().next() {
            let phonetic = word.phone;
            let raw_groups: Vec<(String, Vec<String>)> = word
                .trs
                .into_iter()
                .filter_map(|tr| tr.tr.into_iter().next())
                .filter_map(|inner| inner.l)
                .filter_map(|CeL { pos, tran }| {
                    tran.map(|tran| (pos.unwrap_or_default(), split_senses(&tran)))
                })
                .collect();
            return entry_from_groups(query.to_string(), phonetic, raw_groups);
        }
    }
    None
}

/// The real network call. Any `Err` — timeout, non-200, parse failure — means
/// the same thing to the caller: fall back to `suggest`; which one it was only
/// matters if `suggest` fails too. `Ok(None)` is different: a clean response
/// that genuinely has neither `ec` nor `ce`, i.e. the word was looked up and
/// not found.
async fn jsonapi_lookup(query: &str) -> Result<Option<DictionaryEntry>, OnlineFailure> {
    let parsed: JsonApiResponse =
        get_reply(crate::ai::http_client().get(JSONAPI_ENDPOINT).query(&[
            ("q", query),
            // Scopes the response to just these two dictionaries. Without it
            // the endpoint returns every dictionary it has (~115KB, ~2.7s);
            // with it, ~1.4KB and ~0.8s for the same query.
            ("dicts", r#"{"count":99,"dicts":[["ec","ce"]]}"#),
        ]))
        .await?;
    Ok(build_entry(query, parsed))
}

fn fallback_entry(query: &str, explain: &str) -> DictionaryEntry {
    let mut summary: String = explain.chars().take(FALLBACK_SUMMARY_CHARS).collect();
    if explain.chars().count() > FALLBACK_SUMMARY_CHARS {
        summary.push('…');
    }
    DictionaryEntry {
        word: query.to_string(),
        phonetic: None,
        groups: Vec::new(),
        fallback_summary: Some(summary),
        source: None,
    }
}

/// Pure and synchronous on purpose: the async command below is a thin
/// wrapper around this, so "parse failure falls back to suggest, and a
/// failure in both surfaces the fallback's own error" can be tested with
/// synthetic outcomes and no network at all.
///
/// - `Ok(Some(entry))` — jsonapi succeeded, used as-is.
/// - `Ok(None)` — jsonapi genuinely found nothing; this is final, no
///   fallback attempt (a real not-found is not what the fallback is for).
/// - `Err(_)` — jsonapi timed out, errored, or failed to parse; `fallback`
///   (already awaited by the caller) decides the outcome. If neither got a
///   usable answer but either got a reply, the connection works, so the
///   failure is Youdao's.
fn merge_lookup_outcome(
    jsonapi_outcome: Result<Option<DictionaryEntry>, OnlineFailure>,
    query: &str,
    fallback: Option<Result<String, AppError>>,
) -> Result<DictionaryEntry, String> {
    match jsonapi_outcome {
        Ok(Some(entry)) => Ok(entry),
        Ok(None) => Err(ERR_NOT_FOUND.to_string()),
        Err(failure) => match fallback {
            Some(Ok(explain)) => Ok(fallback_entry(query, &explain)),
            Some(Err(error)) => {
                let code = error.to_string();
                if code == ERR_UNAVAILABLE && failure == OnlineFailure::Service {
                    Err(ERR_SERVICE.to_string())
                } else {
                    Err(code)
                }
            }
            None => Err(failure.code().to_string()),
        },
    }
}

fn lookup_cache() -> &'static Mutex<HashMap<String, Result<DictionaryEntry, String>>> {
    static CACHE: OnceLock<Mutex<HashMap<String, Result<DictionaryEntry, String>>>> =
        OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Drops every cached lookup. Called when a local dictionary is installed,
/// imported or removed: a word that failed (or came from a dictionary that is
/// gone) must be looked up again, not answered from memory.
pub(crate) fn clear_lookup_cache() {
    if let Ok(mut map) = lookup_cache().lock() {
        map.clear();
    }
}

/// Youdao's half of the lookup: jsonapi first, `suggest` as a fallback when
/// jsonapi is unavailable or unparseable.
async fn online_lookup(query: &str) -> Result<DictionaryEntry, String> {
    let jsonapi_outcome = jsonapi_lookup(query).await;
    let fallback = if jsonapi_outcome.is_err() {
        Some(fetch_explain(query).await)
    } else {
        None
    };
    merge_lookup_outcome(jsonapi_outcome, query, fallback)
}

/// Pure on purpose, like `merge_lookup_outcome`: how the online answer and
/// the local one combine, testable without a network or a dictionary file.
///
/// The online answer wins unless it failed, in which case a local hit answers
/// instead. A failure to reach Youdao, or an error from it, becomes one of the
/// `*_OFFLINE_MISSING` codes when nothing offline could ever have answered —
/// that is what lets the card offer the download instead of saying the word
/// does not exist.
fn combine_with_local(
    online: Result<DictionaryEntry, String>,
    local: Option<DictionaryEntry>,
    offline_dictionary_expected: bool,
) -> Result<DictionaryEntry, String> {
    match (online, local) {
        (Ok(entry), _) => Ok(entry),
        (Err(_), Some(entry)) => Ok(entry),
        (Err(code), None) if code == ERR_UNAVAILABLE && !offline_dictionary_expected => {
            Err(ERR_OFFLINE_MISSING.to_string())
        }
        (Err(code), None) if code == ERR_SERVICE && !offline_dictionary_expected => {
            Err(ERR_SERVICE_OFFLINE_MISSING.to_string())
        }
        (Err(code), None) => Err(code),
    }
}

/// Network and service failures are not cached: the next click after the
/// connection or Youdao comes back should reach it, not replay the outage.
fn is_cacheable(result: &Result<DictionaryEntry, String>) -> bool {
    !matches!(
        result,
        Err(code) if [ERR_UNAVAILABLE, ERR_OFFLINE_MISSING, ERR_SERVICE, ERR_SERVICE_OFFLINE_MISSING]
            .contains(&code.as_str())
    )
}

/// The single-click dictionary layer. By default Youdao answers and the local
/// dictionaries (imported MDict files, then the downloaded ECDICT) only step
/// in when it cannot; with `dictionary_source = local` they are asked first
/// and Youdao only hears about the words they do not have. Cached either way
/// so the same word never triggers a second request in this session —
/// including a not-found, so a word that failed once does not get hammered on
/// every re-click.
#[tauri::command]
pub async fn dictionary_lookup_word(
    word: String,
    db: tauri::State<'_, crate::db::Db>,
) -> AppResult<DictionaryEntry> {
    let query = normalize_query(&word)?;
    let offline = crate::commands::offline_dictionary::LocalLookup::for_db(&db)?;
    // Keyed by the source order too: switching it must not replay answers the
    // other order chose.
    let cache_key = format!(
        "{}:{query}",
        if offline.local_first() {
            "local"
        } else {
            "online"
        }
    );

    if let Some(cached) = lookup_cache()
        .lock()
        .ok()
        .and_then(|map| map.get(&cache_key).cloned())
    {
        return cached.map_err(AppError::Other);
    }

    let result = if offline.local_first() {
        match offline.lookup(&query).await {
            Some(entry) => Ok(entry),
            None => combine_with_local(online_lookup(&query).await, None, offline.expects_ecdict()),
        }
    } else {
        let online = online_lookup(&query).await;
        let local = if online.is_err() {
            offline.lookup(&query).await
        } else {
            None
        };
        combine_with_local(online, local, offline.expects_ecdict())
    };

    if is_cacheable(&result) {
        if let Ok(mut map) = lookup_cache().lock() {
            if map.len() >= MAX_CACHE_ENTRIES {
                map.clear();
            }
            map.insert(cache_key, result.clone());
        }
    }

    result.map_err(AppError::Other)
}

#[cfg(test)]
mod tests {
    use super::*;

    // Every sample below is a real response captured on 2026-07-31.

    #[test]
    fn first_sense_drops_the_part_of_speech_marker() {
        assert_eq!(
            first_sense("n. 多伦多（加拿大城市）"),
            "多伦多（加拿大城市）"
        );
    }

    #[test]
    fn first_sense_takes_the_leading_sense_of_the_first_group() {
        assert_eq!(
            first_sense(
                "v. 羡慕，忌妒；向往，渴望（别人的东西）; n. 妒忌，羡慕；令人羡慕的人（或事物）"
            ),
            "羡慕，忌妒",
        );
        assert_eq!(
            first_sense("n. 银行；储蓄罐；库存，库；河岸；斜坡；云团，雾团"),
            "银行",
        );
    }

    // `recounted` opens with a bare `v．` group that has no sense in it.
    #[test]
    fn first_sense_skips_an_empty_leading_group() {
        assert_eq!(
            first_sense("v．; 1. 详述，叙述：详细地讲述或描述某事。; 2. 重新计算，重新计票：重新计算票数或结果，通..."),
            "详述，叙述",
        );
    }

    #[test]
    fn first_sense_keeps_an_inflection_note() {
        assert_eq!(
            first_sense("v. 使受惊（startle 的过去式和过去分词）; adj. 受惊吓了的"),
            "使受惊（startle 的过去式和过去分词）",
        );
    }

    #[test]
    fn first_sense_of_nothing_is_empty() {
        assert_eq!(first_sense(""), "");
        assert_eq!(first_sense("  ;  ; "), "");
    }

    #[test]
    fn a_local_entry_reads_like_a_suggest_gloss() {
        let entry = DictionaryEntry {
            word: "bank".into(),
            phonetic: None,
            groups: vec![
                DictionaryGroup {
                    pos: "n.".into(),
                    senses: vec!["银行".into(), "堤".into()],
                },
                DictionaryGroup {
                    pos: "[医]".into(),
                    senses: vec!["库".into()],
                },
            ],
            fallback_summary: None,
            source: Some("ECDICT".into()),
        };
        let gloss = gloss_from_entry(&entry);
        assert_eq!(gloss.explain, "n. 银行；堤; 库");
        assert_eq!(gloss.first_sense, "银行");
    }

    #[test]
    fn queries_are_normalized_and_bounded() {
        assert_eq!(normalize_query("  look   up \n").unwrap(), "look up");
        assert!(normalize_query("   ").is_err());
        assert!(normalize_query(&"a".repeat(MAX_QUERY_CHARS + 1)).is_err());
    }

    #[tokio::test]
    #[ignore = "requires network"]
    async fn live_lookup_returns_an_entry() {
        let explain = fetch_explain("recounted").await.unwrap();
        assert!(explain.contains("详述"), "{explain}");
        assert_eq!(first_sense(&explain), "详述，叙述");
    }

    #[tokio::test]
    #[ignore = "requires network"]
    async fn live_lookup_of_a_non_word_reports_not_found() {
        let error = fetch_explain("zxqwvbnm").await.unwrap_err();
        assert_eq!(error.to_string(), ERR_NOT_FOUND);
    }

    // --- Single-click dictionary layer -------------------------------------
    //
    // Every JSON blob below is a real `jsonapi` response captured live on
    // 2026-08-09 (trimmed to just its `ec`/`ce` keys), never a guess at the
    // endpoint's shape. None of these tests touch the network.

    const BANK_EC: &str = r#"{"ec": {"word": [{"usphone": "bæŋk", "ukphone": "bæŋk", "trs": [{"tr": [{"l": {"i": ["n. 银行；储蓄罐；库存，库；河岸；斜坡；云团，雾团；一排，一组；庄家的赌本；（泥）滩，沙洲"]}}]}, {"tr": [{"l": {"i": ["v. 把（钱）存入银行，把……储存入库；与银行有业务往来；（飞机）倾斜飞行；使反弹；（把某物）堆积起来，聚集起来；（用煤等）封炉火"]}}]}, {"tr": [{"l": {"i": ["【名】 （Bank）（英、德、俄）班克，（法、匈）邦克（人名）"]}}]}]}]}}"#;

    const RUN_EC: &str = r#"{"ec": {"word": [{"usphone": "rʌn", "ukphone": "rʌn", "trs": [{"tr": [{"l": {"i": ["v. 跑，奔跑；参加（赛跑），举行（比赛）；跑垒，持球跑动进攻；奔忙，赶快去；管理，经营，使用（车辆）；（使）运转，操作；刊登，播放；（使）行驶；（使）移动，揉擦；闯红灯；（使）流动，流淌；掉色，渗色；变成，变得；达到（一定数量或比率）；（对……）进行（测试或检验）；参加竞选；（连裤袜、长统袜）抽丝，脱线；（使）延伸；（感觉或想法）掠过，迅速传遍；包含（某种词语、内容等）；持续，延续；偷运，走私；印刷；（特征）共有，世代相传（run in）；<美>（物品，行动）花费（某人）（特定数额的钱）"]}}]}, {"tr": [{"l": {"i": ["n. 跑步，赛跑；旅程，航程；一系列（成功或失败）；连续上演（或放映）；尝试，努力；额定产量；抛售（美元、英镑等）；争购，挤兑；滑道，路径；（板球或棒球中的）得分；使用自由，出入自由（the run of）；竞选；普通人，普通事物；饲养场；急奏，走句；顺子；<非正式>腹泻（the runs）；<美>（长统袜或连裤袜的）抽丝；（油漆或类似物刷得过厚引起的）挂流，小溪；（航海）船尾端部"]}}]}, {"tr": [{"l": {"i": ["【名】 （Run）（塞）鲁恩（人名）"]}}]}]}]}}"#;

    // `i` (a mix of plain strings and `{"#text": …}` link objects, for
    // hyperlinked cross-references) is omitted below: `CeL` does not declare
    // that field, and it is not used for anything we display.
    // A single `#` after the raw-string delimiter would prematurely close it
    // at the `"#tran"` key's own `"#`, so these two use a double-hash
    // delimiter instead.
    const YINHANG_CE: &str = r##"{"ce": {"word": [{"trs": [{"tr": [{"l": {"#tran": "银行；储蓄罐；库存，库；河岸；斜坡；云团，雾团；一排，一组；庄家的赌本；（泥）滩，沙洲；把（钱）存入银行，把……储存入库；与银行有业务往来；（飞机）倾斜飞行；使反弹；（把某物）堆积起来，聚集起来；（用煤等）封炉火；【名】 （Bank）（英、德、俄）班克，（法、匈）邦克（人名）；"}}]}, {"tr": [{"l": {"#tran": "银行；"}}]}, {"tr": [{"l": {"#tran": "拒绝贷款；划红线注销；经济歧视；用红线注销；使飞机停止（redline 的现在分词）；"}}]}], "phone": "yín háng"}]}}"##;

    const DA_CE: &str = r##"{"ce": {"word": [{"trs": [{"tr": [{"l": {"pos": "vt.", "#tran": "打，击；撞击，碰撞；击中，命中"}}]}, {"tr": [{"l": {"pos": "vi.", "#tran": "与……作斗争，坚决反对；努力争取，为……而斗争"}}]}, {"tr": [{"l": {"pos": "n.", "#tran": "一打，十二个；大量，许多；十多个"}}]}], "phone": "dá,dǎ"}]}}"##;

    const LOOK_UP_EC: &str = r#"{"ec": {"word": [{"trs": [{"tr": [{"l": {"i": ["改善前景或条件：指在前景或条件方面有所改善。"]}}]}, {"tr": [{"l": {"i": ["查找（信息）：指在参考资料中查找信息。"]}}]}, {"tr": [{"l": {"i": ["拜访：指为了短暂的拜访而寻找某人。"]}}]}]}]}}"#;

    /// Real response for `asdfqwerzz` — no `ec`, no `ce`, only `meta`.
    const NOT_FOUND: &str = r#"{}"#;

    fn parse(json: &str) -> JsonApiResponse {
        serde_json::from_str(json).expect("fixture should parse")
    }

    #[test]
    fn ec_entry_groups_by_embedded_part_of_speech() {
        let entry = build_entry("bank", parse(BANK_EC)).expect("bank should resolve");
        assert_eq!(entry.word, "bank");
        assert_eq!(entry.phonetic.as_deref(), Some("bæŋk"));
        assert_eq!(
            entry.groups.len(),
            2,
            "the 【名】 transliteration group is not one of them"
        );
        assert_eq!(entry.groups[0].pos, "n.");
        assert_eq!(entry.groups[0].senses[0], "银行");
        assert_eq!(entry.groups[1].pos, "v.");
    }

    #[test]
    fn a_name_only_entry_keeps_its_name_group() {
        // `Frankl`-shaped: dropping 【名】 unconditionally would leave a real
        // proper noun with nothing at all to show.
        const NAME_ONLY: &str = r#"{"ec": {"word": [{"trs": [{"tr": [{"l": {"i": ["【名】 （Bank）（英）班克（人名）"]}}]}]}]}}"#;
        let entry = build_entry("Bank", parse(NAME_ONLY)).expect("a name entry still resolves");
        assert_eq!(entry.groups.len(), 1);
        assert_eq!(entry.groups[0].pos, "名");
    }

    #[test]
    fn every_sense_reaches_the_card_untrimmed() {
        // Real `deliver`: Youdao packs all eleven senses into one `v.` group.
        // The backend hands over all eleven — deciding that only some fit is
        // the card's job, and it can now expand to the rest.
        const DELIVER_EC: &str = r#"{"ec": {"word": [{"usphone": "dɪˈlɪvər", "trs": [{"tr": [{"l": {"i": ["v. 投递，运送；履行，兑现；交付，移交；发表，宣布；接生，分娩；解救，拯救；投掷，击打；（法官或法庭）宣布（判决）；拉（选票）；发行，发布（计算机程序）；处理"]}}]}]}]}}"#;
        let entry = build_entry("deliver", parse(DELIVER_EC)).expect("deliver should resolve");
        assert_eq!(entry.groups.len(), 1);
        assert_eq!(entry.groups[0].senses.len(), 11);
        assert_eq!(entry.groups[0].senses[10], "处理");
        assert!(
            entry
                .groups
                .iter()
                .all(|g| g.senses.iter().all(|s| !s.ends_with('…'))),
            "no sense is cut mid-way — a ragged half-empty line is exactly what this avoids",
        );
    }

    #[test]
    fn ec_entry_never_shows_only_the_first_sense() {
        // `first_sense("bank")` would be "银行" (money) alone — exactly the
        // "misleadingly confident" single line this display must not show.
        let entry = build_entry("bank", parse(BANK_EC)).unwrap();
        assert!(entry.groups[0].senses.len() > 1);
    }

    #[test]
    fn a_huge_entry_keeps_all_of_its_senses() {
        // `run` is the worst real case: two groups of ~20-25 senses. All of
        // them cross, because 展开 has to have something to expand to.
        let entry = build_entry("run", parse(RUN_EC)).expect("run should resolve");
        assert_eq!(
            entry.groups.len(),
            2,
            "v. and n.; run's third group is 【名】"
        );
        assert!(
            entry.groups[0].senses.len() > 20,
            "{}",
            entry.groups[0].senses.len()
        );
        assert!(
            entry.groups[1].senses.len() > 15,
            "{}",
            entry.groups[1].senses.len()
        );
        for group in &entry.groups {
            assert!(group.senses.len() <= MAX_SENSES_PER_GROUP);
        }
    }

    #[test]
    fn ce_entry_parses_the_tran_field_and_keeps_pos_when_present() {
        let entry = build_entry("打", parse(DA_CE)).expect("打 should resolve");
        assert_eq!(entry.phonetic.as_deref(), Some("dá,dǎ"));
        assert_eq!(entry.groups.len(), 3);
        assert_eq!(entry.groups[0].pos, "vt.");
        assert_eq!(entry.groups[1].pos, "vi.");
        assert_eq!(entry.groups[2].pos, "n.");
    }

    #[test]
    fn ce_entry_leaves_pos_blank_rather_than_guessing_it() {
        // `银行`'s three `trs` carry no `pos` field at all in the real
        // response — grouping still happens (one group per `trs`), but the
        // label is honestly empty rather than fabricated.
        let entry = build_entry("银行", parse(YINHANG_CE)).expect("银行 should resolve");
        assert_eq!(entry.phonetic.as_deref(), Some("yín háng"));
        assert_eq!(entry.groups.len(), 3);
        assert!(entry.groups.iter().all(|group| group.pos.is_empty()));
        assert_eq!(entry.groups[0].senses[0], "银行");
    }

    #[test]
    fn ec_phrase_entry_has_no_marker_and_no_phonetic() {
        let entry = build_entry("look up", parse(LOOK_UP_EC)).expect("look up should resolve");
        assert_eq!(entry.phonetic, None);
        assert_eq!(entry.groups.len(), 3);
        assert!(entry.groups.iter().all(|group| group.pos.is_empty()));
        assert!(entry.groups[0].senses[0].starts_with("改善前景或条件"));
    }

    #[test]
    fn genuinely_not_found_response_yields_no_entry() {
        assert!(build_entry("asdfqwerzz", parse(NOT_FOUND)).is_none());
    }

    #[test]
    fn split_pos_marker_handles_ascii_bracketed_and_bare_forms() {
        assert_eq!(
            split_pos_marker("n. 银行；储蓄罐"),
            (
                "n.".to_string(),
                vec!["银行".to_string(), "储蓄罐".to_string()]
            ),
        );
        assert_eq!(
            split_pos_marker("【名】 （Bank）（人名）"),
            ("名".to_string(), vec!["（Bank）（人名）".to_string()]),
        );
        assert_eq!(
            split_pos_marker("改善前景或条件：指在前景或条件方面有所改善。"),
            (
                String::new(),
                vec!["改善前景或条件：指在前景或条件方面有所改善。".to_string()]
            ),
        );
    }

    #[test]
    fn fallback_entry_hard_truncates_to_one_line() {
        let long_explain = "n. ".to_string() + &"义".repeat(200);
        let entry = fallback_entry("recounted", &long_explain);
        assert_eq!(entry.word, "recounted");
        assert!(entry.groups.is_empty(), "fallback never carries pos groups");
        let summary = entry.fallback_summary.expect("fallback should summarize");
        assert!(summary.ends_with('…'));
        assert!(summary.chars().count() <= FALLBACK_SUMMARY_CHARS + 1);
    }

    fn sample_entry(source: Option<&str>) -> DictionaryEntry {
        DictionaryEntry {
            word: "bank".to_string(),
            phonetic: None,
            groups: vec![DictionaryGroup {
                pos: "n.".to_string(),
                senses: vec!["银行".to_string()],
            }],
            fallback_summary: None,
            source: source.map(str::to_string),
        }
    }

    #[test]
    fn online_answer_wins_and_local_only_fills_a_failure() {
        let online = combine_with_local(
            Ok(sample_entry(None)),
            Some(sample_entry(Some("ECDICT"))),
            true,
        );
        assert_eq!(online.unwrap().source, None);
        let offline = combine_with_local(
            Err(ERR_UNAVAILABLE.to_string()),
            Some(sample_entry(Some("ECDICT"))),
            true,
        );
        assert_eq!(offline.unwrap().source.as_deref(), Some("ECDICT"));
        let not_found = combine_with_local(
            Err(ERR_NOT_FOUND.to_string()),
            Some(sample_entry(Some("我的词典"))),
            false,
        );
        assert_eq!(not_found.unwrap().source.as_deref(), Some("我的词典"));
    }

    #[test]
    fn no_network_and_no_offline_dictionary_asks_for_the_download() {
        assert_eq!(
            combine_with_local(Err(ERR_UNAVAILABLE.to_string()), None, false).unwrap_err(),
            ERR_OFFLINE_MISSING
        );
        // Installed or already queued: nothing to offer, the plain failure stands.
        assert_eq!(
            combine_with_local(Err(ERR_UNAVAILABLE.to_string()), None, true).unwrap_err(),
            ERR_UNAVAILABLE
        );
        // Youdao answered "no such word": a download would not change that.
        assert_eq!(
            combine_with_local(Err(ERR_NOT_FOUND.to_string()), None, false).unwrap_err(),
            ERR_NOT_FOUND
        );
    }

    /// Youdao answering with an error is offered the download too, under a code
    /// that keeps saying the connection works.
    #[test]
    fn a_youdao_error_offers_the_download_without_blaming_the_network() {
        assert_eq!(
            combine_with_local(Err(ERR_SERVICE.to_string()), None, false).unwrap_err(),
            ERR_SERVICE_OFFLINE_MISSING
        );
        assert_eq!(
            combine_with_local(Err(ERR_SERVICE.to_string()), None, true).unwrap_err(),
            ERR_SERVICE
        );
        let local = combine_with_local(
            Err(ERR_SERVICE.to_string()),
            Some(sample_entry(Some("ECDICT"))),
            true,
        );
        assert_eq!(local.unwrap().source.as_deref(), Some("ECDICT"));
    }

    #[test]
    fn network_failures_are_never_cached() {
        assert!(is_cacheable(&Ok(sample_entry(None))));
        assert!(is_cacheable(&Err(ERR_NOT_FOUND.to_string())));
        assert!(!is_cacheable(&Err(ERR_UNAVAILABLE.to_string())));
        assert!(!is_cacheable(&Err(ERR_OFFLINE_MISSING.to_string())));
        assert!(!is_cacheable(&Err(ERR_SERVICE.to_string())));
        assert!(!is_cacheable(&Err(ERR_SERVICE_OFFLINE_MISSING.to_string())));
    }

    #[test]
    fn merge_prefers_jsonapi_and_ignores_fallback_on_success() {
        let entry = DictionaryEntry {
            word: "bank".to_string(),
            phonetic: Some("bæŋk".to_string()),
            groups: vec![DictionaryGroup {
                pos: "n.".to_string(),
                senses: vec!["银行".to_string()],
            }],
            fallback_summary: None,
            source: None,
        };
        let result = merge_lookup_outcome(Ok(Some(entry.clone())), "bank", None);
        assert_eq!(result.unwrap().word, entry.word);
    }

    #[test]
    fn merge_treats_a_genuine_not_found_as_final_and_never_falls_back() {
        // A fallback is deliberately supplied here to prove it is ignored:
        // jsonapi succeeding with "no entry" is not a fallback trigger.
        let result = merge_lookup_outcome(
            Ok(None),
            "asdfqwerzz",
            Some(Ok("some suggest gloss".to_string())),
        );
        assert_eq!(result.unwrap_err(), ERR_NOT_FOUND);
    }

    #[test]
    fn merge_falls_back_to_suggest_on_jsonapi_parse_failure() {
        let result = merge_lookup_outcome(
            Err(OnlineFailure::Service),
            "recounted",
            Some(Ok("详述，叙述".to_string())),
        );
        let entry = result.expect("fallback success should still resolve");
        assert_eq!(entry.word, "recounted");
        assert!(entry.groups.is_empty());
        assert_eq!(entry.fallback_summary.as_deref(), Some("详述，叙述"));
    }

    #[test]
    fn merge_surfaces_the_fallbacks_own_error_when_both_fail() {
        let result = merge_lookup_outcome(
            Err(OnlineFailure::Unreachable),
            "zxqwvbnm",
            Some(Err(AppError::Other(ERR_NOT_FOUND.to_string()))),
        );
        assert_eq!(result.unwrap_err(), ERR_NOT_FOUND);
    }

    #[test]
    fn merge_without_a_fallback_attempt_reports_the_jsonapi_failure() {
        let result = merge_lookup_outcome(Err(OnlineFailure::Unreachable), "bank", None);
        assert_eq!(result.unwrap_err(), ERR_UNAVAILABLE);
        let result = merge_lookup_outcome(Err(OnlineFailure::Service), "bank", None);
        assert_eq!(result.unwrap_err(), ERR_SERVICE);
    }

    /// A reply from either endpoint proves the connection works, so the pair
    /// only reports "unreachable" when neither got one.
    #[test]
    fn merge_reports_unreachable_only_when_neither_endpoint_replied() {
        let unavailable = || Some(Err(AppError::Other(ERR_UNAVAILABLE.to_string())));
        let service = || Some(Err(AppError::Other(ERR_SERVICE.to_string())));
        assert_eq!(
            merge_lookup_outcome(Err(OnlineFailure::Unreachable), "bank", unavailable())
                .unwrap_err(),
            ERR_UNAVAILABLE
        );
        assert_eq!(
            merge_lookup_outcome(Err(OnlineFailure::Service), "bank", unavailable()).unwrap_err(),
            ERR_SERVICE
        );
        assert_eq!(
            merge_lookup_outcome(Err(OnlineFailure::Unreachable), "bank", service()).unwrap_err(),
            ERR_SERVICE
        );
    }

    /// Answers the first request with `reply` exactly as written, then hangs
    /// up. Returns the address to ask.
    fn serve_once(reply: &'static str) -> String {
        use std::io::{BufRead, BufReader, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let address = format!("http://{}/suggest", listener.local_addr().expect("address"));
        std::thread::spawn(move || {
            let (stream, _) = listener.accept().expect("accept");
            let mut reader = BufReader::new(stream);
            let mut line = String::new();
            loop {
                line.clear();
                if reader.read_line(&mut line).unwrap_or(0) == 0 || line == "\r\n" {
                    break;
                }
            }
            let _ = reader.into_inner().write_all(reply.as_bytes());
        });
        address
    }

    async fn ask(address: &str) -> Result<SuggestResponse, OnlineFailure> {
        // A client of its own: the shared one keeps pooled connections that
        // belong to whichever test runtime opened them.
        get_reply(reqwest::Client::new().get(address)).await
    }

    #[tokio::test]
    async fn a_request_that_cannot_be_sent_is_unreachable() {
        let closed = {
            let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
            format!("http://{}/suggest", listener.local_addr().expect("address"))
        };
        assert_eq!(ask(&closed).await.err(), Some(OnlineFailure::Unreachable));
        assert_eq!(OnlineFailure::Unreachable.code(), ERR_UNAVAILABLE);
    }

    #[tokio::test]
    async fn an_error_status_from_youdao_is_a_service_failure() {
        for reply in [
            "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            "HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            "HTTP/1.1 429 Too Many Requests\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        ] {
            assert_eq!(
                ask(&serve_once(reply)).await.err(),
                Some(OnlineFailure::Service),
                "{reply}"
            );
        }
        assert_eq!(OnlineFailure::Service.code(), ERR_SERVICE);
    }

    #[tokio::test]
    async fn a_reply_that_is_not_the_expected_json_is_a_service_failure() {
        let page = "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: 17\r\nConnection: close\r\n\r\n<html>nope</html>";
        assert_eq!(
            ask(&serve_once(page)).await.err(),
            Some(OnlineFailure::Service)
        );
    }

    #[tokio::test]
    async fn a_reply_cut_off_part_way_is_unreachable() {
        let cut = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 400\r\nConnection: close\r\n\r\n{\"result\":";
        assert_eq!(
            ask(&serve_once(cut)).await.err(),
            Some(OnlineFailure::Unreachable)
        );
    }

    #[tokio::test]
    async fn a_good_reply_parses() {
        let good = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 65\r\nConnection: close\r\n\r\n{\"result\":{\"code\":200},\"data\":{\"entries\":[{\"explain\":\"n. 银\"}]}}";
        let parsed = ask(&serve_once(good)).await.expect("parses");
        assert_eq!(parsed.result.code, 200);
    }

    #[tokio::test]
    #[ignore = "requires network"]
    async fn live_jsonapi_lookup_resolves_bank() {
        let entry = jsonapi_lookup("bank")
            .await
            .unwrap()
            .expect("bank should resolve");
        assert_eq!(entry.phonetic.as_deref(), Some("bæŋk"));
        assert!(!entry.groups.is_empty());
    }

    #[tokio::test]
    #[ignore = "requires network"]
    async fn live_jsonapi_lookup_of_a_non_word_is_a_genuine_not_found() {
        let outcome = jsonapi_lookup("asdfqwerzz").await.unwrap();
        assert!(outcome.is_none());
    }
}
