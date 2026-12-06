//! How many requests each AI service gets at once, learned from how it answers.
//!
//! One throttle per service — address, key (or OAuth account) and model, the
//! unit providers actually count against — shared by every feature that uses
//! it, because the provider counts them together. It starts at
//! [`START_LIMIT`], adds [`GROW_STEP`] after a run of successes that really
//! used the room it had, and up to [`MAX_LIMIT`]. A real rate limit halves it
//! and pauses background work on that service, for the provider's
//! `retry-after` when it gives one and a jittered doubling backoff when it
//! does not. An overload (5xx, 529) takes a quarter off.
//!
//! Requests someone is waiting for go first: background work leaves one slot
//! free and ignores no pause; a foreground request never waits out a pause
//! (the route's failover handles that), it only waits for a free slot.
//!
//! What a service turned out to take is remembered on this device
//! (`ai_rate_limits`, never synced: another device has another network) and
//! forgotten after a day without a limit, so a service that was busy once is
//! tried at full speed again.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use rusqlite::{params, OptionalExtension};
use sha2::{Digest, Sha256};
use tokio::sync::{watch, Notify};
use tokio::time::Instant;

use crate::db::Db;
use crate::error::{AppError, AppResult};

pub(crate) const START_LIMIT: usize = 20;
pub(crate) const MAX_LIMIT: usize = 64;
/// All services together. A safety net for many configured services, not a
/// limit anyone should meet.
const GLOBAL_LIMIT: usize = 128;
const GROW_AFTER: u32 = 20;
const GROW_STEP: usize = 2;
const BACKOFF_START: Duration = Duration::from_secs(2);
const BACKOFF_MAX: Duration = Duration::from_secs(60);
/// At one request at a time, this many limits in a row with no `retry-after`
/// is not a service that is busy but an allowance that is spent: Anthropic's
/// spend limit answers exactly like that.
const STILL_BUSY_STREAK: u32 = 5;
/// The longest one background request keeps waiting on limits before it is
/// reported as "still busy" (DeepSeek's own queue gives up after ten minutes).
pub(crate) const BACKGROUND_WAIT_BUDGET: Duration = Duration::from_secs(10 * 60);
/// A foreground request waits in place only for a limit this short; anything
/// longer is the route's to handle by trying the next service.
pub(crate) const FOREGROUND_WAIT_MAX: Duration = Duration::from_secs(3);
/// Remaining allowance below this share of the limit stops growth.
const HEADROOM_FLOOR: f64 = 0.10;
/// Overloads cut the limit only once they make up this share of recent
/// answers (a decaying average weighted [`SHARE_WEIGHT`] per answer): three
/// in a row from quiet, but not one in ten scattered among successes.
const OVERLOAD_SHARE: f64 = 0.25;
const SHARE_WEIGHT: f64 = 0.1;
const FORGET_AFTER: Duration = Duration::from_secs(24 * 60 * 60);

/// What a limit tells the caller to do next.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Verdict {
    /// Wait out the pause and send again.
    Retry,
    /// The service keeps refusing even one request at a time.
    StillBusy,
}

#[derive(Debug)]
struct State {
    limit: usize,
    in_flight: usize,
    background_in_flight: usize,
    foreground_waiting: usize,
    paused_until: Option<Instant>,
    backoff: Duration,
    successes: u32,
    /// The service had every slot it was allowed busy at least once since
    /// the last change: growth is only earned by using the room there is.
    saturated: bool,
    /// Something said the service is near its ceiling (remaining-allowance
    /// headers, or a request that sat in the provider's queue).
    near_ceiling: bool,
    no_hint_streak: u32,
    /// Recent share of answers that were overloads (5xx, 529), decaying.
    /// An odd server error among good answers is not overload; a run of them is.
    overload_share: f64,
    /// Requests that started before this saw the old limit; their failures
    /// are the same burst and must not cut it again.
    changed_at: Instant,
    limited_at: Option<Instant>,
}

