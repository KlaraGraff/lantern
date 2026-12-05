//! Reading-driven mastery scoring — the arithmetic only.
//!
//! Design: `docs/impls/archive/reading-driven-mastery-and-review.md` §2.1–§2.4.
//!
//! The SQLite side lives in [`crate::mastery::store`] (migration 039), which
//! is what `commands::reading_behavior` calls once a batch of screens has
//! been folded into `reading_word_exposures`, and what
//! `commands::lookup_history` calls on every lookup. Both the promotion
//! ([`apply_exposures`]) and demotion ([`apply_lookup`]) paths below are
//! wired into real commands.
//!
//! ## Why this module holds no database handle
//!
//! Every rule here is a judgment call about *people*, not about storage:
//! how much a fifth re-read in one sitting is worth, how hard a lookup
//! should sting. Those are the numbers most likely to be re-tuned once real
//! reading data exists (§2.4 is explicit that the exclusion rules are a
//! starting point). Keeping them in plain functions over plain structs means
//! re-tuning is a test change, not a migration, and means the worked example
//! the product doc promises the user — "you read it 4 times across 3 days
//! and never looked it up" — is checkable in a unit test rather than by
//! staring at a database.
//!
//! ## The two directions
//!
//! **Up** ([`apply_exposures`]): a word on a screen the reader read and did
//! not look up is evidence they know it. Repeats inside the same chapter are
//! worth progressively less — massed repetition in one sitting does little
//! for long-term memory — but they are *never* worth zero. §2.2 is blunt
//! about why: a reader who worked through the word five times and sees the
//! number stand still has been told their effort did not count. The science
//! belongs in the slope, not in a gate on whether credit is granted at all.
//!
//! **Down** ([`apply_lookup`]): looking a word up says the promotion was
//! optimistic. It does not say the reader knows nothing — they may just have
//! been unsure. §2.3 refuses to distinguish those two cases up front,
//! because time distinguishes them for free: someone who genuinely does not
//! know the word will look it up again. So the first lookup costs exactly
//! one tier, and only a *repeat* inside the window drops the word all the
//! way back.
//!
//! ## Thresholds
//!
//! Credit accumulates against the word's current tier and resets to zero on
//! every tier change, so the numbers below are always "credit since the last
//! move", never a lifetime total:
//!
//! - New or Learning -> Familiar at [`FAMILIAR_CREDIT`] (4.0)
//! - Familiar -> Mastered at [`MASTERED_CREDIT`] (8.0)
//! - Mastered is the ceiling; further credit changes nothing.
//!
//! 4.0 is calibrated against the sentence the word-detail page will show
//! (`docs/impls/archive/review-entry-mockup.html`): four first-in-chapter exposures
//! across three days are 4 x 1.0 and must land *exactly* on Familiar. Any
//! other value would make the app's own explanation of itself a lie.
//!
//! ## Exclusions
//!
//! §2.4 allows exactly two, both deliberately loose — missing one exposure
//! costs almost nothing, wrongly excluding a real reader costs a lot:
//!
//! 1. Screens read faster than either pace gate below allows.
//! 2. Long dwell with zero interaction (the reader walked away).
//!
//! The pace gate is two checks, not one, because they calibrate against
//! different things and a real reading database has shown each is needed to
//! catch what the other misses:
//!
//! - [`ABSOLUTE_MAX_WPM`] calibrates against *people*: no human reads with
//!   comprehension anywhere near this fast, regardless of who they are or
//!   how they normally read.
//! - [`FAST_SCREEN_WPM_MULTIPLE`] calibrates against *this reader*: it
//!   catches a screen that was unusually fast for them personally, even at a
//!   pace well under the absolute ceiling.
//!
//! A relative-only gate has a failure mode: its own baseline
//! ([`median_words_per_minute`]) is drawn from the same screens it is
//! supposed to be policing. A reader whose reading is mostly interrupted by
//! fast page-turns (skipping ahead, jumping around, checking the end) gets a
//! median dragged up by those turns, which then rubber-stamps *more*
//! turns as "normal" for them — measured on a real device's data, this
//! pushed the exclusion rate below 11% when the vast majority of screens
//! were unmistakably page-turns, not reading. The absolute gate does not
//! have this problem: 600 wpm is a fixed fact about reading comprehension,
//! not a statistic drawn from the reader's own possibly-contaminated
//! history, so it keeps working even when the relative baseline cannot be
//! trusted. An absolute-only gate has the opposite failure mode — it cannot
//! tell a reader who is simply fast from one who is skimming — which is what
//! the relative gate is for. Neither replaces the other.
//!
//! **Both are applied upstream at write time**, in
//! `commands::reading_behavior` — see [`is_screen_too_fast`] and
//! `IDLE_SCREEN_MS`. That is not an accident of where the code went: the
//! aggregate rows this engine scores are per (book, chapter, word) totals, so
//! by the time an exposure reaches here there is no screen left to ask how
//! fast it was. The per-exposure knobs below ([`Exposure::screen_words_per_minute`],
//! [`ExposureBatch::reader_median_wpm`]) stay as the specification of the
//! rule; the pipeline passes `None` because the filter has already run where
//! the data still existed.

