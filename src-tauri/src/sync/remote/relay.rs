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
//! - **Which device relays** ([`Election`]): with several Apple devices that
//!   have both switches on, one relays and the rest stay ordinary iCloud
//!   members; two writers of the same file in an iCloud folder would make
//!   iCloud keep conflict copies. Each such device writes a heartbeat,
//!   `devices/<id>.relay.json`, in the iCloud folder. The name is not a
//!   device manifest's, so the heartbeat never travels to the drive and older
//!   versions skip it. Among the heartbeats seen in the last
//!   [`RELAY_FRESH_MS`], a Mac goes before an iPhone (a phone relays only
//!   while it is open), then the lowest device id. When the relay goes quiet,
//!   the next one takes over; when it comes back, it takes over again, after
//!   [`RELAY_HANDOVER_MS`] so that its heartbeat reaches the one relaying
//!   now and that one stops first ([`Election`]). A heartbeat counts as
//!   fresh by its own time or, when the clocks disagree, because this device
//!   saw it change lately.
//! - **Which way a device's files go** ([`Home`]): each device writes its
//!   files through one channel, its home, and the relay only ever carries
//!   them *away* from it: an iCloud device's files go up to the drive and are
//!   never written back into the iCloud folder, where their owner appends to
//!   them; a drive device's files come down and are never sent up. A device
//!   with a heartbeat here is at home in iCloud; otherwise its manifest says
//!   ([`home_from_manifest`]).

use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::paths::FileKind;

/// A heartbeat older than this does not count: that device is not relaying.
pub const RELAY_FRESH_MS: i64 = 30 * 60 * 1000;
/// How often a relaying (or standby) device rewrites its heartbeat.
pub const RELAY_HEARTBEAT_MS: i64 = 5 * 60 * 1000;
/// A device that is elected while another one relays waits this long before
/// it starts, so that the other one hears of it through iCloud and stops.
pub const RELAY_HANDOVER_MS: i64 = 3 * 60 * 1000;

const HEARTBEAT_SUFFIX: &str = ".relay.json";

/// One device that has both switches on.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RelayCandidate {
    pub device_uuid: String,
    pub name: String,
    pub platform: String,
    /// Unix millis of the heartbeat.
    pub last_seen: i64,
    /// It was relaying when it wrote this. A device elected while none of
    /// the others is relaying starts at once.
    #[serde(default = "assume_relaying")]
    pub active: bool,
}

fn assume_relaying() -> bool {
    true
}

impl RelayCandidate {
    /// Lower goes first: a Mac, then anything else; then the device id.
    fn rank(&self) -> (u8, &str) {
        (
            u8::from(self.platform != "macos"),
            self.device_uuid.as_str(),
        )
    }
}

pub fn heartbeat_path(sync_dir: &Path, device_uuid: &str) -> PathBuf {
    sync_dir
        .join("devices")
        .join(format!("{device_uuid}{HEARTBEAT_SUFFIX}"))
}