impl State {
    fn new(limit: usize, now: Instant) -> Self {
        Self {
            limit: limit.clamp(1, MAX_LIMIT),
            in_flight: 0,
            background_in_flight: 0,
            foreground_waiting: 0,
            paused_until: None,
            backoff: BACKOFF_START,
            successes: 0,
            saturated: false,
            near_ceiling: false,
            no_hint_streak: 0,
            overload_share: 0.0,
            changed_at: now,
            limited_at: None,
        }
    }

    /// A limit read back from `ai_rate_limits`, learned `age` ago. A low one
    /// still goes back to the default a day after it was learned.
    fn restored(limit: usize, age: Duration, now: Instant) -> Self {
        let mut state = Self::new(limit, now);
        if state.limit < START_LIMIT {
            state.limited_at = Some(now.checked_sub(age).unwrap_or(now));
        }
        state
    }

    fn background_allowance(&self) -> usize {
        if self.limit < 4 {
            1
        } else {
            self.limit - 1
        }
    }

    fn may_start(&self, background: bool, now: Instant) -> bool {
        if self.in_flight >= self.limit {
            return false;
        }
        if !background {
            return true;
        }
        self.foreground_waiting == 0
            && self.background_in_flight < self.background_allowance()
            && self.paused_until.is_none_or(|until| until <= now)
    }

    fn start(&mut self, background: bool) {
        self.in_flight += 1;
        if background {
            self.background_in_flight += 1;
        }
        let full = if background {
            self.background_allowance()
        } else {
            self.limit
        };
        if self.in_flight >= full.min(self.limit) {
            self.saturated = true;
        }
    }

    fn finish(&mut self, background: bool) {
        self.in_flight = self.in_flight.saturating_sub(1);
        if background {
            self.background_in_flight = self.background_in_flight.saturating_sub(1);
        }
    }

    /// Whether the limit changed.
    fn succeeded(&mut self, now: Instant) -> bool {
        self.overload_share *= 1.0 - SHARE_WEIGHT;
        self.no_hint_streak = 0;
        self.backoff = BACKOFF_START;
        self.successes += 1;
        if self.successes < GROW_AFTER {
            return false;
        }
        let grow = self.saturated && !self.near_ceiling && self.limit < MAX_LIMIT;
        self.successes = 0;
        self.saturated = false;
        self.near_ceiling = false;
        if grow {
            self.limit = (self.limit + GROW_STEP).min(MAX_LIMIT);
            self.changed_at = now;
        }
        grow
    }

    fn pause(&mut self, now: Instant, retry_after: Option<Duration>) {
        let wait = match retry_after {
            Some(wait) => wait,
            None => {
                let wait = jitter(self.backoff);
                self.backoff = (self.backoff * 2).min(BACKOFF_MAX);
                wait
            }
        };
        let until = now + wait;
        if self.paused_until.is_none_or(|current| current < until) {
            self.paused_until = Some(until);
        }
    }

    fn cut(&mut self, started: Instant, now: Instant, next: usize) -> bool {
        self.successes = 0;
        self.saturated = false;
        if started < self.changed_at || next >= self.limit {
            return false;
        }
        self.limit = next.max(1);
        self.changed_at = now;
        true
    }

    /// Returns the verdict and whether the limit changed.
    fn rate_limited(
        &mut self,
        started: Instant,
        now: Instant,
        retry_after: Option<Duration>,
    ) -> (Verdict, bool) {
        let at_floor = self.limit == 1;
        self.limited_at = Some(now);
        let changed = self.cut(started, now, self.limit / 2);
        self.pause(now, retry_after);
        if at_floor && retry_after.is_none() {
            self.no_hint_streak += 1;
        } else {
            self.no_hint_streak = 0;
        }
        let verdict = if self.no_hint_streak >= STILL_BUSY_STREAK {
            Verdict::StillBusy
        } else {
            Verdict::Retry
        };
        (verdict, changed)
    }