use serde::{Deserialize, Serialize};

/// Weight of the 1st, 2nd, 3rd, 4th occurrence of a word within one
/// (book, chapter); every later occurrence is worth
/// [`TAIL_OCCURRENCE_WEIGHT`]. §2.2's table verbatim.
const OCCURRENCE_WEIGHTS: [f64; 4] = [1.0, 0.4, 0.2, 0.1];

/// The floor, and the point of the whole scheme: small, but never zero.
const TAIL_OCCURRENCE_WEIGHT: f64 = 0.05;

/// Total credit one (book, chapter) can ever contribute. Half of
/// [`FAMILIAR_CREDIT`] on purpose: no single chapter, however many times it
/// repeats a word, can carry it up a tier on its own. Promotion has to
/// survive the reader closing the book and coming back.
const CHAPTER_CREDIT_CAP: f64 = 2.0;

/// §2.4's one *upward* adjustment. A screen where the reader was actively
/// looking words up is a screen they demonstrably processed word by word,
/// so a word they skipped there is stronger evidence of knowing it than a
/// skip on a screen they may have merely glanced at.
const LOOKUP_ACTIVE_MULTIPLIER: f64 = 1.5;

/// New or Learning -> Familiar. See the module doc for why it is exactly 4.
pub(crate) const FAMILIAR_CREDIT: f64 = 4.0;

/// Familiar -> Mastered. Twice the first hop: claiming a reader has mastered
/// a word is the strongest claim this system makes without ever asking them.
const MASTERED_CREDIT: f64 = 8.0;

/// A screen faster than this multiple of the reader's own median words per
/// minute was skimmed, not read. Comparison is strictly greater, so a screen
/// sitting exactly on 3x still counts — every boundary in §2.4 breaks toward
/// including the reader.
///
/// This is the *relative* pace gate. See [`ABSOLUTE_MAX_WPM`] for the
/// *absolute* one and the module doc's "Exclusions" section for why both
/// exist rather than one or the other.
const FAST_SCREEN_WPM_MULTIPLE: f64 = 3.0;

/// Absolute ceiling on words-per-minute for reading *with comprehension*,
/// independent of any particular reader's history.
///
/// Brysbaert (2019), a meta-analysis of 190 studies on adult silent reading
/// speed, puts English prose at a mean of 238 wpm (normal range roughly
/// 190-260); speed-reading that still retains comprehension almost never
/// exceeds 600. 600 is therefore deliberately conservative — high enough
/// that it never flags a genuinely fast reader, only speeds that are
/// physically implausible for a human to be reading, as opposed to
/// flipping, scrolling past, or jumping through.
///
/// This is the *absolute* pace gate, and it is deliberately a second,
/// independent check from [`FAST_SCREEN_WPM_MULTIPLE`]'s *relative* one, not
/// a replacement for it — see the module doc's "Exclusions" section for why
/// a relative-only gate is not enough on its own: its own baseline can be
/// (and, measured on a real database, was) itself dragged up by the very
/// page-turns it exists to exclude.
pub const ABSOLUTE_MAX_WPM: f64 = 600.0;

/// §2.3's "short term". Two lookups a fortnight apart are two separate
/// moments of not-quite-knowing; two in the same week are one unresolved
/// problem, and only the latter earns the hard drop.
const REPEAT_LOOKUP_WINDOW_MS: i64 = 7 * 24 * 60 * 60 * 1000;

/// What one AI learning card is worth on the ladder below. The unit the other
/// weights are expressed in, so it is 1.0 by definition rather than by choice.
const CARD_LOOKUP_WEIGHT: f64 = 1.0;

