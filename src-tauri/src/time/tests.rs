//! `time.rs` against chrono, which every function here replaced (J5c).
//!
//! While chrono is still in the tree, each check runs the old chrono code and
//! the new code side by side over the cases that break date code: time zones
//! and their daylight-saving changes, the minutes around midnight, leap days,
//! years at the edges of the four-digit range, the backup file names and date
//! strings older versions wrote, and malformed input. J5d removes chrono and
//! turns these into fixed expectations.

use super::*;

/// The code each call site ran before J5c, chrono and all, so the new code can
/// be checked against it. Call-site tests use it too (`reading_stats`,
/// `vocab`, `vocab_learning`, `language_assessments`, `library_backup`).
pub(crate) mod chrono_reference {
    use chrono::{Datelike, TimeZone, Timelike};

    const MAX_TIMEZONE_OFFSET_MINUTES: i32 = 24 * 60 - 1;

    /// `commands::reading_stats::local_date`.
    pub fn local_date(timestamp_ms: i64, timezone_offset_minutes: i32) -> String {
        let offset = timezone_offset_minutes
            .clamp(-MAX_TIMEZONE_OFFSET_MINUTES, MAX_TIMEZONE_OFFSET_MINUTES)
            * 60;
        let shifted = timestamp_ms.saturating_sub(i64::from(offset) * 1_000);
        chrono::Utc
            .timestamp_millis_opt(shifted)
            .single()
            .map(|dt| dt.format("%Y-%m-%d").to_string())
            .unwrap_or_else(|| "1970-01-01".to_string())
    }

    /// `commands::reading_stats::local_hour`.
    pub fn local_hour(timestamp_ms: i64, timezone_offset_minutes: i32) -> u8 {
        let offset = timezone_offset_minutes
            .clamp(-MAX_TIMEZONE_OFFSET_MINUTES, MAX_TIMEZONE_OFFSET_MINUTES)
            * 60;
        let shifted = timestamp_ms.saturating_sub(i64::from(offset) * 1_000);
        chrono::Utc
            .timestamp_millis_opt(shifted)
            .single()
            .map(|dt| dt.hour() as u8)
            .unwrap_or(0)
    }

