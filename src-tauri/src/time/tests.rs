//! `time.rs`'s answers, pinned to the ones chrono gave.
//!
//! J5c checked every function here against chrono, the code each one
//! replaced, case by case: time zones and their daylight-saving changes, the
//! minutes around midnight, leap days, years at the edges of the four-digit
//! range, the backup file names and date strings older versions wrote, and
//! malformed input. J5d took chrono out of the tree; what stays of each check:
//!
//! - the cases worth reading, as fixed expectations (the answers chrono gave);
//! - the long sweeps, as a [`Digest`] of the answers chrono agreed with, so a
//!   change to any one of them fails the test (it cannot say which: run the
//!   sweep and print the answers to find it);
//! - properties that need no oracle (a date written and read back is the
//!   same date), and for the local clock the C library's own `localtime`,
//!   through SQLite, which is an implementation of its own.

use super::*;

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
        self.instant_ms_between(YEAR_1900_MS, YEAR_2100_MS)
    }

    /// An instant in `from..to`, in milliseconds.
    pub(crate) fn instant_ms_between(&mut self, from: i64, to: i64) -> i64 {
        from + self.below((to - from) as u64) as i64
    }
}

const YEAR_1900_MS: i64 = -2_208_988_800_000;
/// 2038-01-01: SQLite hands instants to the C library's `localtime` only from
/// 1970 to early 2038, and shifts the year of any other.
const YEAR_2038_MS: i64 = 2_145_916_800_000;
const YEAR_2100_MS: i64 = 4_102_444_800_000;

/// FNV-1a over the answers of a sweep, in order, each written with `Display`
/// and a separator. The constant a sweep is checked against is the digest of
/// the answers chrono gave for the same cases.
pub(crate) struct Digest(u64);

impl Digest {
    pub(crate) fn new() -> Self {
        Self(0xcbf2_9ce4_8422_2325)
    }

    pub(crate) fn add(&mut self, answer: impl std::fmt::Display) {
        for byte in format!("{answer}\u{1f}").bytes() {
            self.0 ^= u64::from(byte);
            self.0 = self.0.wrapping_mul(0x0000_0100_0000_01b3);
        }
    }

    pub(crate) fn finish(&self) -> u64 {
        self.0
    }
}

/// An optional answer, written for a [`Digest`]: the value, or `-`.
pub(crate) fn or_none<T: std::fmt::Display>(answer: Option<T>) -> String {
    answer.map_or_else(|| "-".to_string(), |value| value.to_string())
}

/// `(year, month, day)`.
pub(crate) fn parts(date: Date) -> (i32, u32, u32) {
    (i32::from(date.year()), date.month() as u32, date.day() as u32)
}

/// Every day from `from` to `to`, inclusive.
pub(crate) fn days(from: Date, to: Date) -> impl Iterator<Item = Date> {
    std::iter::successors(Some(from), move |day| day.tomorrow().ok().filter(|next| *next <= to))
}

/// The wall clock at an instant in a jiff zone, `YYYY-MM-DD HH:MM:SS.fff`.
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

/// Days since 1970-01-01 of a proleptic Gregorian date (Howard Hinnant's
/// `days_from_civil`), an oracle for day counts that shares nothing with jiff.
pub(crate) fn days_from_civil(date: Date) -> i64 {
    let (year, month, day) = parts(date);
    let year = i64::from(year) - i64::from(month <= 2);
    let era = year.div_euclid(400);
    let year_of_era = year - era * 400;
    let month = i64::from(month);
    let day_of_year = (153 * (if month > 2 { month - 3 } else { month + 9 }) + 2) / 5 + i64::from(day) - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * 146_097 + day_of_era - 719_468
}

