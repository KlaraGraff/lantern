//! Relaying between iCloud and the cloud drive, for an Apple device with both
//! switches on (`docs/impls/sync-channel-switches.md`, phase 2).
//!
//! Such a device keeps its iCloud folder, and the transfer runs on that same
//! folder. Its own files and the shared content follow the usual rules. The
//! one new rule is for *other* devices' logs, snapshots and manifests, which
//! the plain transfer only ever brings down: here a device that syncs through
//! one channel only has its files carried to the other one, the newer copy
//! over the older and nothing deleted. This module holds the two pieces that
//! rule needs:
//!
//! - **How far a copy has got** ([`progress`]): the last event id of a log,
//!   the event id a snapshot covers up to, a manifest's `last_seen`. Event ids
//!   are ULIDs, so they sort by time. A copy whose progress cannot be read (an
//!   empty log, a file cut short) is never copied over anything, nor anything
//!   over it.
//! - **Which device relays** ([`elect`]): with several Apple devices that
//!   have both switches on, one relays and the rest stay ordinary iCloud
//!   members; two writers of the same file in an iCloud folder would make
//!   iCloud keep conflict copies. Each such device writes a heartbeat,
//!   `devices/<id>.relay.json`, in the iCloud folder. The name is not a
//!   device manifest's, so the heartbeat never travels to the drive and older
//!   versions skip it. Among the heartbeats seen in the last
//!   [`RELAY_FRESH_MS`], a Mac goes before an iPhone (a phone relays only
//!   while it is open), then the lowest device id. When the relay goes quiet,
//!   the next one takes over; when it comes back, it takes over again.

use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::paths::FileKind;

/// A heartbeat older than this does not count: that device is not relaying.
pub const RELAY_FRESH_MS: i64 = 30 * 60 * 1000;
/// How often a relaying (or standby) device rewrites its heartbeat.
pub const RELAY_HEARTBEAT_MS: i64 = 5 * 60 * 1000;

const HEARTBEAT_SUFFIX: &str = ".relay.json";

/// One device that has both switches on.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RelayCandidate {
    pub device_uuid: String,
    pub name: String,
    pub platform: String,
    /// Unix millis of the heartbeat.
    pub last_seen: i64,
}

impl RelayCandidate {
    /// Lower goes first: a Mac, then anything else; then the device id.
    fn rank(&self) -> (u8, &str) {
        (u8::from(self.platform != "macos"), self.device_uuid.as_str())
    }
}

pub fn heartbeat_path(sync_dir: &Path, device_uuid: &str) -> PathBuf {
    sync_dir.join("devices").join(format!("{device_uuid}{HEARTBEAT_SUFFIX}"))
}

/// Write this device's heartbeat (temp + rename).
pub fn write_heartbeat(sync_dir: &Path, me: &RelayCandidate) -> std::io::Result<()> {
    let path = heartbeat_path(sync_dir, &me.device_uuid);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let temp = path.with_file_name(format!(".{}{HEARTBEAT_SUFFIX}.tmp", me.device_uuid));
    fs::write(&temp, serde_json::to_vec(me).map_err(std::io::Error::other)?)?;
    fs::rename(temp, path)
}

/// Remove this device's heartbeat (the drive switch went off). Best effort.
pub fn remove_heartbeat(sync_dir: &Path, device_uuid: &str) {
    let _ = fs::remove_file(heartbeat_path(sync_dir, device_uuid));
}

/// Every readable heartbeat in the folder. One whose file name and content
/// disagree is skipped.
pub fn read_candidates(sync_dir: &Path) -> Vec<RelayCandidate> {
    let Ok(entries) = fs::read_dir(sync_dir.join("devices")) else {
        return Vec::new();
    };
    entries
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let name = entry.file_name().to_str()?.to_string();
            let stem = name.strip_suffix(HEARTBEAT_SUFFIX)?;
            if stem.starts_with('.') {
                return None;
            }
            let bytes = fs::read(entry.path()).ok()?;
            if bytes.len() > 64 * 1024 {
                return None;
            }
            let candidate: RelayCandidate = serde_json::from_slice(&bytes).ok()?;
            (candidate.device_uuid == stem).then_some(candidate)
        })
        .collect()
}

/// The device that relays: this one or a fresh candidate that goes first.
pub fn elect(candidates: &[RelayCandidate], me: &RelayCandidate, now_ms: i64) -> RelayCandidate {
    candidates
        .iter()
        .filter(|c| c.device_uuid != me.device_uuid && now_ms - c.last_seen <= RELAY_FRESH_MS)
        .chain(std::iter::once(me))
        .min_by(|a, b| a.rank().cmp(&b.rank()))
        .cloned()
        .unwrap_or_else(|| me.clone())
}

/// How far one copy of a device file has got, comparable between two copies
/// of the same file. `None`: unknown, never copied either way.
pub fn progress(kind: FileKind, bytes: &[u8]) -> Option<String> {
    #[derive(Deserialize)]
    struct Id {
        id: String,
    }
    #[derive(Deserialize)]
    struct Seen {
        last_seen: i64,
    }
    match kind {
        FileKind::Log => {
            // Whole lines only: the writer may be appending.
            let whole = &bytes[..bytes.iter().rposition(|&b| b == b'\n')? + 1];
            let last = whole
                .split(|&b| b == b'\n')
                .rev()
                .find(|line| !line.iter().all(u8::is_ascii_whitespace))?;
            let id = serde_json::from_slice::<Id>(last).ok()?.id;
            (!id.is_empty()).then_some(id)
        }
        FileKind::Snapshot => {
            let id = serde_json::from_slice::<Id>(bytes).ok()?.id;
            (!id.is_empty()).then_some(id)
        }
        // Zero-padded so that the strings sort like the numbers.
        FileKind::Manifest => serde_json::from_slice::<Seen>(bytes)
            .ok()
            .filter(|seen| seen.last_seen >= 0)
            .map(|seen| format!("{:020}", seen.last_seen)),
        _ => None,
    }
}