    /// `commands::reading_stats::local_day_bounds`, its error as the code.
    pub fn local_day_bounds(date: &str, timezone_offset_minutes: i32) -> Result<(i64, i64), &'static str> {
        let parsed = chrono::NaiveDate::parse_from_str(date, "%Y-%m-%d")
            .map_err(|_| "READING_STATS_DATE_INVALID")?;
        let offset = chrono::FixedOffset::east_opt(
            -timezone_offset_minutes.clamp(-MAX_TIMEZONE_OFFSET_MINUTES, MAX_TIMEZONE_OFFSET_MINUTES)
                * 60,
        )
        .ok_or("READING_STATS_TIMEZONE_INVALID")?;
        let start = offset
            .from_local_datetime(&parsed.and_hms_opt(0, 0, 0).expect("midnight"))
            .single()
            .ok_or("READING_STATS_DATE_INVALID")?;
        let end = start + chrono::Duration::days(1);
        Ok((start.timestamp_millis(), end.timestamp_millis()))
    }

    /// `NaiveDate::parse_from_str(text, "%Y-%m-%d")` as `(year, month, day)`.
    pub fn parse_ymd(text: &str) -> Option<(i32, u32, u32)> {
        chrono::NaiveDate::parse_from_str(text, "%Y-%m-%d")
            .ok()
            .map(|date| (date.year(), date.month(), date.day()))
    }

    /// `format("%Y-%m-%d")`, which is also `NaiveDate`'s `Display`.
    pub fn ymd(year: i32, month: u32, day: u32) -> String {
        let date = chrono::NaiveDate::from_ymd_opt(year, month, day).expect("a real date");
        assert_eq!(date.format("%Y-%m-%d").to_string(), date.to_string());
        date.to_string()
    }

    /// The week bucket of `commands::vocab_learning::bucket_key`.
    pub fn week_bucket(local_date_str: &str) -> String {
        let Ok(date) = chrono::NaiveDate::parse_from_str(local_date_str, "%Y-%m-%d") else {
            return local_date_str.to_string();
        };
        let iso = date.iso_week();
        chrono::NaiveDate::from_isoywd_opt(iso.year(), iso.week(), chrono::Weekday::Mon)
            .unwrap_or(date)
            .format("%Y-%m-%d")
            .to_string()
    }

    /// The elapsed days in `commands::vocab::schedule_review`; `Err` is
    /// `FSRS_TIME_INVALID`.
    pub fn days_since_review(last_reviewed_at: Option<i64>, now: i64) -> Result<i64, &'static str> {
        let now_dt = chrono::Utc
            .timestamp_millis_opt(now)
            .single()
            .ok_or("FSRS_TIME_INVALID")?;
        let last_review = last_reviewed_at
            .and_then(|value| chrono::Utc.timestamp_millis_opt(value).single())
            .unwrap_or(now_dt);
        Ok(now_dt.signed_duration_since(last_review).num_days().max(0))
    }

    /// `commands::language_assessments::normalized_exam_date` for a non-empty,
    /// trimmed date; `Err` is the error code.
    pub fn exam_date(exam_date: &str) -> Result<String, &'static str> {
        let parsed = chrono::NaiveDate::parse_from_str(exam_date, "%Y-%m-%d")
            .map_err(|_| "LANGUAGE_EXAM_DATE_INVALID")?;
        if parsed > chrono::Local::now().date_naive() {
            return Err("LANGUAGE_EXAM_DATE_IN_FUTURE");
        }
        Ok(parsed.format("%Y-%m-%d").to_string())
    }

    /// `mastery::store::local_day`.
    pub fn local_day(at_ms: i64) -> String {
        chrono::DateTime::from_timestamp_millis(at_ms)
            .map(|utc| utc.with_timezone(&chrono::Local).format("%Y-%m-%d").to_string())
            .unwrap_or_default()
    }

    /// `restore.rs`'s set-aside folder name, at `ms` instead of now.
    pub fn local_stamp(ms: i64) -> String {
        chrono::Local
            .timestamp_millis_opt(ms)
            .single()
            .expect("in range")
            .format("%Y%m%d-%H%M%S%.3f")
            .to_string()
    }

    /// `Local::now().date_naive()` (`transfer.rs`, `library_backup.rs`,
    /// `language_assessments.rs`).
    pub fn today() -> (i32, u32, u32) {
        let today = chrono::Local::now().date_naive();
        (today.year(), today.month(), today.day())
    }

    /// `request_counts::month_key` (`%Y-%m`).
    pub fn year_month(year: i32, month: u32) -> String {
        chrono::NaiveDate::from_ymd_opt(year, month, 1)
            .expect("a real month")
            .format("%Y-%m")
            .to_string()
    }

    /// `book_difficulty`/`coverage`: `to_rfc3339()` of an instant.
    pub fn rfc3339(seconds: i64, nanos: u32) -> Option<String> {
        chrono::DateTime::from_timestamp(seconds, nanos).map(|at| at.to_rfc3339())
    }

    /// `coverage::rfc3339_from_millis`.
    pub fn rfc3339_from_ms(ms: i64) -> Option<String> {
        chrono::DateTime::from_timestamp_millis(ms).map(|at| at.to_rfc3339())
    }

    /// `DateTime::parse_from_rfc3339(text)` in milliseconds (the migration 009
    /// tests' oracle).
    pub fn parse_rfc3339_ms(text: &str) -> Option<i64> {
        chrono::DateTime::parse_from_rfc3339(text)
            .ok()
            .map(|at| at.timestamp_millis())
    }

    /// `ai::retry_after_seconds`' date branch, in milliseconds.
    pub fn parse_rfc2822_ms(text: &str) -> Option<i64> {
        chrono::DateTime::parse_from_rfc2822(text)
            .ok()
            .map(|at| at.timestamp_millis())
    }

    /// Whole days from `from` to `to` (`language_assessments`' exam weights).
    pub fn days_between(from: (i32, u32, u32), to: (i32, u32, u32)) -> i64 {
        let day = |(y, m, d): (i32, u32, u32)| chrono::NaiveDate::from_ymd_opt(y, m, d).unwrap();
        (day(to) - day(from)).num_days()
    }

    /// The local zone's offset from UTC at `seconds`, as chrono's `Local` saw it.
    pub fn local_offset_seconds(seconds: i64) -> i32 {
        use chrono::Offset;
        chrono::Local
            .timestamp_opt(seconds, 0)
            .single()
            .expect("in range")
            .offset()
            .fix()
            .local_minus_utc()
    }

    /// The local wall clock at `ms`, as `YYYY-MM-DD HH:MM:SS.fff`.
    pub fn local_wall_clock(ms: i64) -> String {
        chrono::Local
            .timestamp_millis_opt(ms)
            .single()
            .expect("in range")
            .format("%Y-%m-%d %H:%M:%S%.3f")
            .to_string()
    }

    /// The wall clock at `ms` on a clock `offset_seconds` east of UTC.
    pub fn wall_clock_at_offset(ms: i64, offset_seconds: i32) -> Option<String> {
        let offset = chrono::FixedOffset::east_opt(offset_seconds)?;
        offset
            .timestamp_millis_opt(ms)
            .single()
            .map(|at| at.format("%Y-%m-%d %H:%M:%S%.3f").to_string())
    }

    /// Unix ms of midnight starting `(y, m, d)` on a clock `offset_seconds`
    /// east of UTC.
    pub fn midnight_ms_at_offset((y, m, d): (i32, u32, u32), offset_seconds: i32) -> Option<i64> {
        let offset = chrono::FixedOffset::east_opt(offset_seconds)?;
        let date = chrono::NaiveDate::from_ymd_opt(y, m, d)?;
        offset
            .from_local_datetime(&date.and_hms_opt(0, 0, 0)?)
            .single()
            .map(|at| at.timestamp_millis())
    }
}