/// What one dictionary glance is worth — the free definition that rides on top
/// of the single-click menu. Half a card, so two glances cost what one card
/// costs.
///
/// The reader's own reasoning, and it is the right one: opening the card is
/// what you do when you are genuinely stuck, while glancing at the dictionary
/// is "unsure, but not that unsure" — or plain laziness about opening the
/// card. Both are evidence against knowing the word; neither is as strong as
/// stopping to read a full explanation.
///
/// The gesture is not the signal, though. See
/// `docs/impls/archive/dictionary-glance-mastery.md` §1 for what has to be true before
/// a click counts as a glance at all — a single click is also how you reach
/// "记笔记" and "标记", and those must not read as lookups.
const GLANCE_WEIGHT: f64 = 0.5;

/// §2.3's ladder, expressed in [`CARD_LOOKUP_WEIGHT`] units instead of in
/// lookups. The three rungs are 1.0 / 2.0 / 3.0 precisely so that a reader who
/// never glances gets bit-for-bit the behaviour they had when this was an
/// integer count of lookups: the weighted form is a generalization, not a
/// re-tuning.
const DEMOTE_ONE_TIER_WEIGHT: f64 = 1.0;
const DEMOTE_TO_LEARNING_WEIGHT: f64 = 2.0;
const BOOK_BLOCKER_WEIGHT: f64 = 3.0;

/// How many lifetime glances at one word in one book file it into the
/// watchlist.
///
/// Words enter the vocabulary list by being looked up (`observe_lookup_for_vocab`),
/// and until they are in it there is no tier for any of this to move. A reader
/// who checks the dictionary instead of opening cards would therefore never
/// get a single word tracked, which would make the whole weighted ladder above
/// unreachable for exactly the reader it was built for.
///
/// Four rather than one because a glance is a much cheaper act than opening a
/// card, and because a single click is a step on the way to marking, noting
/// and copying. Lifetime rather than windowed: the question this threshold
/// asks is "does this word keep stopping you", not "did it stop you this
/// week", and the only consequence of answering yes is that the word joins the
/// watchlist — cheap to get wrong, costly to miss.
pub const GLANCE_ENTRY_THRESHOLD: i64 = 4;

/// Two glances at the same word in the same place, this close together, are
/// one glance.
///
/// The frontend gate already throws away everything that is not a deliberate
/// look — the menu has to stay open past the definition rendering, and no
/// other menu action may be taken. What it cannot see is the reader closing
/// the menu and immediately reopening it on the same word: a fat-fingered
/// dismissal, a scroll that ate the tap. Both halves of the same click, and
/// both would pass the gate.
///
/// Position is part of the comparison, not just time. The same word read
/// twice in one minute at two different places in the book is two encounters
/// with two different sentences around it, and the reader stopping at both is
/// exactly the evidence this feature exists to collect.
const GLANCE_DEDUPE_WINDOW_MS: i64 = 60_000;

/// `docs/impls/archive/reading-flow-decisions-2026-08-06.md` §2.2's progress floor
/// for auto-marking a book finished. Not 100: a book's own back matter
/// (colophon, acknowledgements, ads for other titles) is not a fixed
/// proportion of the book, so pinning the bar at 100 would leave short books
/// permanently unable to auto-finish while the coverage rule below carries
/// the actual risk of a false positive.
const AUTO_FINISH_PROGRESS_THRESHOLD: i32 = 95;

/// §2.2's coverage floor: the fraction of the book's screens that must have
/// been dwelt on at the reader's own normal pace before progress alone is
/// trusted. This is what tells "read it" apart from "flipped to the end" and
/// "jumped straight to the last page" — both drive progress to 100 without
/// ever earning this ratio.
const AUTO_FINISH_COVERAGE_RATIO: f64 = 0.8;

/// The four mastery tiers, ordered weakest to strongest.
///
/// `Ord` follows the declaration order, which is what lets the promotion and
/// demotion paths compare tiers instead of matching on every pair. The
/// serialized form is the string stored in `vocab_words.mastery` (see
/// migration 038), so `Tier` and the database never drift apart.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Tier {
    New,
    Learning,
    Familiar,
    Mastered,
}

