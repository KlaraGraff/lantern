//! The clock and the calendar for the whole backend, on jiff 1.x.
//!
//! Lantern keeps instants as Unix milliseconds: database rows, sync events and
//! the frontend all use them. Code that reads the clock, writes a date as text,
//! or asks which calendar day something happened on calls in here rather than
//! into a date crate (chrono is gone: unmaintained, RUSTSEC-2026-0543; audit
//! item 15, J5).
//!
//! Text this module writes is the text chrono wrote before it, character for
//! character, so rows, keys and file names that older versions wrote still read
//! and sort the same: [`rfc3339_from_ms`] for the RFC 3339 columns
//! (`computed_at`), [`ymd`] for `YYYY-MM-DD`, [`local_stamp`] for folder names.
//! [`parse_ymd`] accepts exactly what chrono's `%Y-%m-%d` accepted. `tests.rs`
//! holds chrono's own answers, written down before it left (tables, and
//! digests of long runs), and checks each function against them.
//!
//! **The device's time zone** is the part that can go quietly wrong: a date
//! library that cannot find it carries on in UTC, and every per-day count is
//! then a day off for much of the world. `platform::timezone` finds it on each
//! OS; this module reads it again at most once a minute (a zone changed while
//! the app runs shows up), falls back to the offset the C library reports when
//! nothing is found (never quietly to UTC), and [`local_zone_report`] says what
//! it found. The startup log prints that report (`time zone: Asia/Shanghai
//! (CoreFoundation)`). CI sets a device to Asia/Shanghai and checks the zone
//! found is that one: the iPhone Simulator (`e2e-ios-sim.yml`) and the Android
//! emulator (`android-smoke.yml`) read the app's log, macOS and Windows run
//! `tests::finds_the_zone_this_machine_is_set_to` (`https-tls.yml`; maple's
//! own Mac keeps its zone, and that is the one expected).

use std::sync::RwLock;
use std::time::{Duration, Instant};

use jiff::civil::DateTime;
use jiff::tz::{Offset, TimeZone};
use jiff::{Span, Timestamp};

/// A calendar day, with no time zone.
pub type Date = jiff::civil::Date;

/// How long a read of the device's zone is kept.
const ZONE_RECHECK: Duration = Duration::from_secs(60);

// ---------------------------------------------------------------------------
// Instants
// ---------------------------------------------------------------------------

/// Now, in Unix milliseconds.
pub fn now_ms() -> i64 {
    floor_ms(Timestamp::now())
}

/// Whether `ms` is an instant this module can work with (years -9999 to 9999).
pub fn is_valid_ms(ms: i64) -> bool {
    Timestamp::from_millisecond(ms).is_ok()
}

/// Unix milliseconds, rounded down as chrono's `timestamp_millis` did (jiff's
/// own `as_millisecond` rounds toward zero, which differs before 1970).
fn floor_ms(instant: Timestamp) -> i64 {
    instant.as_second() * 1_000 + i64::from(instant.subsec_nanosecond()).div_euclid(1_000_000)
}

/// Now as RFC 3339 in UTC, as chrono's `Utc::now().to_rfc3339()` wrote it:
/// `2026-12-06T01:30:00.123456789+00:00`, the fraction in 0, 3, 6 or 9 digits
/// (whatever the clock gives, trailing zero groups dropped).
pub fn now_rfc3339() -> String {
    rfc3339(Timestamp::now())
}

/// `ms` as RFC 3339 in UTC, written as [`now_rfc3339`] writes it. `None`
/// outside the years -9999 to 9999.
pub fn rfc3339_from_ms(ms: i64) -> Option<String> {
    Timestamp::from_millisecond(ms).ok().map(rfc3339)
}

fn rfc3339(instant: Timestamp) -> String {
    let at = Offset::UTC.to_datetime(instant);
    let mut text = format!(
        "{}-{:02}-{:02}T{:02}:{:02}:{:02}",
        year_text(at.year()),
        at.month(),
        at.day(),
        at.hour(),
        at.minute(),
        at.second()
    );
    let nanos = at.subsec_nanosecond();
    if nanos == 0 {
    } else if nanos % 1_000_000 == 0 {
        text.push_str(&format!(".{:03}", nanos / 1_000_000));
    } else if nanos % 1_000 == 0 {
        text.push_str(&format!(".{:06}", nanos / 1_000));
    } else {
        text.push_str(&format!(".{nanos:09}"));
    }
    text.push_str("+00:00");
    text
}

/// An RFC 3339 timestamp (`2024-06-15T12:34:56.789+00:00`, `…Z`) as Unix
/// milliseconds. Only tests read the text back today; drop the `cfg` when
/// the app needs it.
#[cfg(test)]
pub fn parse_rfc3339_ms(text: &str) -> Option<i64> {
    text.parse::<Timestamp>().ok().map(floor_ms)
}