/// A small fixed-seed generator, so every run tries the same cases.
pub(crate) struct Cases(u64);

impl Cases {
    pub(crate) fn new(seed: u64) -> Self {
        Self(seed | 1)
    }

    pub(crate) fn next(&mut self) -> u64 {
        // xorshift64*
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }

    pub(crate) fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }

    /// An instant between 1900 and 2100, in milliseconds.
    pub(crate) fn instant_ms(&mut self) -> i64 {
        self.instant_ms_from(YEAR_1900_MS)
    }

    /// An instant between `from` and 2100, in milliseconds.
    pub(crate) fn instant_ms_from(&mut self, from: i64) -> i64 {
        from + self.below((YEAR_2100_MS - from) as u64) as i64
    }
}

const YEAR_1900_MS: i64 = -2_208_988_800_000;
const YEAR_2000_MS: i64 = 946_684_800_000;
const YEAR_2100_MS: i64 = 4_102_444_800_000;

/// `(year, month, day)`, the shape the chrono reference uses.
pub(crate) fn parts(date: Date) -> (i32, u32, u32) {
    (i32::from(date.year()), date.month() as u32, date.day() as u32)
}

/// Every day from `from` to `to`, inclusive.
pub(crate) fn days(from: Date, to: Date) -> impl Iterator<Item = Date> {
    std::iter::successors(Some(from), move |day| day.tomorrow().ok().filter(|next| *next <= to))
}

/// The wall clock at an instant in a jiff zone, written as the chrono
/// reference writes it.
fn wall_clock(zone: &TimeZone, ms: i64) -> String {
    let at = zone.to_datetime(Timestamp::from_millisecond(ms).expect("in range"));
    format!(
        "{} {:02}:{:02}:{:02}.{:03}",
        ymd(at.date()),
        at.hour(),
        at.minute(),
        at.second(),
        at.subsec_nanosecond() / 1_000_000
    )
}

#[test]
fn dates_are_written_as_chrono_wrote_them() {
    let edges = [
        (jiff::civil::date(-9999, 1, 1), jiff::civil::date(-9998, 12, 31)),
        (jiff::civil::date(-1, 1, 1), jiff::civil::date(1, 12, 31)),
        (jiff::civil::date(999, 12, 1), jiff::civil::date(1000, 1, 31)),
        (jiff::civil::date(1899, 12, 1), jiff::civil::date(2101, 1, 31)),
        (jiff::civil::date(9998, 12, 1), jiff::civil::date(9999, 12, 31)),
    ];
    for (from, to) in edges {
        for day in days(from, to) {
            let (y, m, d) = parts(day);
            assert_eq!(ymd(day), chrono_reference::ymd(y, m, d), "{day}");
            if d == 1 {
                assert_eq!(year_month(day), chrono_reference::year_month(y, m), "{day}");
            }
        }
    }
}