impl Tier {
    /// The `vocab_words.mastery` string for this tier.
    pub fn as_str(self) -> &'static str {
        match self {
            Tier::New => "new",
            Tier::Learning => "learning",
            Tier::Familiar => "familiar",
            Tier::Mastered => "mastered",
        }
    }

    /// Parse a `vocab_words.mastery` string.
    ///
    /// Returns `None` for anything else rather than defaulting to `New`: the
    /// column has no CHECK constraint (migrations 002/009), so an unexpected
    /// value means something upstream is wrong, and silently scoring such a
    /// word as brand new would quietly overwrite whatever it really was.
    pub fn from_db_str(value: &str) -> Option<Tier> {
        match value {
            "new" => Some(Tier::New),
            "learning" => Some(Tier::Learning),
            "familiar" => Some(Tier::Familiar),
            "mastered" => Some(Tier::Mastered),
            _ => None,
        }
    }

    /// Credit needed to leave this tier upward, or `None` at the ceiling.
    fn promotion_threshold(self) -> Option<f64> {
        match self {
            Tier::New | Tier::Learning => Some(FAMILIAR_CREDIT),
            Tier::Familiar => Some(MASTERED_CREDIT),
            Tier::Mastered => None,
        }
    }

    /// The tier reached by clearing [`Tier::promotion_threshold`].
    ///
    /// New promotes straight to Familiar rather than stepping through
    /// Learning: "learning" describes a word the reader is working on, and a
    /// word that earned 4.0 of reading credit without a single lookup was
    /// never being worked on.
    fn next_up(self) -> Tier {
        match self {
            Tier::New | Tier::Learning => Tier::Familiar,
            Tier::Familiar | Tier::Mastered => Tier::Mastered,
        }
    }

    /// One tier down, floored at Learning.
    ///
    /// Learning is the floor in both directions because New means "never
    /// assessed", and a word the reader just stopped to look up has
    /// demonstrably been assessed. That also makes New -> Learning the right
    /// answer for a lookup on an untracked word, which is what the rest of
    /// the app already does when a lookup files a word into the vocab list.
    fn next_down(self) -> Tier {
        match self {
            Tier::Mastered => Tier::Familiar,
            Tier::Familiar | Tier::Learning | Tier::New => Tier::Learning,
        }
    }
}

/// Reason codes written to `mastery_events.reason` (migration 038). Machine
/// readable and stable; never display text — user-facing strings are i18n
/// keys.
pub const REASON_EXPOSURE_PROMOTION: &str = "exposure_promotion";
pub const REASON_LOOKUP_DEMOTION: &str = "lookup_demotion";
pub const REASON_REPEAT_LOOKUP_DEMOTION: &str = "repeat_lookup_demotion";
/// [`GLANCE_ENTRY_THRESHOLD`] glances filed a word the reader never opened a
/// card for into the watchlist.
pub const REASON_GLANCE_ENTRY: &str = "glance_entry";

/// One screen on which the word was visible and *not* looked up.
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Exposure {
    /// 1-based: the nth time this word has been seen in this (book, chapter).
    /// Drives the decay in [`OCCURRENCE_WEIGHTS`]. The caller derives it from
    /// `reading_word_exposures.encounter_count`; 0 is treated as 1 rather
    /// than as a free 0.05, since an off-by-one in the caller should not cost
    /// the reader their strongest exposure.
    pub chapter_occurrence: u32,
    /// The reader was looking words up on this screen (but not this word).
    /// Worth [`LOOKUP_ACTIVE_MULTIPLIER`]x — see the module doc.
    pub on_lookup_active_screen: bool,
    /// Reading pace for this screen, used only by the too-fast exclusion.
    pub screen_words_per_minute: f64,
}

/// Every exposure a word accrued in **one** (book, chapter).
///
/// The grouping is in the type because [`CHAPTER_CREDIT_CAP`] is per
/// chapter: handed a flat list, this module could not tell a word read
/// twenty times in one chapter from a word read once in twenty chapters —
/// which is the entire distinction §2.2 exists to draw.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChapterExposures {
    /// Applied in the order given. Order only decides which exposures the
    /// cap clips, since the weight comes from `chapter_occurrence`, not from
    /// the position in this vector.
    pub exposures: Vec<Exposure>,
}

impl ChapterExposures {
    pub fn new(exposures: Vec<Exposure>) -> Self {
        Self { exposures }
    }
}

