//! The device's time zone, for `crate::time`, which caches it and logs it.
//!
//! jiff finds the zone itself on most platforms: the `TZ` variable, then
//! `/etc/localtime` on Linux, the zone setting on Windows (mapped to its IANA
//! name), the `persist.sys.timezone` property on Android. When it finds
//! nothing it answers UTC without a word, which is what `crate::time` has to
//! avoid. Two platforms get more help here:
//!
//! - **Apple** asks CoreFoundation, where every iOS and macOS app gets its zone
//!   (it follows `TZ` as well). jiff would read `/etc/localtime`, which iOS
//!   does not use for the zone (Apple keeps that link elsewhere on the phone)
//!   and which an app's sandbox is not promised to see; the Simulator would
//!   still pass, because it reads the Mac's files. CoreFoundation hands over
//!   the zone's name and its rules (TZif), so nothing is looked up on disk.
//! - **Android** keeps its zone rules in the time zone APEX
//!   (`/apex/com.android.tzdata/etc/tz/tzdata`), which Google Play system
//!   updates refresh; jiff only looks in the older places
//!   (`/system/usr/share/zoneinfo/tzdata`, which only a full system update
//!   refreshes, and `/data/misc/zoneinfo`). The system's own clock (bionic,
//!   and so SQLite's `localtime`) reads the APEX copy, so this does too, and
//!   leaves jiff's places for a device without one: two copies a year apart
//!   can put midnight an hour apart in a zone whose rules changed.

use jiff::tz::TimeZone;

/// The zone the device is set to, and where it came from.
pub struct SystemZone {
    pub zone: TimeZone,
    /// Where the zone came from, for the log: `CoreFoundation`, `TZ or
    /// /etc/localtime`, …
    pub source: &'static str,
}

/// The device's time zone as the OS reports it now, read afresh (no cache).
/// An error says why none was found; the caller then falls back.
pub fn system_zone() -> Result<SystemZone, String> {
    #[cfg(target_vendor = "apple")]
    {
        match apple::system_zone() {
            Ok(zone) => Ok(SystemZone {
                zone,
                source: "CoreFoundation",
            }),
            Err(core_foundation) => from_jiff("TZ or /etc/localtime")
                .map_err(|jiff| format!("CoreFoundation: {core_foundation}; jiff: {jiff}")),
        }
    }
    #[cfg(target_os = "android")]
    {
        match android::system_zone() {
            Ok(zone) => Ok(SystemZone {
                zone,
                source: "persist.sys.timezone, APEX tzdata",
            }),
            Err(apex) => from_jiff("persist.sys.timezone")
                .map_err(|jiff| format!("APEX tzdata: {apex}; jiff: {jiff}")),
        }
    }
    #[cfg(target_os = "windows")]
    {
        from_jiff("Windows setting")
    }
    #[cfg(not(any(target_vendor = "apple", target_os = "android", target_os = "windows")))]
    {
        from_jiff("TZ or /etc/localtime")
    }
}

/// jiff's own detection, read afresh: jiff keeps the zone for five minutes,
/// and `crate::time` decides itself how long to keep it.
fn from_jiff(source: &'static str) -> Result<SystemZone, String> {
    jiff::tz::reset_system_time_zone_cache();
    TimeZone::try_system()
        .map(|zone| SystemZone { zone, source })
        .map_err(|error| error.to_string())
}

#[cfg(target_vendor = "apple")]
mod apple {
    use jiff::tz::{Offset, TimeZone};
    use objc2_core_foundation::{CFAbsoluteTimeGetCurrent, CFTimeZone};

    pub(super) fn system_zone() -> Result<TimeZone, String> {
        // CoreFoundation keeps the first zone it read until told to forget it,
        // so a zone changed while the app runs would never show up otherwise.
        CFTimeZone::reset_system();
        let zone = CFTimeZone::system().ok_or("CFTimeZoneCopySystem returned nothing")?;
        let name = zone.name().map(|name| name.to_string()).unwrap_or_default();
        if let Some(rules) = zone.data() {
            match TimeZone::tzif(&name, &rules.to_vec()) {
                Ok(zone) => return Ok(zone),
                Err(error) => log::warn!("time zone: CoreFoundation's rules for {name:?} did not parse: {error}"),
            }
        }
        // No usable rules: the offset in force now, right until the next change.
        let seconds = zone.seconds_from_gmt(CFAbsoluteTimeGetCurrent());
        Offset::from_seconds(seconds as i32)
            .map(TimeZone::fixed)
            .map_err(|error| format!("{name:?} at {seconds} s from UTC: {error}"))
    }
}

#[cfg(target_os = "android")]
mod android {
    use std::sync::OnceLock;

    use jiff::tz::{TimeZone, TimeZoneDatabase};

    /// Where Android 10 and later keep the zone rules (the time zone APEX),
    /// then the runtime APEX that carried them on some 10 builds.
    const TZDATA: [&str; 2] = [
        "/apex/com.android.tzdata/etc/tz/tzdata",
        "/apex/com.android.runtime/etc/tz/tzdata",
    ];

    pub(super) fn system_zone() -> Result<TimeZone, String> {
        let name = property("persist.sys.timezone")
            .ok_or("persist.sys.timezone is empty")?;
        let database = apex_database().ok_or("no tzdata in the APEX")?;
        database
            .get(&name)
            .map_err(|error| format!("{name}: {error}"))
    }

    fn apex_database() -> Option<&'static TimeZoneDatabase> {
        static DATABASE: OnceLock<Option<TimeZoneDatabase>> = OnceLock::new();
        DATABASE
            .get_or_init(|| {
                TZDATA.iter().find_map(|path| {
                    std::path::Path::new(path)
                        .is_file()
                        .then(|| TimeZoneDatabase::from_concatenated_path(path).ok())
                        .flatten()
                })
            })
            .as_ref()
    }

    fn property(name: &str) -> Option<String> {
        let name = std::ffi::CString::new(name).ok()?;
        let mut value = [0 as libc::c_char; libc::PROP_VALUE_MAX as usize];
        // SAFETY: `name` is NUL-terminated and `value` holds PROP_VALUE_MAX
        // bytes, the most bionic writes (with its terminating NUL).
        let length = unsafe { libc::__system_property_get(name.as_ptr(), value.as_mut_ptr()) };
        if length <= 0 {
            return None;
        }
        // SAFETY: bionic NUL-terminates what it wrote into `value`.
        let text = unsafe { std::ffi::CStr::from_ptr(value.as_ptr()) };
        text.to_str().ok().map(str::to_owned).filter(|text| !text.is_empty())
    }
}