#[test]
fn dates_are_written_as_chrono_wrote_them() {
    // `%Y-%m-%d` and `%Y-%m`: four digits, and a sign outside 0000–9999.
    let written = [
        ((-9999, 1, 1), "-9999-01-01", "-9999-01"),
        ((-1, 12, 31), "-0001-12-31", "-0001-12"),
        ((0, 1, 1), "0000-01-01", "0000-01"),
        ((1, 1, 1), "0001-01-01", "0001-01"),
        ((999, 12, 31), "0999-12-31", "0999-12"),
        ((1969, 12, 31), "1969-12-31", "1969-12"),
        ((2024, 2, 29), "2024-02-29", "2024-02"),
        ((9999, 12, 31), "9999-12-31", "9999-12"),
    ];
    for ((year, month, day), text, month_text) in written {
        let date = jiff::civil::date(year, month, day);
        assert_eq!(ymd(date), text);
        assert_eq!(year_month(date), month_text);
    }
    let edges = [
        (jiff::civil::date(-9999, 1, 1), jiff::civil::date(-9998, 12, 31)),
        (jiff::civil::date(-1, 1, 1), jiff::civil::date(1, 12, 31)),
        (jiff::civil::date(999, 12, 1), jiff::civil::date(1000, 1, 31)),
        (jiff::civil::date(1899, 12, 1), jiff::civil::date(2101, 1, 31)),
        (jiff::civil::date(9998, 12, 1), jiff::civil::date(9999, 12, 31)),
    ];
    let mut digest = Digest::new();
    for (from, to) in edges {
        for day in days(from, to) {
            digest.add(ymd(day));
            if day.day() == 1 {
                digest.add(year_month(day));
            }
        }
    }
    assert_eq!(digest.finish(), DATES_WRITTEN);
}
const DATES_WRITTEN: u64 = 0xc19f_2a69_5ddd_d053;

#[test]
fn dates_are_read_as_chrono_read_them() {
    // Everything older versions wrote, and the frontend sends, round trips.
    for day in days(jiff::civil::date(1899, 12, 1), jiff::civil::date(2101, 1, 31)) {
        assert_eq!(parse_ymd(&ymd(day)), Some(day), "{day}");
    }
    // Strings a person, a file name or an old row could hold, and the date
    // chrono read in each (none where it read a year past ±9999: jiff cannot
    // hold one, and no stored date has one).
    for (text, expected) in PARSED {
        assert_eq!(parse_ymd(text).map(ymd).as_deref(), expected, "{text:?}");
    }
    // Generated junk from the characters that matter to the parser.
    const ALPHABET: [&str; 12] = ["0", "1", "2", "9", "-", "-", "+", " ", "\u{2003}", "a", "/", "3"];
    let mut cases = Cases::new(0x5EED_DA7E);
    let mut digest = Digest::new();
    for _ in 0..200_000 {
        let length = cases.below(12) as usize;
        let text: String = (0..length)
            .map(|_| ALPHABET[cases.below(ALPHABET.len() as u64) as usize])
            .collect();
        digest.add(or_none(parse_ymd(&text).map(ymd)));
    }
    assert_eq!(digest.finish(), PARSED_JUNK);
}
const PARSED: [(&str, Option<&str>); 49] = [
    ("2026-12-05", Some("2026-12-05")),
    ("2024-02-29", Some("2024-02-29")),
    ("2023-02-29", None),
    ("2024-1-5", Some("2024-01-05")),
    ("2024-01-5", Some("2024-01-05")),
    ("2024-1-05", Some("2024-01-05")),
    (" 2024-01-05", Some("2024-01-05")),
    ("\t2024-01-05", Some("2024-01-05")),
    ("\u{3000}2024-01-05", Some("2024-01-05")),
    ("2024- 01-05", Some("2024-01-05")),
    ("2024-01- 5", Some("2024-01-05")),
    ("2024 -01-05", None),
    ("2024-01-05 ", None),
    ("2024-01-05\n", None),
    ("2024-01-05T00:00", None),
    ("+2024-01-05", Some("2024-01-05")),
    ("-2024-01-05", Some("-2024-01-05")),
    ("-0001-12-31", Some("-0001-12-31")),
    ("+0000-01-01", Some("0000-01-01")),
    ("0000-01-01", Some("0000-01-01")),
    ("0-1-1", Some("0000-01-01")),
    ("02024-01-01", None),
    ("2024-001-01", None),
    ("2024-01-001", None),
    ("2024/01/05", None),
    ("2024-13-01", None),
    ("2024-00-10", None),
    ("2024-12-32", None),
    ("2024-04-31", None),
    ("1900-02-29", None),
    ("2000-02-29", Some("2000-02-29")),
    ("+99999-01-01", None), // chrono: year 99999
    ("-10000-01-01", None), // chrono: year -10000
    ("9999-12-31", Some("9999-12-31")),
    ("+9999-12-31", Some("9999-12-31")),
    ("-9999-01-01", Some("-9999-01-01")),
    ("", None),
    ("-", None),
    ("2024", None),
    ("2024-", None),
    ("2024-01", None),
    ("2024-01-", None),
    ("--01-01", None),
    ("+-2024-01-01", None),
    ("+ 2024-01-01", None),
    ("１２３４-01-01", None),
    ("2024-01-05-", None),
    ("99999999999999999999-01-01", None),
    ("+99999999999999999999-01-01", None),
];
const PARSED_JUNK: u64 = 0x862a_0726_6b81_2099;