/// An RFC 2822 date, such as an HTTP `Retry-After` date
/// (`Wed, 21 Oct 2015 07:28:00 GMT`), as Unix milliseconds. Pass it trimmed.
///
/// Every date chrono's `parse_from_rfc2822` read, this reads the same, with
/// three differences no server sends: a second of 60 reads as 59 (chrono:
/// the next minute's 00), and an offset of 24 hours or more and an unknown
/// zone name are taken (as RFC 2822 says, the latter as UTC) where chrono
/// refused them.
pub fn parse_rfc2822_ms(text: &str) -> Option<i64> {
    jiff::fmt::rfc2822::DateTimeParser::new()
        .parse_timestamp(text)
        .ok()
        .map(floor_ms)
}

// ---------------------------------------------------------------------------
// Calendar days
// ---------------------------------------------------------------------------

/// `YYYY-MM-DD`, as chrono's `%Y-%m-%d` (and `NaiveDate`'s `Display`) wrote
/// it: a four-digit year, with a sign outside 0000–9999.
pub fn ymd(date: Date) -> String {
    format!("{}-{:02}-{:02}", year_text(date.year()), date.month(), date.day())
}

/// `YYYY-MM`, as chrono's `%Y-%m` wrote it.
pub fn year_month(date: Date) -> String {
    format!("{}-{:02}", year_text(date.year()), date.month())
}

fn year_text(year: i16) -> String {
    if (0..=9999).contains(&year) {
        format!("{year:04}")
    } else {
        format!("{year:+05}")
    }
}

/// A `YYYY-MM-DD` date, read exactly as chrono's
/// `NaiveDate::parse_from_str(text, "%Y-%m-%d")` read it, so dates that older
/// versions stored and file names they wrote read the same: whitespace may
/// come before each number; the year is one to four digits, or any number of
/// digits after a `+` or `-`; month and day are one or two digits; nothing
/// may follow. Years outside -9999 to 9999, which chrono took, are `None`.
pub fn parse_ymd(text: &str) -> Option<Date> {
    let (year, rest) = year_number(text.trim_start())?;
    let (month, rest) = number(rest.strip_prefix('-')?.trim_start(), 2)?;
    let (day, rest) = number(rest.strip_prefix('-')?.trim_start(), 2)?;
    if !rest.is_empty() || !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    Date::new(i16::try_from(year).ok()?, month as i8, day as i8).ok()
}

/// chrono's year field: a sign lets it run to any length, without one it
/// stops at four digits.
fn year_number(text: &str) -> Option<(i64, &str)> {
    if let Some(digits) = text.strip_prefix('-') {
        let (value, rest) = number(digits, usize::MAX)?;
        Some((value.checked_neg()?, rest))
    } else if let Some(digits) = text.strip_prefix('+') {
        number(digits, usize::MAX)
    } else {
        number(text, 4)
    }
}

/// One to `max` ASCII digits at the start of `text`, and what follows them.
fn number(text: &str, max: usize) -> Option<(i64, &str)> {
    let length = text.bytes().take(max).take_while(u8::is_ascii_digit).count();
    if length == 0 {
        return None;
    }
    let value = text[..length].bytes().try_fold(0_i64, |value, digit| {
        value.checked_mul(10)?.checked_add(i64::from(digit - b'0'))
    })?;
    Some((value, &text[length..]))
}

/// The Monday that starts `date`'s ISO week.
pub fn monday_of_week(date: Date) -> Option<Date> {
    let back = i64::from(date.weekday().to_monday_zero_offset());
    date.checked_sub(Span::new().days(back)).ok()
}

/// Whole days from `from` to `to`; negative when `to` comes first.
pub fn days_between(from: Date, to: Date) -> i64 {
    from.until(to)
        .map(|span| i64::from(span.get_days()))
        .unwrap_or(0)
}

// ---------------------------------------------------------------------------
// A clock at a fixed offset (the reader's, as the page reports it)
// ---------------------------------------------------------------------------

/// The wall-clock date and time at `ms` on a clock `offset_seconds` east of
/// UTC. `None` for an instant or offset out of range.
pub fn civil_at_offset(ms: i64, offset_seconds: i32) -> Option<DateTime> {
    let offset = Offset::from_seconds(offset_seconds).ok()?;
    Some(offset.to_datetime(Timestamp::from_millisecond(ms).ok()?))
}

/// The Unix milliseconds of the midnight that starts `date` on a clock
/// `offset_seconds` east of UTC.
pub fn midnight_ms_at_offset(date: Date, offset_seconds: i32) -> Option<i64> {
    let offset = Offset::from_seconds(offset_seconds).ok()?;
    offset.to_timestamp(date.at(0, 0, 0, 0)).ok().map(floor_ms)
}