/// Everything [`apply_exposures`] needs about one scoring run.
///
/// The reader's median pace lives here rather than on [`Exposure`] because
/// it is a property of the reader, not of a screen — bundling it with the
/// chapters makes it impossible to score a batch while forgetting the
/// baseline the too-fast filter is measured against.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExposureBatch {
    /// From [`median_words_per_minute`]. `None` means this reader has no
    /// usable pace history yet, in which case the too-fast filter is skipped
    /// entirely: with no baseline there is no such thing as "too fast", and
    /// §2.4 would rather over-count than exclude a reader.
    pub reader_median_wpm: Option<f64>,
    /// From [`crate::calibration::lookup_rate_scale`]: how much a "read it,
    /// did not look it up" exposure is worth for this reader, given how
    /// often they look words up at all. `1.0` (the `Default` value) is
    /// exactly today's behavior — every exposure worth what
    /// [`OCCURRENCE_WEIGHTS`] and [`LOOKUP_ACTIVE_MULTIPLIER`] alone say —
    /// so a caller that has no calibration yet needs no special case here.
    pub lookup_rate_scale: f64,
    pub chapters: Vec<ChapterExposures>,
}

/// The two ways a reader can ask what a word means, and the only thing that
/// separates them here: what each is worth on the ladder.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LookupKind {
    /// The AI learning card — the reader stopped and asked for an explanation.
    Card,
    /// The free dictionary definition on the single-click menu.
    Glance,
}

impl LookupKind {
    fn weight(self) -> f64 {
        match self {
            LookupKind::Card => CARD_LOOKUP_WEIGHT,
            LookupKind::Glance => GLANCE_WEIGHT,
        }
    }

    /// What is left of the word's accumulated credit afterwards. A card takes
    /// all of it; a glance takes half.
    pub fn credit_multiplier(self) -> f64 {
        (1.0 - self.weight()).clamp(0.0, 1.0)
    }
}

/// A lookup the reader performed on the word.
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Lookup {
    pub at_ms: i64,
    pub kind: LookupKind,
}

/// Production callers take the kind as a parameter and build the struct
/// directly; these read better in the tests, where which kind it is *is* the
/// thing under test.
#[cfg(test)]
impl Lookup {
    pub fn card(at_ms: i64) -> Self {
        Self {
            at_ms,
            kind: LookupKind::Card,
        }
    }

    pub fn glance(at_ms: i64) -> Self {
        Self {
            at_ms,
            kind: LookupKind::Glance,
        }
    }
}

/// The word's stored mastery state, as the caller reads it out of
/// `vocab_words` before scoring.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WordState {
    pub tier: Tier,
    /// Credit accrued *since the last tier change*, never a lifetime total.
    pub credit: f64,
    /// When the previous lookup happened. The repeat window is measured from
    /// this, not from the first lookup in the chain, so a reader who keeps
    /// checking a word every few days stays inside one chain.
    pub last_lookup_at_ms: Option<i64>,
    /// How many *card* lookups the current chain has already accumulated.
    /// Reset by any lookup that falls outside the window.
    pub lookups_in_window: u32,
    /// How many *glances* the current chain has already accumulated. Kept
    /// apart from `lookups_in_window` rather than folded into a single stored
    /// weight because the word-detail page has to tell the reader which of the
    /// two they actually did — and because a stored weight next to the counts
    /// it is derived from is state that can drift.
    pub glances_in_window: u32,
}

impl Default for WordState {
    fn default() -> Self {
        Self {
            tier: Tier::New,
            credit: 0.0,
            last_lookup_at_ms: None,
            lookups_in_window: 0,
            glances_in_window: 0,
        }
    }
}

impl WordState {
    /// Test-only convenience constructor: production code always starts from
    /// [`WordState::default`] (a never-scored word) or from a struct literal
    /// built out of `mastery_progress` (see [`crate::mastery::store`]).
    #[cfg(test)]
    pub fn new(tier: Tier, credit: f64) -> Self {
        Self {
            tier,
            credit,
            ..Self::default()
        }
    }
}

/// What the caller should persist, plus whether the change is worth telling
/// the reader about.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Decision {
    pub tier: Tier,
    pub credit: f64,
    /// The tier moved. Credit alone changing is not "changed" — §2.6 promises
    /// the reader a timeline of *tier* moves, and a row per exposure would
    /// bury it.
    pub changed: bool,
    /// `Some` exactly when `changed` — a `mastery_events` row is owed only
    /// for a tier move. §2.6 promises the reader a timeline of rises and
    /// falls, and Learning is where most of their words sit: recording every
    /// lookup that found a word already at the floor would bury the handful
    /// of rows that say something under rows that say nothing happened.
    pub reason: Option<&'static str>,
    /// This word has now been looked up three or more times inside the
    /// repeat window: a blocker for its book (§2.3). The review pile reads
    /// this; nothing here acts on it.
    pub is_book_blocker: bool,
    /// Persist alongside the lookup timestamp — the next call needs it to
    /// know where in the chain it lands.
    pub lookups_in_window: u32,
    /// The glance half of the same chain. Same contract as
    /// `lookups_in_window`.
    pub glances_in_window: u32,
}