/// Which way a relayed file goes, given both copies' progress.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Newer {
    Here,
    There,
    Same,
    /// One side unknown: leave both alone.
    Unknown,
}

pub fn newer(here: Option<&str>, there: Option<&str>) -> Newer {
    match (here, there) {
        (Some(a), Some(b)) if a > b => Newer::Here,
        (Some(a), Some(b)) if a < b => Newer::There,
        (Some(_), Some(_)) => Newer::Same,
        _ => Newer::Unknown,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn candidate(id: &str, platform: &str, last_seen: i64) -> RelayCandidate {
        RelayCandidate {
            device_uuid: id.to_string(),
            name: id.to_string(),
            platform: platform.to_string(),
            last_seen,
        }
    }

    const NOW: i64 = 10 * RELAY_FRESH_MS;

    #[test]
    fn a_mac_relays_before_a_phone_then_the_lowest_id() {
        let phone = candidate("00000000-0000-4000-8000-000000000001", "ios", NOW);
        let mac_b = candidate("00000000-0000-4000-8000-00000000000b", "macos", NOW);
        let mac_a = candidate("00000000-0000-4000-8000-00000000000a", "macos", NOW);
        assert_eq!(elect(&[mac_b.clone(), mac_a.clone()], &phone, NOW), mac_a);
        assert_eq!(elect(&[phone.clone(), mac_a.clone()], &mac_b, NOW), mac_a);
        assert_eq!(elect(std::slice::from_ref(&phone), &mac_b, NOW), mac_b);
        assert_eq!(elect(&[], &phone, NOW), phone);
    }

    #[test]
    fn a_quiet_relay_is_replaced_and_takes_over_again_when_back() {
        let phone = candidate("00000000-0000-4000-8000-000000000001", "ios", NOW);
        let quiet_mac = candidate("00000000-0000-4000-8000-00000000000a", "macos", NOW - RELAY_FRESH_MS - 1);
        assert_eq!(elect(std::slice::from_ref(&quiet_mac), &phone, NOW), phone);
        let back = RelayCandidate { last_seen: NOW, ..quiet_mac };
        assert_eq!(elect(std::slice::from_ref(&phone), &back, NOW), back);
        assert_eq!(elect(std::slice::from_ref(&back), &phone, NOW), back);
    }

    #[test]
    fn heartbeats_round_trip_and_mismatched_names_are_skipped() {
        let dir = tempfile::tempdir().unwrap();
        let me = candidate("00000000-0000-4000-8000-00000000000a", "macos", NOW);
        write_heartbeat(dir.path(), &me).unwrap();
        // A copy under another device's name (an iCloud conflict copy, a
        // hand edit) is not that device.
        fs::copy(
            heartbeat_path(dir.path(), &me.device_uuid),
            heartbeat_path(dir.path(), "00000000-0000-4000-8000-00000000000b"),
        )
        .unwrap();
        fs::write(dir.path().join("devices").join(format!("{}.json", me.device_uuid)), "{}").unwrap();
        assert_eq!(read_candidates(dir.path()), vec![me.clone()]);
        remove_heartbeat(dir.path(), &me.device_uuid);
        assert_eq!(read_candidates(dir.path()), vec![]);
    }

    #[test]
    fn a_heartbeat_is_not_a_file_the_transfer_carries() {
        let own = uuid::Uuid::parse_str("00000000-0000-4000-8000-00000000000a").unwrap();
        let name = format!("{own}{HEARTBEAT_SUFFIX}");
        assert_eq!(super::super::paths::classify("devices", &name, &own), None);
    }

    #[test]
    fn progress_reads_the_last_whole_event_of_a_log() {
        let log = b"{\"id\":\"01A\",\"ts\":1}\n{\"id\":\"01B\",\"ts\":2}\n{\"id\":\"01C\"";
        assert_eq!(progress(FileKind::Log, log).as_deref(), Some("01B"));
        assert_eq!(progress(FileKind::Log, b""), None);
        assert_eq!(progress(FileKind::Log, b"{\"id\":\"01C\""), None);
        assert_eq!(progress(FileKind::Log, b"not json\n"), None);
    }

    #[test]
    fn progress_of_snapshots_and_manifests() {
        let snapshot = br#"{"v":1,"device":"d","id":"01H","generated_at":5,"state":{}}"#;
        assert_eq!(progress(FileKind::Snapshot, snapshot).as_deref(), Some("01H"));
        let early = progress(FileKind::Manifest, br#"{"last_seen":9}"#);
        let late = progress(FileKind::Manifest, br#"{"last_seen":10}"#);
        assert_eq!(newer(late.as_deref(), early.as_deref()), Newer::Here);
        assert_eq!(progress(FileKind::Book, b"x"), None);
    }

    #[test]
    fn unknown_progress_moves_nothing() {
        assert_eq!(newer(Some("01B"), Some("01A")), Newer::Here);
        assert_eq!(newer(Some("01A"), Some("01B")), Newer::There);
        assert_eq!(newer(Some("01A"), Some("01A")), Newer::Same);
        assert_eq!(newer(None, Some("01A")), Newer::Unknown);
        assert_eq!(newer(Some("01A"), None), Newer::Unknown);
    }
}