// ---------------------------------------------------------------------------
// The device's own clock
// ---------------------------------------------------------------------------

/// Today's date where the device is.
pub fn today() -> Date {
    local_zone().to_datetime(Timestamp::now()).date()
}

/// The date where the device is (in its zone now) at the instant `ms`.
/// `None` outside the years -9999 to 9999.
pub fn local_date_of_ms(ms: i64) -> Option<Date> {
    let instant = Timestamp::from_millisecond(ms).ok()?;
    Some(local_zone().to_datetime(instant).date())
}

/// Now on the device's clock as `20261206-013000.123`, as chrono's
/// `Local::now().format("%Y%m%d-%H%M%S%.3f")` wrote it.
pub fn local_stamp() -> String {
    local_stamp_at(Timestamp::now())
}

fn local_stamp_at(instant: Timestamp) -> String {
    let at = local_zone().to_datetime(instant);
    format!(
        "{}{:02}{:02}-{:02}{:02}{:02}.{:03}",
        year_text(at.year()),
        at.month(),
        at.day(),
        at.hour(),
        at.minute(),
        at.second(),
        at.subsec_nanosecond() / 1_000_000
    )
}

struct LocalZone {
    zone: TimeZone,
    report: String,
    /// No zone was found and `zone` is the fallback.
    fallback: bool,
    read_at: Instant,
}

static LOCAL_ZONE: RwLock<Option<LocalZone>> = RwLock::new(None);

/// The device's time zone, read from the OS at most once a minute.
pub fn local_zone() -> TimeZone {
    cached_local_zone(|zone| zone.zone.clone())
}

/// What [`local_zone`] found and where from, for the log: `Asia/Shanghai
/// (CoreFoundation)`, or `UTC+08:00, from the C library (… why the zone was
/// not found)`.
pub fn local_zone_report() -> String {
    cached_local_zone(|zone| zone.report.clone())
}

fn cached_local_zone<T>(read: impl Fn(&LocalZone) -> T) -> T {
    {
        let cached = LOCAL_ZONE.read().unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(zone) = cached.as_ref().filter(|zone| zone.read_at.elapsed() < ZONE_RECHECK) {
            return read(zone);
        }
    }
    let fresh = read_local_zone();
    let value = read(&fresh);
    let mut cached = LOCAL_ZONE.write().unwrap_or_else(|poisoned| poisoned.into_inner());
    let previous = cached.as_ref().map(|previous| previous.report.as_str());
    if previous != Some(fresh.report.as_str()) {
        if fresh.fallback {
            log::warn!("time zone: {}", fresh.report);
        } else if let Some(previous) = previous {
            log::info!("time zone: now {} (was {previous})", fresh.report);
        }
    }
    *cached = Some(fresh);
    value
}

fn read_local_zone() -> LocalZone {
    let read_at = Instant::now();
    match crate::platform::timezone::system_zone() {
        Ok(found) => LocalZone {
            report: format!("{} ({})", zone_name(&found.zone), found.source),
            zone: found.zone,
            fallback: false,
            read_at,
        },
        Err(why) => {
            // The C library's localtime knows the offset even where no zone
            // rules could be read. It is the offset now: right until the next
            // DST change, and an hour out for past instants on the other side
            // of one (a reading day counted near midnight can land on the day
            // before). UTC would be wrong all year; the log warns either way.
            let (zone, from) = match c_library_offset() {
                Some(offset) => (TimeZone::fixed(offset), "from the C library"),
                None => (TimeZone::UTC, "nothing else to go on"),
            };
            LocalZone {
                report: format!("{}, {from} (no zone found: {why})", zone_name(&zone)),
                zone,
                fallback: true,
                read_at,
            }
        }
    }
}

/// The zone's IANA name, or its offset now when it has none.
fn zone_name(zone: &TimeZone) -> String {
    match zone.iana_name() {
        Some(name) => name.to_string(),
        None => format!("UTC{}", zone.to_offset(Timestamp::now())),
    }
}

/// The local offset the C library's `localtime` reports now, asked through
/// SQLite's `localtime` modifier, the one portable way to reach it here.
fn c_library_offset() -> Option<Offset> {
    let connection = rusqlite::Connection::open_in_memory().ok()?;
    let seconds: i64 = connection
        .query_row(
            "SELECT CAST(strftime('%s', 'now', 'localtime') AS INTEGER)
                  - CAST(strftime('%s', 'now') AS INTEGER)",
            [],
            |row| row.get(0),
        )
        .ok()?;
    Offset::from_seconds(i32::try_from(seconds).ok()?).ok()
}

#[cfg(test)]
pub(crate) mod tests;