fn weight_for_occurrence(occurrence: u32) -> f64 {
    let index = occurrence.max(1) as usize - 1;
    OCCURRENCE_WEIGHTS
        .get(index)
        .copied()
        .unwrap_or(TAIL_OCCURRENCE_WEIGHT)
}

/// The too-fast exclusion: both pace gates, [`ABSOLUTE_MAX_WPM`] and
/// [`FAST_SCREEN_WPM_MULTIPLE`], either one sufficient on its own to exclude.
/// Non-finite or non-positive paces are *not* excluded: an unmeasurable
/// screen is a data problem, and §2.4 says data problems break toward the
/// reader.
///
/// The absolute check runs first and does not need `median_wpm` at all, so a
/// reader with no pace history yet (`median_wpm: None`) still gets the
/// absolute protection — only the personalised half of the filter is
/// unavailable to them.
fn exceeds_pace_limit(words_per_minute: f64, median_wpm: Option<f64>) -> bool {
    if !words_per_minute.is_finite() {
        return false;
    }
    if words_per_minute > ABSOLUTE_MAX_WPM {
        return true;
    }
    let Some(median) = median_wpm.filter(|m| m.is_finite() && *m > 0.0) else {
        return false;
    };
    words_per_minute > median * FAST_SCREEN_WPM_MULTIPLE
}

fn is_too_fast(exposure: &Exposure, median_wpm: Option<f64>) -> bool {
    exceeds_pace_limit(exposure.screen_words_per_minute, median_wpm)
}

/// Guards [`ExposureBatch::lookup_rate_scale`] against anything that is not
/// a usable multiplier — non-finite, zero, or negative — by reading it as
/// the neutral `1.0` instead.
///
/// This is also what makes `ExposureBatch::default()` safe:
/// `#[derive(Default)]` gives `lookup_rate_scale` `0.0`, which unsanitized
/// would zero out every exposure's credit. Reading an invalid scale as
/// "no calibration" rather than "calibrated to zero" is the same guardrail
/// [`crate::calibration::lookup_rate_scale`] itself applies to a missing
/// rate — this is that guarantee holding even if a caller builds the batch
/// by hand instead of through calibration.
fn sanitized_lookup_rate_scale(scale: f64) -> f64 {
    if scale.is_finite() && scale > 0.0 {
        scale
    } else {
        1.0
    }
}

/// Whether one finished screen was read too fast for the words on it to count
/// as evidence — the same §2.4 rule as [`is_too_fast`], asked of a screen
/// rather than of an exposure.
///
/// This is the form the write path uses, because a screen is the last place
/// the pace is still knowable: `reading_word_exposures` aggregates away which
/// screen each encounter came from. A screen with no words or no measurable
/// dwell has no pace and is never excluded.
pub fn is_screen_too_fast(screen: ScreenPace, reader_median_wpm: Option<f64>) -> bool {
    if screen.word_count <= 0 || screen.dwell_ms <= 0 {
        return false;
    }
    let wpm = screen.word_count as f64 * 60_000.0 / screen.dwell_ms as f64;
    exceeds_pace_limit(wpm, reader_median_wpm)
}