#[test]
fn rfc3339_is_written_as_chrono_wrote_it() {
    for (ms, expected) in RFC3339_FROM_MS {
        assert_eq!(rfc3339_from_ms(ms).as_deref(), expected, "{ms}");
    }
    // Every fraction length the clock can give: none, 3, 6 and 9 digits.
    for (seconds, nanos, expected) in RFC3339_FROM_NANOS {
        let instant = Timestamp::new(seconds, nanos).expect("in range");
        assert_eq!(rfc3339(instant), expected, "{seconds}.{nanos}");
    }
    let mut cases = Cases::new(3339);
    let mut digest = Digest::new();
    for _ in 0..50_000 {
        let ms = cases.instant_ms();
        digest.add(or_none(rfc3339_from_ms(ms)));
        let seconds = ms.div_euclid(1_000);
        let millis = ms.rem_euclid(1_000) as i32;
        for nanos in [0, 123_000_000, 120_000, 100, 999_999_999, millis * 1_000_000 + 4_560] {
            digest.add(rfc3339(Timestamp::new(seconds, nanos).expect("in range")));
        }
    }
    assert_eq!(digest.finish(), RFC3339_WRITTEN);
}
const RFC3339_FROM_MS: [(i64, Option<&str>); 10] = [
    (0, Some("1970-01-01T00:00:00+00:00")),
    (-1, Some("1969-12-31T23:59:59.999+00:00")),
    (1, Some("1970-01-01T00:00:00.001+00:00")),
    (999, Some("1970-01-01T00:00:00.999+00:00")),
    (1_733_450_000_123, Some("2024-12-06T01:53:20.123+00:00")),
    (-62_167_219_200_000, Some("0000-01-01T00:00:00+00:00")),
    (-62_167_219_200_001, Some("-0001-12-31T23:59:59.999+00:00")),
    (253_402_207_199_999, Some("9999-12-30T21:59:59.999+00:00")),
    (253_402_207_200_000, Some("9999-12-30T22:00:00+00:00")),
    (253_402_300_799_999, None), // chrono: Some("9999-12-31T23:59:59.999+00:00")
];
const RFC3339_FROM_NANOS: [(i64, i32, &str); 8] = [
    (0, 0, "1970-01-01T00:00:00+00:00"),
    (0, 123_000_000, "1970-01-01T00:00:00.123+00:00"),
    (0, 120_000, "1970-01-01T00:00:00.000120+00:00"),
    (0, 100, "1970-01-01T00:00:00.000000100+00:00"),
    (0, 999_999_999, "1970-01-01T00:00:00.999999999+00:00"),
    (-1, 999_000_000, "1969-12-31T23:59:59.999+00:00"),
    (1_796_517_000, 4560, "2026-12-06T00:30:00.000004560+00:00"),
    (1_796_517_000, 500_000_000, "2026-12-06T00:30:00.500+00:00"),
];
const RFC3339_WRITTEN: u64 = 0x4a0f_cf69_5061_7961;

#[test]
fn rfc3339_is_read_as_chrono_read_it() {
    // What migration 009's tests seed: every shape chrono's to_rfc3339 wrote,
    // and offsets the column never held.
    for (text, expected) in RFC3339_READ {
        assert_eq!(parse_rfc3339_ms(text), expected, "{text}");
    }
    let mut cases = Cases::new(9557);
    for _ in 0..20_000 {
        let ms = cases.instant_ms();
        let text = rfc3339_from_ms(ms).expect("in range");
        assert_eq!(parse_rfc3339_ms(&text), Some(ms), "{text}");
    }
}
const RFC3339_READ: [(&str, Option<i64>); 12] = [
    ("2024-01-15T12:34:56+00:00", Some(1_705_322_096_000)),
    ("2024-06-15T12:34:56.789+00:00", Some(1_718_454_896_789)),
    ("2026-03-10T08:15:30.123456789+00:00", Some(1_773_130_530_123)),
    ("2025-12-25T00:00:00Z", Some(1_766_620_800_000)),
    ("2025-12-25T00:00:00.500Z", Some(1_766_620_800_500)),
    ("1969-12-31T23:59:59.9985Z", Some(-2)),
    ("2024-02-29T23:59:59.999999+05:45", Some(1_709_230_499_999)),
    ("2024-02-29T00:00:00-09:30", Some(1_709_199_000_000)),
    ("2024-02-30T00:00:00Z", None),
    ("2024-01-15 12:34:56Z", Some(1_705_322_096_000)),
    ("2024-01-15T12:34:56", None),
    ("", None),
];