#[test]
fn dates_are_read_as_chrono_read_them() {
    // Everything older versions wrote, and the frontend sends, round trips.
    for day in days(jiff::civil::date(1899, 12, 1), jiff::civil::date(2101, 1, 31)) {
        let text = ymd(day);
        assert_eq!(parse_ymd(&text), Some(day), "{text}");
        assert_eq!(chrono_reference::parse_ymd(&text), Some(parts(day)), "{text}");
    }
    // Strings a person, a file name or an old row could hold.
    let odd = [
        "2026-12-05", "2024-02-29", "2023-02-29", "2024-1-5", "2024-01-5", "2024-1-05",
        " 2024-01-05", "\t2024-01-05", "\u{3000}2024-01-05", "2024- 01-05", "2024-01- 5",
        "2024 -01-05", "2024-01-05 ", "2024-01-05\n", "2024-01-05T00:00", "+2024-01-05",
        "-2024-01-05", "-0001-12-31", "+0000-01-01", "0000-01-01", "0-1-1", "02024-01-01",
        "2024-001-01", "2024-01-001", "2024/01/05", "2024-13-01", "2024-00-10", "2024-12-32",
        "2024-04-31", "1900-02-29", "2000-02-29", "+99999-01-01", "-10000-01-01",
        "9999-12-31", "+9999-12-31", "-9999-01-01", "", "-", "2024", "2024-", "2024-01",
        "2024-01-", "--01-01", "+-2024-01-01", "+ 2024-01-01", "１２３４-01-01",
        "2024-01-05-", "99999999999999999999-01-01", "+99999999999999999999-01-01",
    ];
    for text in odd {
        check_parse(text);
    }
    // Generated junk from the characters that matter to the parser.
    const ALPHABET: [&str; 12] = ["0", "1", "2", "9", "-", "-", "+", " ", "\u{2003}", "a", "/", "3"];
    let mut cases = Cases::new(0x5EED_DA7E);
    for _ in 0..200_000 {
        let length = cases.below(12) as usize;
        let text: String = (0..length)
            .map(|_| ALPHABET[cases.below(ALPHABET.len() as u64) as usize])
            .collect();
        check_parse(&text);
    }

    fn check_parse(text: &str) {
        let new = parse_ymd(text).map(parts);
        match chrono_reference::parse_ymd(text) {
            // chrono took years jiff cannot hold; no stored date has one.
            Some((year, ..)) if !(-9999..=9999).contains(&year) => assert_eq!(new, None, "{text:?}"),
            old => assert_eq!(new, old, "{text:?}"),
        }
    }
}

#[test]
fn rfc3339_is_written_as_chrono_wrote_it() {
    let mut cases = Cases::new(3339);
    let mut checked = 0;
    for _ in 0..50_000 {
        let ms = cases.instant_ms();
        assert_eq!(rfc3339_from_ms(ms), chrono_reference::rfc3339_from_ms(ms), "{ms}");
        // Every fraction length the clock can give: none, 3, 6 and 9 digits.
        let seconds = ms.div_euclid(1_000);
        for nanos in [0, 123_000_000, 120_000, 100, 999_999_999, (ms.rem_euclid(1_000) as u32) * 1_000_000 + 4_560] {
            let instant = Timestamp::new(seconds, nanos as i32).expect("in range");
            assert_eq!(Some(rfc3339(instant)), chrono_reference::rfc3339(seconds, nanos), "{seconds}.{nanos}");
            checked += 1;
        }
    }
    for ms in [0, -1, 1, 253_402_207_199_999, -62_167_219_200_000, -62_167_219_200_001] {
        assert_eq!(rfc3339_from_ms(ms), chrono_reference::rfc3339_from_ms(ms), "{ms}");
    }
    assert!(checked > 0);
}

#[test]
fn rfc3339_is_read_as_chrono_read_it() {
    let mut texts = vec![
        // What migration 009's tests seed: every shape chrono's to_rfc3339 wrote.
        "2024-01-15T12:34:56+00:00".to_string(),
        "2024-06-15T12:34:56.789+00:00".to_string(),
        "2026-03-10T08:15:30.123456789+00:00".to_string(),
        "2025-12-25T00:00:00Z".to_string(),
        "2025-12-25T00:00:00.500Z".to_string(),
        "1969-12-31T23:59:59.9985Z".to_string(),
        "2024-02-29T23:59:59.999999+05:45".to_string(),
        "2024-02-29T00:00:00-09:30".to_string(),
    ];
    let mut cases = Cases::new(9557);
    for _ in 0..20_000 {
        let ms = cases.instant_ms();
        texts.push(chrono_reference::rfc3339_from_ms(ms).unwrap());
    }
    for text in &texts {
        assert_eq!(parse_rfc3339_ms(text), chrono_reference::parse_rfc3339_ms(text), "{text}");
    }
}