/// Score a batch of not-looked-up exposures for one word.
///
/// Exposures are applied one at a time rather than summed, so a batch large
/// enough to cross two thresholds promotes twice — and so the credit reset
/// on promotion discards the leftover, exactly as it would have if the
/// reader had flushed the screens one by one instead of in one batch. The
/// result must not depend on how the frontend happened to group its writes.
pub fn apply_exposures(state: &WordState, batch: &ExposureBatch) -> Decision {
    let mut tier = state.tier;
    let mut credit = state.credit;
    let mut changed = false;
    let lookup_rate_scale = sanitized_lookup_rate_scale(batch.lookup_rate_scale);

    for chapter in &batch.chapters {
        let mut from_this_chapter = 0.0f64;
        for exposure in &chapter.exposures {
            if tier == Tier::Mastered {
                // The ceiling: no threshold left to cross, so accruing more
                // credit would only be bookkeeping the reader never sees.
                break;
            }
            if is_too_fast(exposure, batch.reader_median_wpm) {
                continue;
            }
            let mut gain = weight_for_occurrence(exposure.chapter_occurrence);
            if exposure.on_lookup_active_screen {
                gain *= LOOKUP_ACTIVE_MULTIPLIER;
            }
            // §5.2: how much this reader's own lookup rate says a skip is
            // worth. Applied before the cap, same as the lookup-active
            // boost above, so a low-rate reader's chapter also reaches the
            // cap more slowly rather than reaching the same cap discounted.
            gain *= lookup_rate_scale;
            // The cap applies to what the chapter actually contributes, so
            // the 1.5x boost is inside it. A boosted chapter reaches the cap
            // sooner; it does not get a bigger one.
            gain = gain.min(CHAPTER_CREDIT_CAP - from_this_chapter);
            if gain <= 0.0 {
                break;
            }
            from_this_chapter += gain;
            credit += gain;

            if let Some(threshold) = tier.promotion_threshold() {
                if credit >= threshold {
                    tier = tier.next_up();
                    credit = 0.0;
                    changed = true;
                }
            }
        }
    }

    Decision {
        tier,
        credit,
        changed,
        reason: changed.then_some(REASON_EXPOSURE_PROMOTION),
        is_book_blocker: false,
        lookups_in_window: state.lookups_in_window,
        glances_in_window: state.glances_in_window,
    }
}

/// What a chain of `cards` card lookups and `glances` glances costs, in
/// [`CARD_LOOKUP_WEIGHT`] units.
///
/// Computed from the two counts on every read rather than accumulated into a
/// stored float: the counts are integers, so this is exact, and there is no
/// third piece of state to fall out of step with them.
pub fn chain_weight(cards: u32, glances: u32) -> f64 {
    f64::from(cards) * CARD_LOOKUP_WEIGHT + f64::from(glances) * GLANCE_WEIGHT
}

/// Apply one lookup: the reader stopped and asked what this word means —
/// either by opening the card ([`LookupKind::Card`]) or by reading the free
/// dictionary definition on the single-click menu ([`LookupKind::Glance`]).
///
/// §2.3's ladder, now measured in weight rather than in occurrences: one tier
/// down at [`DEMOTE_ONE_TIER_WEIGHT`], all the way back to Learning at
/// [`DEMOTE_TO_LEARNING_WEIGHT`], and a blocker flag at
/// [`BOOK_BLOCKER_WEIGHT`], all inside [`REPEAT_LOOKUP_WINDOW_MS`]. A reader
/// who only ever opens cards sees no change whatsoever: their 1st, 2nd and 3rd
/// lookups land on exactly those three rungs.
///
/// A lone glance sits below the first rung and moves no tier. That is the
/// point of weighting it — one stray click cannot cost a tier — and it is also
/// why `changed` is false there, so no timeline row is written for it.
///
/// Credit is discounted by the weight of what just happened
/// (`credit * (1 - weight)`): credit is evidence the reader knew the word, a
/// card lookup is them saying otherwise outright, and a glance is them saying
/// it halfway.
pub fn apply_lookup(state: &WordState, lookup: Lookup) -> Decision {
    let within_window = state
        .last_lookup_at_ms
        .is_some_and(|previous| lookup.at_ms.saturating_sub(previous) <= REPEAT_LOOKUP_WINDOW_MS);
    let (prior_cards, prior_glances) = if within_window {
        (state.lookups_in_window, state.glances_in_window)
    } else {
        (0, 0)
    };
    let (cards, glances) = match lookup.kind {
        LookupKind::Card => (prior_cards.saturating_add(1), prior_glances),
        LookupKind::Glance => (prior_cards, prior_glances.saturating_add(1)),
    };
    let before = chain_weight(prior_cards, prior_glances);
    let weight = chain_weight(cards, glances);
    // A rung is paid for by *crossing* it, not by standing past it. The
    // distinction did not exist when every lookup weighed 1.0 and therefore
    // landed on a rung exactly; a half-weight glance can land between two, and
    // "at or past the first rung -> down one tier" would charge that middle
    // step a tier of its own. A card then a glance would then cost two tiers
    // where two cards cost two — making the cheaper gesture cost the same,
    // which is the one thing the weighting exists to prevent.
    let crossed = |rung: f64| before < rung && weight >= rung;

    let (tier, reason, is_book_blocker) = if crossed(DEMOTE_TO_LEARNING_WEIGHT) {
        (
            Tier::Learning,
            REASON_REPEAT_LOOKUP_DEMOTION,
            weight >= BOOK_BLOCKER_WEIGHT,
        )
    } else if crossed(DEMOTE_ONE_TIER_WEIGHT) {
        (state.tier.next_down(), REASON_LOOKUP_DEMOTION, false)
    } else {
        // Between rungs, or past the last one. The credit discount below still
        // applies — this says "not quite sure", which is worth recording — but
        // no tier moves. Past `BOOK_BLOCKER_WEIGHT` the tier has nowhere lower
        // to go anyway, and the only thing each further lookup adds is that
        // this word keeps stopping the reader in this book. That is
        // `is_book_blocker`, and it needs no timeline row of its own: the
        // caller already persists both counts next to the lookup timestamp,
        // which is the same fact.
        (
            state.tier,
            REASON_LOOKUP_DEMOTION,
            weight >= BOOK_BLOCKER_WEIGHT,
        )
    };
    let changed = tier != state.tier;

    Decision {
        tier,
        credit: state.credit.max(0.0) * lookup.kind.credit_multiplier(),
        changed,
        reason: changed.then_some(reason),
        is_book_blocker,
        lookups_in_window: cards,
        glances_in_window: glances,
    }
}