    fn overloaded(
        &mut self,
        started: Instant,
        now: Instant,
        retry_after: Option<Duration>,
    ) -> bool {
        self.overload_share = self.overload_share * (1.0 - SHARE_WEIGHT) + SHARE_WEIGHT;
        if self.overload_share < OVERLOAD_SHARE {
            return false;
        }
        self.limited_at = Some(now);
        let changed = self.cut(started, now, self.limit - self.limit / 4);
        self.pause(now, retry_after);
        changed
    }

    /// A day without a limit: start over from the default.
    fn forget_if_stale(&mut self, now: Instant) -> bool {
        let stale = self
            .limited_at
            .is_some_and(|at| now.duration_since(at) >= FORGET_AFTER);
        if stale && self.limit < START_LIMIT {
            self.limit = START_LIMIT;
            self.limited_at = None;
            self.changed_at = now;
            return true;
        }
        false
    }
}

fn jitter(wait: Duration) -> Duration {
    let millis = wait.as_millis() as u64;
    Duration::from_millis(millis / 2 + rand::random_range(0..=millis / 2))
}

#[derive(Default)]
struct Inner {
    services: HashMap<String, State>,
    /// Requests in flight on every service together.
    total: usize,
}

/// One lock for all of it. Nothing that can block — the database, a drop
/// that locks again — happens while it is held.
struct Throttles {
    inner: Mutex<Inner>,
    changed: Notify,
}

fn throttles() -> &'static Throttles {
    static THROTTLES: OnceLock<Throttles> = OnceLock::new();
    THROTTLES.get_or_init(|| Throttles {
        inner: Mutex::new(Inner::default()),
        changed: Notify::new(),
    })
}

/// The throttle key for one service. Hashed, so the stored row names no key.
pub(crate) fn service_key(address: &str, identity: &str, model: &str) -> String {
    let digest = Sha256::digest(format!("{address}\n{identity}\n{model}").as_bytes());
    digest[..16]
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn remembered(db: &Db, key: &str) -> Option<(usize, Duration)> {
    let (limit, updated_at): (i64, i64) = db
        .reader()
        .query_row(
            "SELECT max_parallel, updated_at FROM ai_rate_limits WHERE service_key = ?1",
            params![key],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .ok()
        .flatten()?;
    let age = crate::time::now_ms() - updated_at;
    (age >= 0 && (age as u128) < FORGET_AFTER.as_millis())
        .then(|| (limit.max(1) as usize, Duration::from_millis(age as u64)))
}

fn remember(db: Option<&Db>, key: &str, limit: usize) {
    let Some(db) = db else {
        return;
    };
    let Ok(conn) = db.conn.lock() else {
        return;
    };
    let _ = conn.execute(
        "INSERT INTO ai_rate_limits (service_key, max_parallel, updated_at) VALUES (?1, ?2, ?3)
         ON CONFLICT(service_key) DO UPDATE SET max_parallel = excluded.max_parallel, updated_at = excluded.updated_at",
        params![key, limit as i64, crate::time::now_ms()],
    );
}

/// A slot on one service. Dropping it frees the slot; report how the request
/// went first so the throttle can learn from it.
pub(crate) struct Permit {
    key: String,
    background: bool,
    started: Instant,
    db: Option<Db>,
}

impl Permit {
    fn with_state<T>(&self, apply: impl FnOnce(&mut State, Instant) -> T) -> Option<T> {
        let mut inner = throttles().inner.lock().ok()?;
        let state = inner.services.get_mut(&self.key)?;
        Some(apply(state, Instant::now()))
    }

    fn limit(&self) -> usize {
        self.with_state(|state, _| state.limit)
            .unwrap_or(START_LIMIT)
    }

    pub(crate) fn succeeded(&self) {
        if self.with_state(|state, now| state.succeeded(now)) == Some(true) {
            remember(self.db.as_ref(), &self.key, self.limit());
        }
    }

    pub(crate) fn rate_limited(&self, retry_after: Option<Duration>) -> Verdict {
        let started = self.started;
        let (verdict, changed) = self
            .with_state(|state, now| state.rate_limited(started, now, retry_after))
            .unwrap_or((Verdict::Retry, false));
        if changed {
            let limit = self.limit();
            log::info!("ai throttle: limited, now {limit} at once");
            remember(self.db.as_ref(), &self.key, limit);
        }
        verdict
    }

    pub(crate) fn overloaded(&self, retry_after: Option<Duration>) {
        let started = self.started;
        if self.with_state(|state, now| state.overloaded(started, now, retry_after)) == Some(true) {
            remember(self.db.as_ref(), &self.key, self.limit());
        }
    }

    /// The service is close to its ceiling: do not grow for now.
    pub(crate) fn near_ceiling(&self) {
        self.with_state(|state, _| state.near_ceiling = true);
    }
}

impl Drop for Permit {
    fn drop(&mut self) {
        if let Ok(mut inner) = throttles().inner.lock() {
            inner.total = inner.total.saturating_sub(1);
            if let Some(state) = inner.services.get_mut(&self.key) {
                state.finish(self.background);
            }
        }
        throttles().changed.notify_waiters();
    }
}

/// A reader's request counted as waiting on `key`, so background work holds
/// back. Dropped (never while the throttle lock is held) when it gives up.
struct ForegroundWaiting<'a>(&'a str);

impl Drop for ForegroundWaiting<'_> {
    fn drop(&mut self) {
        if let Ok(mut inner) = throttles().inner.lock() {
            if let Some(state) = inner.services.get_mut(self.0) {
                state.foreground_waiting = state.foreground_waiting.saturating_sub(1);
            }
        }
        throttles().changed.notify_waiters();
    }
}