#[test]
fn rfc2822_is_read_as_chrono_read_it_but_for_three_odd_cases() {
    // What servers send in `Retry-After`, and the variants RFC 2822 allows.
    let same = [
        "Wed, 21 Oct 2015 07:28:00 GMT",
        "Wed, 21 Oct 2015 07:28:00 +0000",
        "21 Oct 2015 07:28:00 GMT",
        "Wed, 21 Oct 15 07:28:00 GMT",
        "Wed, 21 Oct 2015 07:28 GMT",
        "Wed, 21 Oct 2015 07:28:00 UT",
        "Wed, 21 Oct 2015 07:28:00 EST",
        "Wed, 21 Oct 2015 07:28:00 PDT",
        "Wed, 21 Oct 2015 07:28:00 Z",
        "Wed, 21 Oct 2015 07:28:00 -0930",
        "Wed, 21 Oct 2015 07:28:00 gmt",
        "wed, 21 oct 2015 07:28:00 GMT",
        "Wed,21 Oct 2015 07:28:00 GMT",
        "Wed,  21  Oct  2015  07:28:00  GMT",
        "Wed, 21 Oct 2015 07:28:00 GMT (comment)",
        "Thu, 29 Feb 2024 23:59:59 +1400",
        "Sat, 06 Dec 2026 01:30:00 GMT",
        // Refused by both.
        "Thu, 21 Oct 2015 07:28:00 GMT",
        "Wed, 1 Oct 2015 07:28:00 GMT",
        "Wed, 21 Oct 2015 24:00:00 GMT",
        "Sunday, 06-Nov-94 08:49:37 GMT",
        "Sun Nov  6 08:49:37 1994",
        "Wed, 21 Oct 2015 07:28:00",
        "Wed, 21 Oct 2015 07:28:00 +00",
        "Wed, 31 Feb 2015 07:28:00 GMT",
        "Wed, 21 October 2015 07:28:00 GMT",
        "120",
        "",
    ];
    for text in same {
        assert_eq!(parse_rfc2822_ms(text), chrono_reference::parse_rfc2822_ms(text), "{text}");
    }
    // The three no server sends (see `parse_rfc2822_ms`).
    assert_eq!(chrono_reference::parse_rfc2822_ms("Wed, 21 Oct 2015 07:28:60 GMT"), Some(1_445_412_540_000));
    assert_eq!(parse_rfc2822_ms("Wed, 21 Oct 2015 07:28:60 GMT"), Some(1_445_412_539_000));
    for text in ["Wed, 21 Oct 2015 07:28:00 +2400", "Wed, 21 Oct 2015 07:28:00 XYZ"] {
        assert_eq!(chrono_reference::parse_rfc2822_ms(text), None, "{text}");
        assert!(parse_rfc2822_ms(text).is_some(), "{text}");
    }
}

#[test]
fn a_fixed_offset_clock_matches_chrono() {
    // Every offset a browser can report, in quarter hours, and the odd ones.
    let mut offsets: Vec<i32> = (-24 * 4 + 1..24 * 4).map(|quarter| quarter * 15 * 60).collect();
    offsets.extend([-34_200, 20_700, 31_500, 45_900, 86_340, -86_340, 1, -1, 59]);
    let mut cases = Cases::new(0x0FF5E7);
    for &offset in &offsets {
        for _ in 0..1_500 {
            let ms = cases.instant_ms();
            let new = civil_at_offset(ms, offset).map(|at| {
                format!(
                    "{} {:02}:{:02}:{:02}.{:03}",
                    ymd(at.date()),
                    at.hour(),
                    at.minute(),
                    at.second(),
                    at.subsec_nanosecond() / 1_000_000
                )
            });
            assert_eq!(new, chrono_reference::wall_clock_at_offset(ms, offset), "{ms} at {offset}");
        }
        for day in days(jiff::civil::date(1969, 12, 25), jiff::civil::date(2100, 1, 5)).step_by(29) {
            assert_eq!(
                midnight_ms_at_offset(day, offset),
                chrono_reference::midnight_ms_at_offset(parts(day), offset),
                "{day} at {offset}"
            );
        }
    }
}