#[test]
fn rfc2822_is_read_as_chrono_read_it_but_for_three_odd_cases() {
    // What servers send in `Retry-After`, the variants RFC 2822 allows, and
    // what both refused.
    for (text, expected) in RFC2822_READ {
        assert_eq!(parse_rfc2822_ms(text), expected, "{text}");
    }
    // The three no server sends (see `parse_rfc2822_ms`): chrono read the
    // first as 1_445_412_540_000 (the next minute) and refused the others.
    assert_eq!(parse_rfc2822_ms("Wed, 21 Oct 2015 07:28:60 GMT"), Some(1_445_412_539_000));
    for text in ["Wed, 21 Oct 2015 07:28:00 +2400", "Wed, 21 Oct 2015 07:28:00 XYZ"] {
        assert!(parse_rfc2822_ms(text).is_some(), "{text}");
    }
}
const RFC2822_READ: [(&str, Option<i64>); 28] = [
    ("Wed, 21 Oct 2015 07:28:00 GMT", Some(1_445_412_480_000)),
    ("Wed, 21 Oct 2015 07:28:00 +0000", Some(1_445_412_480_000)),
    ("21 Oct 2015 07:28:00 GMT", Some(1_445_412_480_000)),
    ("Wed, 21 Oct 15 07:28:00 GMT", Some(1_445_412_480_000)),
    ("Wed, 21 Oct 2015 07:28 GMT", Some(1_445_412_480_000)),
    ("Wed, 21 Oct 2015 07:28:00 UT", Some(1_445_412_480_000)),
    ("Wed, 21 Oct 2015 07:28:00 EST", Some(1_445_430_480_000)),
    ("Wed, 21 Oct 2015 07:28:00 PDT", Some(1_445_437_680_000)),
    ("Wed, 21 Oct 2015 07:28:00 Z", Some(1_445_412_480_000)),
    ("Wed, 21 Oct 2015 07:28:00 -0930", Some(1_445_446_680_000)),
    ("Wed, 21 Oct 2015 07:28:00 gmt", Some(1_445_412_480_000)),
    ("wed, 21 oct 2015 07:28:00 GMT", Some(1_445_412_480_000)),
    ("Wed,21 Oct 2015 07:28:00 GMT", Some(1_445_412_480_000)),
    ("Wed,  21  Oct  2015  07:28:00  GMT", Some(1_445_412_480_000)),
    ("Wed, 21 Oct 2015 07:28:00 GMT (comment)", Some(1_445_412_480_000)),
    ("Thu, 29 Feb 2024 23:59:59 +1400", Some(1_709_200_799_000)),
    ("Sat, 06 Dec 2026 01:30:00 GMT", None),
    ("Thu, 21 Oct 2015 07:28:00 GMT", None),
    ("Wed, 1 Oct 2015 07:28:00 GMT", None),
    ("Wed, 21 Oct 2015 24:00:00 GMT", None),
    ("Sunday, 06-Nov-94 08:49:37 GMT", None),
    ("Sun Nov  6 08:49:37 1994", None),
    ("Wed, 21 Oct 2015 07:28:00", None),
    ("Wed, 21 Oct 2015 07:28:00 +00", None),
    ("Wed, 31 Feb 2015 07:28:00 GMT", None),
    ("Wed, 21 October 2015 07:28:00 GMT", None),
    ("120", None),
    ("", None),
];