async fn cancelled(cancel: &mut watch::Receiver<bool>) {
    if *cancel.borrow() {
        return;
    }
    if cancel.changed().await.is_err() {
        std::future::pending::<()>().await;
    }
}

/// Wait for a slot on `key`. Background requests also wait out a pause.
pub(crate) async fn acquire(
    db: Option<&Db>,
    key: &str,
    background: bool,
    cancel: &mut watch::Receiver<bool>,
) -> AppResult<Permit> {
    let throttles = throttles();
    let mut waiting = None;
    loop {
        let notified = throttles.changed.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        let now = Instant::now();
        // Read outside the lock: the database may be busy with a long write.
        let known = throttles
            .inner
            .lock()
            .map_err(|error| AppError::Other(error.to_string()))?
            .services
            .contains_key(key);
        let restored = if known {
            None
        } else {
            db.and_then(|db| remembered(db, key))
        };
        let mut wake_at = None;
        let mut forgotten = None;
        let mut counted_waiting = false;
        let granted = {
            let mut guard = throttles
                .inner
                .lock()
                .map_err(|error| AppError::Other(error.to_string()))?;
            let inner = &mut *guard;
            let state = inner
                .services
                .entry(key.to_string())
                .or_insert_with(|| match restored {
                    Some((limit, age)) => State::restored(limit, age, now),
                    None => State::new(START_LIMIT, now),
                });
            if state.forget_if_stale(now) {
                forgotten = Some(state.limit);
            }
            if inner.total < GLOBAL_LIMIT && state.may_start(background, now) {
                inner.total += 1;
                state.start(background);
                if waiting.is_some() {
                    state.foreground_waiting = state.foreground_waiting.saturating_sub(1);
                }
                true
            } else {
                if !background && waiting.is_none() {
                    state.foreground_waiting += 1;
                    counted_waiting = true;
                }
                if background {
                    wake_at = state.paused_until.filter(|until| *until > now);
                }
                false
            }
        };
        if let Some(limit) = forgotten {
            remember(db, key, limit);
        }
        if granted {
            // Its count was taken back above, under the lock.
            std::mem::forget(waiting.take());
            return Ok(Permit {
                key: key.to_string(),
                background,
                started: now,
                db: db.cloned(),
            });
        }
        if counted_waiting {
            waiting = Some(ForegroundWaiting(key));
        }
        let pause = async {
            match wake_at {
                Some(until) => tokio::time::sleep_until(until).await,
                None => std::future::pending().await,
            }
        };
        tokio::select! {
            _ = &mut notified => {}
            _ = pause => {}
            _ = cancelled(cancel) => {
                return Err(AppError::Other("AI_REQUEST_CANCELLED".to_string()));
            }
        }
    }
}