#[test]
fn weeks_and_day_counts_match_chrono() {
    let all: Vec<Date> = days(jiff::civil::date(1899, 12, 1), jiff::civil::date(2101, 1, 31)).collect();
    for &day in &all {
        let text = ymd(day);
        let new = ymd(monday_of_week(day).unwrap_or(day));
        assert_eq!(new, chrono_reference::week_bucket(&text), "{text}");
    }
    let mut cases = Cases::new(730);
    for _ in 0..50_000 {
        let from = all[cases.below(all.len() as u64) as usize];
        let to = all[cases.below(all.len() as u64) as usize];
        assert_eq!(days_between(from, to), chrono_reference::days_between(parts(from), parts(to)), "{from}..{to}");
    }
}

#[test]
fn now_is_the_clock_chrono_read() {
    let before = chrono::Utc::now().timestamp_millis();
    let now = now_ms();
    let after = chrono::Utc::now().timestamp_millis();
    assert!(before <= now && now <= after, "{before} <= {now} <= {after}");
    assert!(is_valid_ms(now));
    assert!(!is_valid_ms(i64::MAX));
}

/// The device's zone, in this process, against chrono's `Local`. CI's Linux
/// runs in UTC; `local_clock_matches_chrono_in_many_zones` covers the rest.
#[test]
fn the_local_clock_matches_chrono_here() {
    check_local_clock_against_chrono(&local_zone(), DEVICE_ZONE_FROM_MS);
}

/// Where the device's own zone is compared from: 2000. Before it, Windows
/// keeps its own history of a zone (its China Standard Time has none of
/// Shanghai's 1986–91 summer time), chrono's `Local` reads that and jiff the
/// tz database; no date the app keeps is that old.
const DEVICE_ZONE_FROM_MS: i64 = YEAR_2000_MS;

/// The wall clock, the date and the set-aside stamp in `zone` (the device's)
/// against chrono's `Local`: a sweep from `from` (milliseconds) to 2100, and
/// the hours around every offset change of the zone since 1970 or `from`,
/// where days start and end at odd times.
fn check_local_clock_against_chrono(zone: &TimeZone, from: i64) {
    let mut instants: Vec<i64> = Vec::new();
    let mut cases = Cases::new(0x10CA1);
    instants.extend((0..60_000).map(|_| cases.instant_ms_from(from)));
    let start = Timestamp::from_millisecond(from.max(0)).expect("1970 or later");
    let end = Timestamp::from_millisecond(YEAR_2100_MS).expect("2100");
    for transition in zone.following(start).take_while(|transition| transition.timestamp() < end) {
        let at = floor_ms(transition.timestamp());
        for delta in [-86_400_001, -3_600_000, -1_800_000, -1, 0, 1, 1_800_000, 3_600_000, 86_400_000] {
            instants.push(at + delta);
        }
    }
    for &ms in &instants {
        let old = chrono_reference::local_wall_clock(ms);
        assert_eq!(wall_clock(zone, ms), old, "{ms} in {}", zone_name(zone));
        let date = zone.to_datetime(Timestamp::from_millisecond(ms).expect("in range")).date();
        assert_eq!(ymd(date), chrono_reference::local_day(ms), "{ms}");
    }
    // The public helpers read the cached zone; it is the one checked above.
    for &ms in instants.iter().step_by(97) {
        assert_eq!(local_date_of_ms(ms).map(ymd), Some(chrono_reference::local_day(ms)), "{ms}");
        assert_eq!(local_stamp_at(Timestamp::from_millisecond(ms).unwrap()), chrono_reference::local_stamp(ms), "{ms}");
    }
    // Today, read twice in case the test straddles midnight.
    let new = parts(today());
    assert!(new == chrono_reference::today() || parts(today()) == chrono_reference::today());
}

/// Environment variable naming the zone a child process checks.
const CHILD_ZONE: &str = "LANTERN_TIME_TEST_ZONE";

/// Zones that break date code: half- and quarter-hour offsets, the far
/// edges, DST in both hemispheres, Morocco's Ramadan switch (maple's own
/// zone), Samoa's skipped day, Lord Howe's half-hour DST.
const ZONES: [&str; 15] = [
    "UTC",
    "Asia/Shanghai",
    "America/New_York",
    "America/Los_Angeles",
    "Europe/London",
    "Europe/Berlin",
    "Africa/Casablanca",
    "Australia/Lord_Howe",
    "Asia/Kathmandu",
    "Asia/Kolkata",
    "Pacific/Chatham",
    "America/St_Johns",
    "Pacific/Kiritimati",
    "Pacific/Apia",
    "America/Sao_Paulo",
];