#[test]
fn a_fixed_offset_clock_matches_chrono() {
    // Every offset a browser can report, in quarter hours, and the odd ones.
    let mut offsets: Vec<i32> = (-24 * 4 + 1..24 * 4).map(|quarter| quarter * 15 * 60).collect();
    offsets.extend([-34_200, 20_700, 31_500, 45_900, 86_340, -86_340, 1, -1, 59]);
    let mut cases = Cases::new(0x0FF5E7);
    let mut digest = Digest::new();
    for &offset in &offsets {
        for _ in 0..1_500 {
            let ms = cases.instant_ms();
            digest.add(or_none(civil_at_offset(ms, offset).map(|at| {
                format!(
                    "{} {:02}:{:02}:{:02}.{:03}",
                    ymd(at.date()),
                    at.hour(),
                    at.minute(),
                    at.second(),
                    at.subsec_nanosecond() / 1_000_000
                )
            })));
        }
        for day in days(jiff::civil::date(1969, 12, 25), jiff::civil::date(2100, 1, 5)).step_by(29) {
            digest.add(or_none(midnight_ms_at_offset(day, offset)));
        }
    }
    assert_eq!(digest.finish(), FIXED_OFFSET_CLOCK);
    // A few to read.
    let at = |ms, offset| civil_at_offset(ms, offset).map(|at| at.to_string());
    assert_eq!(at(0, -1).as_deref(), Some("1969-12-31T23:59:59"));
    assert_eq!(at(1_709_164_800_000, 20_700).as_deref(), Some("2024-02-29T05:45:00"));
    assert_eq!(midnight_ms_at_offset(jiff::civil::date(2024, 2, 29), 19_800), Some(1_709_145_000_000));
    assert_eq!(midnight_ms_at_offset(jiff::civil::date(1970, 1, 1), -3_600), Some(3_600_000));
}
const FIXED_OFFSET_CLOCK: u64 = 0x43c7_8b21_e359_aa80;

#[test]
fn weeks_and_day_counts_match_chrono() {
    let all: Vec<Date> = days(jiff::civil::date(1899, 12, 1), jiff::civil::date(2101, 1, 31)).collect();
    // chrono's ISO week start, `from_isoywd(year, week, Mon)`: the Monday on
    // or before the day.
    for &day in &all {
        let monday = monday_of_week(day).expect("in range");
        assert_eq!(monday.weekday(), jiff::civil::Weekday::Monday, "{day}");
        assert!((0..7).contains(&(days_from_civil(day) - days_from_civil(monday))), "{day}");
    }
    let mut cases = Cases::new(730);
    for _ in 0..50_000 {
        let from = all[cases.below(all.len() as u64) as usize];
        let to = all[cases.below(all.len() as u64) as usize];
        assert_eq!(days_between(from, to), days_from_civil(to) - days_from_civil(from), "{from}..{to}");
    }
    assert_eq!(days_from_civil(jiff::civil::date(1970, 1, 1)), 0);
    assert_eq!(days_from_civil(jiff::civil::date(2000, 3, 1)), 11_017);
}

#[test]
fn now_is_the_system_clock() {
    let system = || {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("after 1970")
            .as_millis() as i64
    };
    let before = system();
    let now = now_ms();
    let after = system();
    assert!(before <= now && now <= after, "{before} <= {now} <= {after}");
    assert!(is_valid_ms(now));
    assert!(!is_valid_ms(i64::MAX));
}

/// The C library's `localtime`, through SQLite (which calls it for instants
/// from 1970 to early 2038): the local wall clock and offset at a whole second.
pub(crate) struct CLibrary(rusqlite::Connection);

impl CLibrary {
    pub(crate) fn open() -> Self {
        Self(rusqlite::Connection::open_in_memory().expect("in-memory SQLite"))
    }

    /// `YYYY-MM-DD HH:MM:SS` at `seconds` since 1970.
    fn wall_clock(&self, seconds: i64) -> String {
        self.0
            .prepare_cached("SELECT strftime('%Y-%m-%d %H:%M:%S', ?1, 'unixepoch', 'localtime')")
            .and_then(|mut statement| statement.query_row([seconds], |row| row.get(0)))
            .expect("SQLite's localtime")
    }

    /// The date on the local clock at `ms` since 1970, `YYYY-MM-DD`.
    pub(crate) fn date(&self, ms: i64) -> String {
        self.wall_clock(ms.div_euclid(1_000))[..10].to_string()
    }

    /// The local offset from UTC at `seconds` since 1970.
    fn offset_seconds(&self, seconds: i64) -> i32 {
        self.0
            .prepare_cached("SELECT CAST(strftime('%s', ?1, 'unixepoch', 'localtime') AS INTEGER) - ?1")
            .and_then(|mut statement| statement.query_row([seconds], |row| row.get::<_, i64>(0)))
            .map(|offset| i32::try_from(offset).expect("an offset"))
            .expect("SQLite's localtime")
    }