/// Reads the remaining-allowance headers OpenAI (`x-ratelimit-*`) and
/// Anthropic (`anthropic-ratelimit-*`) send, and notes on the current
/// request when any of them is nearly spent. Relays often drop them, and then
/// this does nothing.
pub(crate) fn observe_headers(headers: &reqwest::header::HeaderMap) {
    let number = |name: &str| {
        headers
            .get(name)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.trim().parse::<f64>().ok())
    };
    let pairs = [
        (
            "x-ratelimit-remaining-requests",
            "x-ratelimit-limit-requests",
        ),
        ("x-ratelimit-remaining-tokens", "x-ratelimit-limit-tokens"),
        (
            "anthropic-ratelimit-requests-remaining",
            "anthropic-ratelimit-requests-limit",
        ),
        (
            "anthropic-ratelimit-tokens-remaining",
            "anthropic-ratelimit-tokens-limit",
        ),
    ];
    let low = pairs.iter().any(|(remaining, limit)| {
        matches!((number(remaining), number(limit)), (Some(remaining), Some(limit)) if limit > 0.0 && remaining < limit * HEADROOM_FLOOR)
    });
    if low {
        let _ = NEAR_CEILING.try_with(|flag| flag.set(true));
    }
}

tokio::task_local! {
    static NEAR_CEILING: std::cell::Cell<bool>;
}

/// Run one request, and say whether its response headers reported the
/// service as nearly out of allowance.
pub(crate) async fn watching_headers<F: std::future::Future>(request: F) -> (F::Output, bool) {
    NEAR_CEILING
        .scope(std::cell::Cell::new(false), async move {
            let output = request.await;
            (output, NEAR_CEILING.with(|flag| flag.get()))
        })
        .await
}

/// How long the 自动分析 page keeps saying background work on a model slowed
/// down after it last waited for its provider (R3): long enough to be read,
/// and gone soon after the service stops refusing.
const SLOWED_SHOWN_FOR_MS: i64 = 3 * 60 * 1000;

/// When background work on each model last waited out a limit, in ms since the
/// epoch. In memory only: after a restart there is nothing to say yet.
fn slowed_models() -> &'static Mutex<HashMap<String, i64>> {
    static SLOWED: OnceLock<Mutex<HashMap<String, i64>>> = OnceLock::new();
    SLOWED.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Background work on `profile_id` waits because its provider said it was too
/// busy, and carries on after the pause (R3).
pub(crate) fn note_slowed(profile_id: &str, at_ms: i64) {
    if let Ok(mut slowed) = slowed_models().lock() {
        slowed.insert(profile_id.to_string(), at_ms);
    }
}