/// Each zone in its own process, with `TZ` set (the only way to point
/// chrono's `Local` anywhere), runs `the_local_clock_in_a_child_process`.
#[test]
fn the_local_clock_matches_chrono_in_many_zones() {
    let exe = std::env::current_exe().expect("test binary");
    for zone in ZONES {
        let output = std::process::Command::new(&exe)
            .args([
                "--exact",
                "time::tests::the_local_clock_in_a_child_process",
                "--ignored",
                "--nocapture",
                "--test-threads=1",
            ])
            .env("TZ", zone)
            .env(CHILD_ZONE, zone)
            .output()
            .expect("run the test binary");
        let stdout = String::from_utf8_lossy(&output.stdout);
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(
            output.status.success() && stdout.contains("1 passed"),
            "{zone}:\n{stdout}\n{stderr}"
        );
    }
}

/// The body of the test above, in a process whose `TZ` names the zone.
#[test]
#[ignore = "run by the_local_clock_matches_chrono_in_many_zones"]
fn the_local_clock_in_a_child_process() {
    let Ok(name) = std::env::var(CHILD_ZONE) else {
        return;
    };
    let named = TimeZone::get(&name).expect("a zone jiff knows");
    let probes = [0_i64, 1_000_000_000, 1_700_000_000, 1_719_000_000, 1_735_000_000];
    let follows = |zone_offset: &dyn Fn(i64) -> i32| {
        probes.iter().all(|&seconds| {
            zone_offset(seconds) == named.to_offset(Timestamp::from_second(seconds).unwrap()).seconds()
        })
    };
    // `TZ` must reach the zone this module finds, on every platform.
    let ours = local_zone();
    assert!(
        follows(&|seconds| ours.to_offset(Timestamp::from_second(seconds).unwrap()).seconds()),
        "TZ={name} gave {}",
        local_zone_report()
    );
    // chrono's `Local` ignores `TZ` on Windows; there is nothing to compare.
    if !follows(&chrono_reference::local_offset_seconds) {
        println!("TZ={name}: chrono's Local does not follow TZ here, skipped");
        return;
    }
    // Both read the same tz database file here, so the whole range.
    check_local_clock_against_chrono(&ours, YEAR_1900_MS);
}

/// On a machine set to a known zone (CI sets `LANTERN_EXPECT_TIME_ZONE` after
/// switching the runner to it: `https-tls.yml` on macOS and Windows), the zone
/// found must be that one, from the OS, not a fallback. With
/// `LANTERN_EXPECT_TIME_ZONE_SOURCE` also set, it must come by that way
/// (`CoreFoundation` on a Mac: the way an iPhone needs, not the files a Mac
/// also has).
#[test]
#[ignore = "needs LANTERN_EXPECT_TIME_ZONE and a machine set to that zone"]
fn finds_the_zone_this_machine_is_set_to() {
    let expected = std::env::var("LANTERN_EXPECT_TIME_ZONE").expect("LANTERN_EXPECT_TIME_ZONE");
    let report = local_zone_report();
    println!("time zone: {report}");
    match std::env::var("LANTERN_EXPECT_TIME_ZONE_SOURCE") {
        Ok(source) => assert_eq!(report, format!("{expected} ({source})")),
        Err(_) => assert!(
            report.starts_with(&format!("{expected} (")),
            "expected {expected}, found {report}"
        ),
    }
    check_local_clock_against_chrono(&local_zone(), DEVICE_ZONE_FROM_MS);
}

#[test]
fn the_report_names_the_zone_and_where_it_came_from() {
    let report = local_zone_report();
    let zone = local_zone();
    assert!(report.starts_with(&zone_name(&zone)), "{report}");
    assert!(report.contains(" ("), "{report}");
}

/// The fallback: the C library's offset now, which chrono's `Local` agrees
/// with in this process.
#[test]
fn the_c_library_offset_is_the_local_offset() {
    let now = Timestamp::now();
    let offset = c_library_offset().expect("SQLite's localtime");
    assert_eq!(offset.seconds(), chrono_reference::local_offset_seconds(now.as_second()));
}