    /// Today on the local clock, `YYYY-MM-DD`.
    fn today(&self) -> String {
        self.0
            .query_row("SELECT date('now', 'localtime')", [], |row| row.get(0))
            .expect("SQLite's localtime")
    }
}

/// The device's zone, in this process, against the C library's. CI's Linux
/// runs in UTC; `the_local_clock_matches_the_c_library_in_many_zones` covers
/// the rest.
#[test]
fn the_local_clock_matches_the_c_library_here() {
    check_local_clock_against_c_library(&local_zone(), device_zone_from());
}

/// Where the device's own zone is compared from: a year ago. On Windows the C
/// library applies this year's rules to every year (its China Standard Time
/// gives Shanghai none of its 1986–91 summer time), where jiff reads the tz
/// database's history, so earlier years differ wherever a zone's rules
/// changed.
fn device_zone_from() -> i64 {
    now_ms() - 366 * 86_400_000
}

/// The wall clock, the date and the set-aside stamp in `zone` (the device's)
/// against the C library's `localtime`: a sweep from `from` (milliseconds)
/// to 2038, and the hours around every offset change of the zone in that
/// span, where days start and end at odd times.
fn check_local_clock_against_c_library(zone: &TimeZone, from: i64) {
    let c_library = CLibrary::open();
    let from = from.max(0);
    let mut instants: Vec<i64> = Vec::new();
    let mut cases = Cases::new(0x10CA1);
    instants.extend((0..60_000).map(|_| cases.instant_ms_between(from, YEAR_2038_MS)));
    let start = Timestamp::from_millisecond(from).expect("in range");
    let end = Timestamp::from_millisecond(YEAR_2038_MS).expect("2038");
    for transition in zone.following(start).take_while(|transition| transition.timestamp() < end) {
        let at = floor_ms(transition.timestamp());
        for delta in [-86_400_001, -3_600_000, -1_800_000, -1, 0, 1, 1_800_000, 3_600_000, 86_400_000] {
            instants.push(at + delta);
        }
    }
    instants.retain(|ms| (from..YEAR_2038_MS).contains(ms));
    for (index, &ms) in instants.iter().enumerate() {
        // `YYYY-MM-DD HH:MM:SS.fff`
        let expected = format!("{}.{:03}", c_library.wall_clock(ms.div_euclid(1_000)), ms.rem_euclid(1_000));
        assert_eq!(wall_clock(zone, ms), expected, "{ms} in {}", zone_name(zone));
        // The public helpers read the cached zone; it is the one checked here.
        if index % 97 == 0 {
            assert_eq!(local_date_of_ms(ms).map(ymd).as_deref(), Some(&expected[..10]), "{ms}");
            let stamp = format!(
                "{}{}{}-{}{}{}",
                &expected[0..4],
                &expected[5..7],
                &expected[8..10],
                &expected[11..13],
                &expected[14..16],
                &expected[17..]
            );
            assert_eq!(local_stamp_at(Timestamp::from_millisecond(ms).expect("in range")), stamp, "{ms}");
        }
    }
    // Today, read twice in case the test straddles midnight.
    assert!(ymd(today()) == c_library.today() || ymd(today()) == c_library.today());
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

/// Each zone in its own process, with `TZ` set (which both this module and
/// the C library follow), runs `the_local_clock_in_a_child_process`.
#[test]
fn the_local_clock_matches_the_c_library_in_many_zones() {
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
#[ignore = "run by the_local_clock_matches_the_c_library_in_many_zones"]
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
    // The C library on Windows reads `TZ` its own way; nothing to compare.
    let c_library = CLibrary::open();
    if !follows(&|seconds| c_library.offset_seconds(seconds)) {
        println!("TZ={name}: the C library does not follow TZ here, skipped");
        return;
    }
    // Both read the same tz database file here, so from 1970.
    check_local_clock_against_c_library(&ours, 0);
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
    check_local_clock_against_c_library(&local_zone(), device_zone_from());
}

#[test]
fn the_report_names_the_zone_and_where_it_came_from() {
    let report = local_zone_report();
    let zone = local_zone();
    assert!(report.starts_with(&zone_name(&zone)), "{report}");
    assert!(report.contains(" ("), "{report}");
}

/// The fallback: the C library's offset now, which the zone found agrees
/// with.
#[test]
fn the_c_library_offset_is_the_local_offset() {
    let now = Timestamp::now();
    let offset = c_library_offset().expect("SQLite's localtime");
    assert_eq!(offset, local_zone().to_offset(now));
}