/// When background work on `profile_id` last slowed down, while that is recent
/// enough to say so; `None` once it has run a while without waiting.
pub(crate) fn slowed_at(profile_id: &str, now_ms: i64) -> Option<i64> {
    let mut slowed = slowed_models().lock().ok()?;
    let at = *slowed.get(profile_id)?;
    if now_ms.saturating_sub(at) < SLOWED_SHOWN_FOR_MS {
        return Some(at);
    }
    slowed.remove(profile_id);
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(state: &State) -> Instant {
        state.changed_at + Duration::from_millis(1)
    }

    #[test]
    fn grows_by_two_only_after_twenty_saturated_successes_and_stops_at_64() {
        let now = Instant::now();
        let mut state = State::new(START_LIMIT, now);
        for _ in 0..GROW_AFTER {
            state.succeeded(now);
        }
        assert_eq!(state.limit, 20, "never full, so no growth");
        for _ in 0..20 {
            state.start(false);
        }
        for _ in 0..GROW_AFTER {
            state.succeeded(now);
        }
        assert_eq!(state.limit, 22);
        let mut state = State::new(63, now);
        state.saturated = true;
        for _ in 0..GROW_AFTER {
            state.succeeded(now);
        }
        assert_eq!(state.limit, MAX_LIMIT);
        state.saturated = true;
        for _ in 0..GROW_AFTER {
            state.succeeded(now);
        }
        assert_eq!(state.limit, MAX_LIMIT);
    }

    #[test]
    fn near_ceiling_blocks_growth_for_one_round() {
        let now = Instant::now();
        let mut state = State::new(START_LIMIT, now);
        state.saturated = true;
        state.near_ceiling = true;
        for _ in 0..GROW_AFTER {
            state.succeeded(now);
        }
        assert_eq!(state.limit, 20);
    }

    #[test]
    fn a_limit_halves_once_per_burst_and_never_below_one() {
        let start = Instant::now();
        let mut state = State::new(START_LIMIT, start);
        let later = at(&state);
        let (_, changed) = state.rate_limited(later, later, Some(Duration::from_secs(1)));
        assert!(changed);
        assert_eq!(state.limit, 10);
        // Another request from the same burst (started before the cut).
        let (_, changed) = state.rate_limited(start, at(&state), Some(Duration::from_secs(1)));
        assert!(!changed);
        assert_eq!(state.limit, 10);
        for _ in 0..10 {
            let now = at(&state);
            state.rate_limited(now, now, Some(Duration::from_secs(1)));
        }
        assert_eq!(state.limit, 1);
    }

    #[test]
    fn a_run_of_overloads_takes_a_quarter_but_a_scattered_one_does_not() {
        let now = Instant::now();
        let mut state = State::new(START_LIMIT, now);
        for _ in 0..30 {
            let later = at(&state);
            state.overloaded(later, later, None);
            for _ in 0..9 {
                state.succeeded(later);
            }
        }
        assert_eq!(state.limit, START_LIMIT, "one in ten is noise");
        assert_eq!(state.paused_until, None);

        let mut state = State::new(START_LIMIT, now);
        let mut cut_after = 0;
        while state.limit == START_LIMIT {
            let later = at(&state);
            state.overloaded(later, later, None);
            cut_after += 1;
        }
        assert_eq!(cut_after, 3);
        assert_eq!(state.limit, 15);
        assert!(state.paused_until.is_some());
    }

    #[test]
    fn retry_after_sets_the_pause_and_its_absence_backs_off_with_jitter() {
        let now = Instant::now();
        let mut state = State::new(START_LIMIT, now);
        state.rate_limited(now, now, Some(Duration::from_secs(7)));
        assert_eq!(state.paused_until, Some(now + Duration::from_secs(7)));

        let mut state = State::new(START_LIMIT, now);
        let mut waits = Vec::new();
        for _ in 0..8 {
            state.paused_until = None;
            state.rate_limited(now, now, None);
            waits.push(state.paused_until.unwrap() - now);
        }
        assert!(waits[0] >= Duration::from_secs(1) && waits[0] <= Duration::from_secs(2));
        assert!(waits[1] >= Duration::from_secs(2) && waits[1] <= Duration::from_secs(4));
        assert!(waits.iter().all(|wait| *wait <= BACKOFF_MAX));
        assert!(waits[7] >= BACKOFF_MAX / 2);
        state.succeeded(now);
        assert_eq!(state.backoff, BACKOFF_START);
    }

    #[test]
    fn five_hintless_limits_at_one_mean_still_busy() {
        let now = Instant::now();
        let mut state = State::new(1, now);
        for round in 1..=STILL_BUSY_STREAK {
            let (verdict, _) = state.rate_limited(now, now, None);
            assert_eq!(
                verdict == Verdict::StillBusy,
                round == STILL_BUSY_STREAK,
                "round {round}"
            );
        }
        // A retry-after breaks the streak: the service is pacing, not refusing.
        let mut state = State::new(1, now);
        for _ in 0..10 {
            state.rate_limited(now, now, Some(Duration::from_secs(1)));
        }
        assert_eq!(state.rate_limited(now, now, None).0, Verdict::Retry);
    }

    #[test]
    fn background_leaves_a_slot_and_waits_out_pauses_foreground_does_not() {
        let now = Instant::now();
        let mut state = State::new(4, now);
        for _ in 0..3 {
            assert!(state.may_start(true, now));
            state.start(true);
        }
        assert!(!state.may_start(true, now), "one slot stays for the reader");
        assert!(state.may_start(false, now));
        state.start(false);
        assert!(!state.may_start(false, now), "the limit holds for everyone");

        let mut state = State::new(2, now);
        assert_eq!(state.background_allowance(), 1);
        state.paused_until = Some(now + Duration::from_secs(5));
        assert!(!state.may_start(true, now));
        assert!(state.may_start(false, now));
        state.foreground_waiting = 1;
        state.paused_until = None;
        assert!(!state.may_start(true, now), "a waiting reader goes first");
    }

    #[test]
    fn a_learned_limit_is_forgotten_after_a_day() {
        let now = Instant::now();
        let mut state = State::new(START_LIMIT, now);
        state.rate_limited(at(&state), at(&state), None);
        assert_eq!(state.limit, 10);
        assert!(!state.forget_if_stale(now + Duration::from_secs(60)));
        assert!(state.forget_if_stale(now + FORGET_AFTER + Duration::from_secs(1)));
        assert_eq!(state.limit, START_LIMIT);
    }

    #[test]
    fn stored_limits_round_trip_and_expire() {
        let directory = tempfile::TempDir::new().unwrap();
        let db = Db::init(directory.path()).unwrap();
        assert_eq!(remembered(&db, "k"), None);
        remember(Some(&db), "k", 6);
        assert_eq!(remembered(&db, "k").map(|(limit, _)| limit), Some(6));
        db.conn
            .lock()
            .unwrap()
            .execute(
                "UPDATE ai_rate_limits SET updated_at = updated_at - ?1",
                params![FORGET_AFTER.as_millis() as i64 + 1],
            )
            .unwrap();
        assert_eq!(remembered(&db, "k"), None);
    }

    #[test]
    fn background_that_waited_says_so_for_three_minutes() {
        let id = "slowed-test-model";
        assert_eq!(slowed_at(id, 1_000), None);
        note_slowed(id, 1_000);
        assert_eq!(slowed_at(id, 1_000 + 60_000), Some(1_000));
        note_slowed(id, 120_000);
        assert_eq!(slowed_at(id, 120_000 + SLOWED_SHOWN_FOR_MS - 1), Some(120_000));
        assert_eq!(slowed_at(id, 120_000 + SLOWED_SHOWN_FOR_MS), None);
        assert_eq!(slowed_at(id, 120_000 + 1), None, "an expired note is forgotten");
        assert_eq!(slowed_at("another-model", 1_000), None);
    }

    #[test]
    fn service_key_names_no_secret() {
        let key = service_key("https://api.example.com", "sk-secret", "m");
        assert!(!key.contains("secret"));
        assert_ne!(key, service_key("https://api.example.com", "sk-other", "m"));
        assert_ne!(
            key,
            service_key("https://api.example.com", "sk-secret", "m2")
        );
    }

    #[tokio::test]
    async fn cancel_while_waiting_frees_everything() {
        let key = service_key("test://cancel", "k", "m");
        let (_sender, mut never) = watch::channel(false);
        let mut held = Vec::new();
        for _ in 0..START_LIMIT {
            held.push(acquire(None, &key, false, &mut never).await.unwrap());
        }
        let (sender, mut cancel) = watch::channel(false);
        let waiter = tokio::spawn({
            let key = key.clone();
            async move { acquire(None, &key, false, &mut cancel).await.map(|_| ()) }
        });
        tokio::time::sleep(Duration::from_millis(20)).await;
        sender.send(true).unwrap();
        assert!(waiter.await.unwrap().is_err());
        drop(held);
        let inner = throttles().inner.lock().unwrap();
        let state = inner.services.get(&key).unwrap();
        assert_eq!(state.in_flight, 0);
        assert_eq!(state.foreground_waiting, 0);
    }

    /// A reader who queued for the last slot gets it when one frees, and the
    /// throttle stays usable afterwards (the waiting mark used to be dropped
    /// while the lock was held, which locked every AI request for good).
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_queued_reader_gets_the_freed_slot_and_nothing_locks_up() {
        let key = service_key("test://queued", "k", "m");
        let (_sender, mut never) = watch::channel(false);
        let mut held = Vec::new();
        for _ in 0..START_LIMIT {
            held.push(acquire(None, &key, false, &mut never).await.unwrap());
        }
        let waiters: Vec<_> = (0..2)
            .map(|_| {
                let key = key.clone();
                tokio::spawn(async move {
                    let (_sender, mut cancel) = watch::channel(false);
                    acquire(None, &key, false, &mut cancel).await.map(|_| ())
                })
            })
            .collect();
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(
            throttles().inner.lock().unwrap().services[&key].foreground_waiting,
            2
        );
        held.truncate(START_LIMIT - 2);
        for waiter in waiters {
            tokio::time::timeout(Duration::from_secs(5), waiter)
                .await
                .expect("a queued reader never got the freed slot")
                .unwrap()
                .unwrap();
        }
        drop(held);
        let inner = throttles().inner.lock().unwrap();
        let state = &inner.services[&key];
        assert_eq!(state.foreground_waiting, 0);
        assert_eq!(state.in_flight, 0);
    }

    #[test]
    fn a_low_limit_read_back_at_launch_still_goes_back_after_a_day() {
        let now = Instant::now();
        let mut state = State::restored(4, Duration::from_secs(23 * 60 * 60), now);
        assert_eq!(state.limit, 4);
        assert!(!state.forget_if_stale(now));
        assert!(state.forget_if_stale(now + Duration::from_secs(60 * 60)));
        assert_eq!(state.limit, START_LIMIT);
    }

    #[tokio::test]
    async fn a_paused_service_lets_background_through_once_the_pause_ends() {
        let key = service_key("test://pause", "k", "m");
        let (_sender, mut cancel) = watch::channel(false);
        let permit = acquire(None, &key, true, &mut cancel).await.unwrap();
        permit.rate_limited(Some(Duration::from_millis(150)));
        drop(permit);
        let started = std::time::Instant::now();
        let _again = acquire(None, &key, true, &mut cancel).await.unwrap();
        assert!(started.elapsed() >= Duration::from_millis(120));
    }

    #[tokio::test]
    async fn headers_reporting_little_allowance_left_are_noticed() {
        let mut headers = reqwest::header::HeaderMap::new();
        headers.insert("x-ratelimit-limit-requests", "100".parse().unwrap());
        headers.insert("x-ratelimit-remaining-requests", "5".parse().unwrap());
        let ((), low) = watching_headers(async { observe_headers(&headers) }).await;
        assert!(low);
        headers.insert("x-ratelimit-remaining-requests", "50".parse().unwrap());
        let ((), low) = watching_headers(async { observe_headers(&headers) }).await;
        assert!(!low);
        let ((), low) =
            watching_headers(async { observe_headers(&reqwest::header::HeaderMap::new()) }).await;
        assert!(!low, "no headers (a relay) means nothing is known");
    }
}