/// Write this device's heartbeat (temp + rename).
pub fn write_heartbeat(sync_dir: &Path, me: &RelayCandidate) -> std::io::Result<()> {
    let path = heartbeat_path(sync_dir, &me.device_uuid);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let temp = path.with_file_name(format!(".{}{HEARTBEAT_SUFFIX}.tmp", me.device_uuid));
    fs::write(
        &temp,
        serde_json::to_vec(me).map_err(std::io::Error::other)?,
    )?;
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

/// The device that goes first: this one or one of `others`.
fn first(others: &[RelayCandidate], me: &RelayCandidate) -> RelayCandidate {
    others
        .iter()
        .filter(|c| c.device_uuid != me.device_uuid)
        .chain(std::iter::once(me))
        .min_by(|a, b| a.rank().cmp(&b.rank()))
        .cloned()
        .unwrap_or_else(|| me.clone())
}

/// The order alone, with freshness by each heartbeat's own time.
#[cfg(test)]
fn elect(candidates: &[RelayCandidate], me: &RelayCandidate, now_ms: i64) -> RelayCandidate {
    let fresh: Vec<RelayCandidate> = candidates
        .iter()
        .filter(|c| now_ms - c.last_seen <= RELAY_FRESH_MS)
        .cloned()
        .collect();
    first(&fresh, me)
}

/// Who relays, pass after pass: the choice of [`elect`], with the handover
/// wait and freshness as seen from this device.
#[derive(Debug, Default)]
pub struct Election {
    /// Per device id: the heartbeat's `last_seen` as last read, and when
    /// (by this device's clock) it was last seen to change.
    seen: std::collections::BTreeMap<String, (i64, Option<i64>)>,
    /// When this device was first elected while another one was relaying.
    elected_since: Option<i64>,
    /// This device relayed on its last pass.
    active: bool,
}

impl Election {
    /// The device that relays this pass: this one, or the one to wait for.
    pub fn decide(
        &mut self,
        candidates: &[RelayCandidate],
        me: &RelayCandidate,
        now_ms: i64,
    ) -> RelayCandidate {
        for c in candidates {
            match self.seen.get_mut(&c.device_uuid) {
                Some((value, changed_at)) if *value != c.last_seen => {
                    *value = c.last_seen;
                    *changed_at = Some(now_ms);
                }
                Some(_) => {}
                None => {
                    self.seen.insert(c.device_uuid.clone(), (c.last_seen, None));
                }
            }
        }
        let fresh: Vec<RelayCandidate> = candidates
            .iter()
            .filter(|c| c.device_uuid != me.device_uuid)
            .filter(|c| {
                let by_its_clock = now_ms - c.last_seen <= RELAY_FRESH_MS
                    && c.last_seen - now_ms <= RELAY_FRESH_MS;
                let seen_changing = self
                    .seen
                    .get(&c.device_uuid)
                    .and_then(|(_, changed_at)| *changed_at)
                    .is_some_and(|at| now_ms - at <= RELAY_FRESH_MS);
                by_its_clock || seen_changing
            })
            .cloned()
            .collect();
        let winner = first(&fresh, me);
        let winner = if winner.device_uuid != me.device_uuid {
            self.elected_since = None;
            winner
        } else if let (false, Some(relaying)) = (
            self.active,
            fresh
                .iter()
                .filter(|c| c.active)
                .min_by(|a, b| a.rank().cmp(&b.rank())),
        ) {
            // Another device is relaying: give it time to hear of this one
            // and stop.
            let since = *self.elected_since.get_or_insert(now_ms);
            if now_ms - since >= RELAY_HANDOVER_MS {
                me.clone()
            } else {
                relaying.clone()
            }
        } else {
            me.clone()
        };
        self.active = winner.device_uuid == me.device_uuid;
        if self.active {
            self.elected_since = None;
        }
        winner
    }
}

/// The channel a device writes its files through.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Home {
    Icloud,
    Drive,
}

/// A device's home from its manifest: a note that it moved to the drive, or
/// the channel it names; a manifest from before `via` by its platform (an
/// Apple device then synced through iCloud only). `None`: unreadable.
pub fn home_from_manifest(bytes: &[u8]) -> Option<Home> {
    #[derive(Deserialize)]
    struct Manifest {
        platform: String,
        #[serde(default)]
        via: Option<String>,
        #[serde(default)]
        moved_to: Option<String>,
    }
    let manifest: Manifest = serde_json::from_slice(bytes).ok()?;
    if manifest.moved_to.is_some() {
        return Some(Home::Drive);
    }
    match manifest.via.as_deref() {
        Some("webdav") => Some(Home::Drive),
        Some("icloud") => Some(Home::Icloud),
        Some(_) => None,
        None if matches!(manifest.platform.as_str(), "macos" | "ios") => Some(Home::Icloud),
        None => Some(Home::Drive),
    }
}