/// One finalized screen's raw pace inputs, straight from the
/// `reading_screen_dwells` columns of the same name.
///
/// A named pair rather than a tuple because two `i64`s in either order
/// compile fine and produce a silently wrong baseline.
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenPace {
    pub word_count: i64,
    pub dwell_ms: i64,
}

/// The reader's own median words-per-minute across their screens.
///
/// Median, not mean: one screen left open over lunch or one page turned by
/// accident would drag a mean far enough to change who gets excluded, and
/// this number's only job is to be a stable picture of *this* reader.
///
/// Screens with no words or no measurable dwell are dropped — they have no
/// pace to contribute. Returns `None` when nothing usable is left, which
/// callers must read as "run no speed filter", not as a median of zero.
pub fn median_words_per_minute(screens: &[ScreenPace]) -> Option<f64> {
    let mut paces: Vec<f64> = screens
        .iter()
        .filter(|screen| screen.word_count > 0 && screen.dwell_ms > 0)
        .map(|screen| screen.word_count as f64 * 60_000.0 / screen.dwell_ms as f64)
        .collect();
    if paces.is_empty() {
        return None;
    }
    paces.sort_by(f64::total_cmp);
    let middle = paces.len() / 2;
    if paces.len().is_multiple_of(2) {
        Some((paces[middle - 1] + paces[middle]) / 2.0)
    } else {
        Some(paces[middle])
    }
}

/// §2.2's coverage ratio, isolated from the progress threshold so the two
/// halves of the auto-finish gate can be reasoned about (and tested)
/// separately.
///
/// `total_screens <= 0` means the caller has no denominator to measure
/// against — a book outside paginated reflow, or a layout that has not
/// settled yet — and answering `true` there would auto-finish a book this
/// function cannot actually vouch for. §2.2 is explicit that an uncertain
/// boundary breaks toward *not* marking, so this returns `false` instead.
/// `normal_pace_screens` is clamped to zero rather than trusted negative,
/// for the same reason a malformed count should never read as "covered".
pub fn finish_coverage_met(normal_pace_screens: i64, total_screens: i64) -> bool {
    if total_screens <= 0 {
        return false;
    }
    let normal_pace_screens = normal_pace_screens.max(0) as f64;
    normal_pace_screens >= total_screens as f64 * AUTO_FINISH_COVERAGE_RATIO
}

/// §2.2's full auto-finish gate: progress reaching [`AUTO_FINISH_PROGRESS_THRESHOLD`]
/// **and** [`finish_coverage_met`], never either alone. Progress alone is
/// fooled by flipping through fast or jumping straight to the last page —
/// both drive progress to 100 while leaving most of the book's screens with
/// no normal-pace dwell at all, which is exactly what the coverage half
/// catches.
pub fn should_auto_finish(progress: i32, normal_pace_screens: i64, total_screens: i64) -> bool {
    auto_finish_progress_reached(progress)
        && finish_coverage_met(normal_pace_screens, total_screens)
}

/// The cheap half of [`should_auto_finish`]. Callers check it first so the
/// coverage queries only run near the end of a book, not on every page turn.
pub fn auto_finish_progress_reached(progress: i32) -> bool {
    progress >= AUTO_FINISH_PROGRESS_THRESHOLD
}

pub mod store;

#[cfg(test)]
mod tests;