/// The device that imported an export, from the header of the snapshot it
/// published under a derived id (`Snapshot::imported_by`). `None`: not an
/// import, from a build before the header, or unreadable.
pub fn importer_from_snapshot(bytes: &[u8]) -> Option<Uuid> {
    #[derive(Deserialize)]
    struct Header {
        #[serde(default)]
        imported_by: Option<String>,
    }
    let header: Header = serde_json::from_slice(bytes).ok()?;
    Uuid::parse_str(header.imported_by.as_deref()?).ok()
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
            active: true,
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
        let quiet_mac = candidate(
            "00000000-0000-4000-8000-00000000000a",
            "macos",
            NOW - RELAY_FRESH_MS - 1,
        );
        assert_eq!(elect(std::slice::from_ref(&quiet_mac), &phone, NOW), phone);
        let back = RelayCandidate {
            last_seen: NOW,
            ..quiet_mac
        };
        assert_eq!(elect(std::slice::from_ref(&phone), &back, NOW), back);
        assert_eq!(elect(std::slice::from_ref(&back), &phone, NOW), back);
    }

    #[test]
    fn a_device_elected_while_another_relays_waits_for_the_handover() {
        let phone = candidate("00000000-0000-4000-8000-000000000001", "ios", NOW);
        let mac = candidate("00000000-0000-4000-8000-00000000000a", "macos", NOW);
        // Alone, the Mac starts at once.
        assert_eq!(Election::default().decide(&[], &mac, NOW), mac);
        // With the iPhone relaying, it waits, then takes over and stays.
        let mut election = Election::default();
        assert_eq!(
            election.decide(std::slice::from_ref(&phone), &mac, NOW),
            phone
        );
        assert_eq!(
            election.decide(
                std::slice::from_ref(&phone),
                &mac,
                NOW + RELAY_HANDOVER_MS - 1
            ),
            phone
        );
        assert_eq!(
            election.decide(std::slice::from_ref(&phone), &mac, NOW + RELAY_HANDOVER_MS),
            mac
        );
        assert_eq!(
            election.decide(
                std::slice::from_ref(&phone),
                &mac,
                NOW + RELAY_HANDOVER_MS + 1
            ),
            mac
        );
        // The iPhone steps down as soon as it sees the Mac.
        let mut phone_side = Election::default();
        assert_eq!(phone_side.decide(&[], &phone, NOW), phone);
        assert_eq!(
            phone_side.decide(std::slice::from_ref(&mac), &phone, NOW),
            mac
        );
    }

    #[test]
    fn a_device_elected_while_the_others_stand_by_starts_at_once() {
        let standby = RelayCandidate {
            active: false,
            ..candidate("00000000-0000-4000-8000-000000000001", "ios", NOW)
        };
        let mac = candidate("00000000-0000-4000-8000-00000000000a", "macos", NOW);
        assert_eq!(
            Election::default().decide(std::slice::from_ref(&standby), &mac, NOW),
            mac
        );
        // A heartbeat from before the field counts as relaying.
        let old: RelayCandidate = serde_json::from_str(
            r#"{"device_uuid":"d","name":"n","platform":"ios","last_seen":1}"#,
        )
        .unwrap();
        assert!(old.active);
    }

    #[test]
    fn a_heartbeat_from_a_clock_far_behind_counts_once_it_is_seen_to_change() {
        let phone = candidate("00000000-0000-4000-8000-000000000001", "ios", NOW);
        // The Mac's clock is an hour behind.
        let behind = NOW - 2 * RELAY_FRESH_MS;
        let mut election = Election::default();
        let mac = candidate("00000000-0000-4000-8000-00000000000a", "macos", behind);
        assert_eq!(
            election.decide(std::slice::from_ref(&mac), &phone, NOW),
            phone
        );
        let later = RelayCandidate {
            last_seen: behind + RELAY_HEARTBEAT_MS,
            ..mac.clone()
        };
        assert_eq!(
            election.decide(
                std::slice::from_ref(&later),
                &phone,
                NOW + RELAY_HEARTBEAT_MS
            ),
            later
        );
        // Quiet for longer than the fresh window: not relaying any more.
        let quiet = NOW + RELAY_HEARTBEAT_MS + RELAY_FRESH_MS + 1;
        assert_eq!(
            election.decide(std::slice::from_ref(&later), &phone, quiet),
            phone
        );
    }

    #[test]
    fn a_home_comes_from_the_manifest() {
        let m = |json: &str| home_from_manifest(json.as_bytes());
        assert_eq!(m(r#"{"platform":"ios","via":"webdav"}"#), Some(Home::Drive));
        assert_eq!(
            m(r#"{"platform":"windows","via":"icloud"}"#),
            Some(Home::Icloud)
        );
        assert_eq!(
            m(r#"{"platform":"macos","via":"icloud","moved_to":"webdav"}"#),
            Some(Home::Drive)
        );
        assert_eq!(m(r#"{"platform":"macos"}"#), Some(Home::Icloud));
        assert_eq!(m(r#"{"platform":"ios"}"#), Some(Home::Icloud));
        assert_eq!(m(r#"{"platform":"windows"}"#), Some(Home::Drive));
        assert_eq!(m(r#"{"platform":"android"}"#), Some(Home::Drive));
        assert_eq!(m(r#"{"platform":"ios","via":"carrier pigeon"}"#), None);
        assert_eq!(m("not json"), None);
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
        fs::write(
            dir.path()
                .join("devices")
                .join(format!("{}.json", me.device_uuid)),
            "{}",
        )
        .unwrap();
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
        assert_eq!(
            progress(FileKind::Snapshot, snapshot).as_deref(),
            Some("01H")
        );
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
