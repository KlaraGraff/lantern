use std::sync::Mutex;

use super::*;

/// Two devices sharing one store is the whole point, so the fake is shared
/// by reference and counts nothing it does not need to.
#[derive(Default)]
struct FakeStore {
    name: &'static str,
    items: Mutex<BTreeMap<String, Vec<u8>>>,
}

impl RecordStore for FakeStore {
    fn name(&self) -> &'static str {
        if self.name.is_empty() {
            "fake"
        } else {
            self.name
        }
    }

    fn list(&self) -> Result<Vec<(String, Vec<u8>)>, StoreError> {
        Ok(self
            .items
            .lock()
            .unwrap()
            .iter()
            .map(|(id, data)| (id.clone(), data.clone()))
            .collect())
    }

    fn put(&self, id: &str, data: &[u8]) -> Result<(), StoreError> {
        self.items
            .lock()
            .unwrap()
            .insert(id.to_string(), data.to_vec());
        Ok(())
    }

    fn delete(&self, id: &str) -> Result<(), StoreError> {
        self.items.lock().unwrap().remove(id);
        Ok(())
    }
}

struct Device {
    _dir: tempfile::TempDir,
    db: Db,
    secrets: Secrets,
    id: String,
}

impl Device {
    fn new() -> Self {
        let dir = tempfile::TempDir::new().unwrap();
        let db = Db::init(dir.path()).unwrap();
        router::ensure_default_ai_profile(&db).unwrap();
        Self {
            _dir: dir,
            db,
            secrets: Secrets::init_in_memory().unwrap(),
            id: uuid::Uuid::new_v4().to_string(),
        }
    }

    fn sync(&self, store: &dyn RecordStore) -> Outcome {
        // Edits are dated when a pass first sees them, in milliseconds; two
        // passes in the same millisecond would tie and fall to the device
        // id, so the order the test wrote would not decide. Wait for the
        // clock itself to move on: a fixed sleep is not enough where the
        // clock is coarser than the sleep (Windows).
        let start = chrono::Utc::now().timestamp_millis();
        while chrono::Utc::now().timestamp_millis() <= start {
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
        reconcile(&self.db, &self.secrets, store, &self.id).unwrap()
    }

    fn add_profile(&self, label: &str, key: &str) -> (String, String) {
        let profile = router::create_profile(
            &self.db,
            label.to_string(),
            "custom".to_string(),
            "api_key".to_string(),
            Some("https://gateway.example/v1".to_string()),
            "model-a".to_string(),
            0.3,
            None,
            false,
            None,
            true,
        )
        .unwrap();
        let credential = router::add_credential(
            &self.db,
            &self.secrets,
            profile.id.clone(),
            "Main".to_string(),
            key.to_string(),
        )
        .unwrap();
        (profile.id, credential.id)
    }

    fn profile_id_of(&self, credential: &str) -> String {
        self.db
            .reader()
            .query_row(
                "SELECT profile_id FROM ai_credentials WHERE id = ?1",
                params![credential],
                |row| row.get(0),
            )
            .unwrap()
    }

    fn labels(&self) -> Vec<String> {
        let mut labels: Vec<String> = router::list_profiles(&self.db)
            .unwrap()
            .into_iter()
            .map(|profile| profile.label)
            .collect();
        labels.sort();
        labels
    }

    fn key_of(&self, credential_id: &str) -> Option<String> {
        self.secrets
            .get(&format!("ai_api_key/{credential_id}"))
            .unwrap()
    }

    fn set_setting(&self, key: &str, value: &str) {
        self.db
            .conn
            .lock()
            .unwrap()
            .execute(
                "INSERT INTO settings (key, value) VALUES (?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![key, value],
            )
            .unwrap();
    }

    fn setting(&self, key: &str) -> Option<String> {
        self.db
            .reader()
            .query_row(
                "SELECT value FROM settings WHERE key = ?1",
                params![key],
                |row| row.get(0),
            )
            .optional()
            .unwrap()
    }
}

#[test]
fn a_key_entered_on_one_device_arrives_with_its_service_on_another() {
    let store = FakeStore::default();
    let mac = Device::new();
    let phone = Device::new();
    let (_, credential) = mac.add_profile("Gateway", "sk-test-1111");

    assert_eq!(mac.sync(&store).uploaded, 1, "the seed stays home");
    phone.sync(&store);

    assert_eq!(phone.labels(), vec!["Gateway".to_string()], "seed replaced");
    assert_eq!(phone.key_of(&credential).as_deref(), Some("sk-test-1111"));
    let views = router::list_credentials(&phone.db, None).unwrap();
    assert_eq!(views.len(), 1);
    assert_eq!(views[0].masked_suffix, router::suffix("sk-test-1111"));

    // Nothing left to do on either side.
    assert_eq!(mac.sync(&store), Outcome::default());
    assert_eq!(phone.sync(&store), Outcome::default());
}

#[test]
fn replacing_and_deleting_a_key_follow_to_the_other_device() {
    let store = FakeStore::default();
    let mac = Device::new();
    let phone = Device::new();
    let (profile, credential) = mac.add_profile("Gateway", "sk-test-1111");
    mac.sync(&store);
    phone.sync(&store);

    router::replace_credential(&phone.db, &phone.secrets, &credential, "sk-test-2222").unwrap();
    phone.sync(&store);
    mac.sync(&store);
    assert_eq!(mac.key_of(&credential).as_deref(), Some("sk-test-2222"));

    router::delete_credential(&mac.db, &mac.secrets, &credential).unwrap();
    mac.sync(&store);
    phone.sync(&store);
    assert_eq!(phone.key_of(&credential), None);
    assert!(router::list_credentials(&phone.db, Some(&profile))
        .unwrap()
        .is_empty());
}

#[test]
fn deleting_a_service_deletes_it_everywhere() {
    let store = FakeStore::default();
    let mac = Device::new();
    let phone = Device::new();
    let (profile, credential) = mac.add_profile("Gateway", "sk-test-1111");
    mac.add_profile("Second", "sk-test-3333");
    mac.sync(&store);
    phone.sync(&store);

    router::delete_profile(&phone.db, &phone.secrets, &profile).unwrap();
    assert_eq!(phone.sync(&store).deleted_remote, 1);
    assert_eq!(mac.sync(&store).deleted_here, 1);
    assert_eq!(
        mac.labels(),
        vec!["DeepSeek".to_string(), "Second".to_string()]
    );
    assert_eq!(mac.key_of(&credential), None);
}

#[test]
fn an_empty_store_after_a_sync_is_a_reset_not_a_mass_delete() {
    let store = FakeStore::default();
    let mac = Device::new();
    mac.add_profile("Gateway", "sk-test-1111");
    mac.sync(&store);

    store.items.lock().unwrap().clear();
    let outcome = mac.sync(&store);

    assert_eq!(outcome.deleted_here, 0);
    assert_eq!(outcome.uploaded, 1);
    assert_eq!(
        mac.labels(),
        vec!["DeepSeek".to_string(), "Gateway".to_string()]
    );
}

#[test]
fn a_record_this_version_cannot_read_is_left_alone() {
    let store = FakeStore::default();
    let mac = Device::new();
    let future = br#"{"v":2,"data":{"label":"From a newer Lantern"}}"#.to_vec();
    let damaged = b"not json".to_vec();
    store.put("ai.profile.damaged", &damaged).unwrap();
    store.put("ai.profile.future", &future).unwrap();
    store.put("something.else", b"{}").unwrap();

    mac.sync(&store);

    assert_eq!(mac.labels(), vec!["DeepSeek".to_string()]);
    let items = store.items.lock().unwrap();
    assert_eq!(items.get("ai.profile.future"), Some(&future));
    assert_eq!(items.get("ai.profile.damaged"), Some(&damaged));
    assert!(items.contains_key("something.else"));
}

#[test]
fn model_choice_embedding_and_read_aloud_travel_with_their_keys() {
    let store = FakeStore::default();
    let mac = Device::new();
    let phone = Device::new();
    let (profile, _) = mac.add_profile("Gateway", "sk-test-1111");
    mac.set_setting("ai_reading_profile_id", &profile);
    mac.set_setting("ai_embedding_endpoint", "https://embed.example/v1");
    mac.secrets.set(EMBEDDING_SECRET_REF, "sk-embed").unwrap();
    mac.set_setting("tts_base_url", "https://tts.example/v1");
    mac.secrets.set(TTS_SECRET, "sk-tts").unwrap();
    mac.set_setting("tts_cache_passages", "true");

    mac.sync(&store);
    phone.sync(&store);

    assert_eq!(phone.setting("ai_reading_profile_id"), Some(profile));
    assert_eq!(
        phone.setting("ai_embedding_endpoint").as_deref(),
        Some("https://embed.example/v1")
    );
    assert_eq!(
        phone.secrets.get(EMBEDDING_SECRET_REF).unwrap().as_deref(),
        Some("sk-embed")
    );
    assert_eq!(
        phone.secrets.get(TTS_SECRET).unwrap().as_deref(),
        Some("sk-tts")
    );
    assert_eq!(
        phone.setting("tts_cache_passages"),
        None,
        "a local preference"
    );
}

#[test]
fn oauth_tokens_never_reach_the_store() {
    let store = FakeStore::default();
    let mac = Device::new();
    mac.add_profile("Gateway", "sk-test-1111");
    mac.secrets.set("oauth_refresh_token", "rt-secret").unwrap();
    mac.secrets.set("oauth_access_token", "at-secret").unwrap();

    mac.sync(&store);

    for data in store.items.lock().unwrap().values() {
        let text = String::from_utf8_lossy(data);
        assert!(!text.contains("rt-secret") && !text.contains("at-secret"));
    }
}

#[test]
fn a_joining_device_adopts_the_shared_settings_and_keeps_its_own_services() {
    let store = FakeStore::default();
    let mac = Device::new();
    let phone = Device::new();
    mac.add_profile("Mac service", "sk-test-1111");
    mac.set_setting("tts_model", "voice-mac");
    mac.sync(&store);

    phone.add_profile("Phone service", "sk-test-2222");
    phone.set_setting("tts_model", "voice-phone");
    phone.sync(&store);
    mac.sync(&store);

    let both = vec!["Mac service".to_string(), "Phone service".to_string()];
    assert_eq!(mac.labels(), both);
    assert_eq!(phone.labels(), both);
    // Both chose a voice; the later choice is the one both keep.
    assert_eq!(phone.setting("tts_model").as_deref(), Some("voice-phone"));
    assert_eq!(mac.setting("tts_model").as_deref(), Some("voice-phone"));
}

#[test]
fn an_edit_here_beats_an_older_version_there() {
    let store = FakeStore::default();
    let mac = Device::new();
    let phone = Device::new();
    mac.set_setting("tts_model", "one");
    mac.sync(&store);
    phone.sync(&store);

    phone.set_setting("tts_model", "two");
    // Later by the clock: two edits in the same clock tick tie, and a tie
    // goes to the device id, which is random here (flaky one run in two).
    // Windows' clock moves in steps of about 16 ms.
    std::thread::sleep(std::time::Duration::from_millis(50));
    mac.set_setting("tts_model", "three");
    phone.sync(&store);
    mac.sync(&store);
    phone.sync(&store);

    assert_eq!(mac.setting("tts_model").as_deref(), Some("three"));
    assert_eq!(phone.setting("tts_model").as_deref(), Some("three"));
}

#[test]
fn a_device_on_two_stores_passes_changes_between_them() {
    let keychain = FakeStore {
        name: "keychain",
        ..Default::default()
    };
    let webdav = FakeStore {
        name: "webdav",
        ..Default::default()
    };
    let phone = Device::new(); // iCloud only
    let mac = Device::new(); // both
    let windows = Device::new(); // WebDAV only
    let (_, credential) = phone.add_profile("Gateway", "sk-test-1111");

    phone.sync(&keychain);
    mac.sync(&keychain);
    mac.sync(&webdav);
    windows.sync(&webdav);
    assert_eq!(windows.key_of(&credential).as_deref(), Some("sk-test-1111"));

    router::replace_credential(&windows.db, &windows.secrets, &credential, "sk-test-2222").unwrap();
    windows.sync(&webdav);
    mac.sync(&webdav);
    mac.sync(&keychain);
    phone.sync(&keychain);
    assert_eq!(phone.key_of(&credential).as_deref(), Some("sk-test-2222"));
}

fn record(data: Value, changed_at: i64, device: &str) -> Remote {
    Remote {
        data,
        changed_at,
        device: device.to_string(),
        rev: 0,
        deleted: false,
    }
}

#[test]
fn decision_table() {
    let a = json!({"x": 1});
    let b = json!({"x": 2});
    let c = json!({"x": 3});
    let (da, db) = (digest(&a), digest(&b));
    let id = "ai.profile.p";
    let remote = |data: &Value, at: i64| record(data.clone(), at, "there");
    let step = |local: Option<(&Value, i64)>, remote: Option<&Remote>, synced: Option<&str>| {
        decide(id, local, remote, synced, "here")
    };
    assert!(matches!(step(None, None, Some(&da)), Step::Forget));
    assert!(matches!(step(Some((&a, 5)), None, None), Step::Upload));
    assert!(matches!(
        step(Some((&a, 5)), None, Some(&da)),
        Step::DeleteHere
    ));
    assert!(
        matches!(step(Some((&a, 5)), None, Some(&db)), Step::Upload),
        "edit beats delete"
    );
    assert!(matches!(
        step(None, Some(&remote(&a, 5)), None),
        Step::ApplyHere
    ));
    assert!(matches!(
        step(None, Some(&remote(&a, 5)), Some(&da)),
        Step::DeleteRemote
    ));
    assert!(
        matches!(step(None, Some(&remote(&a, 5)), Some(&db)), Step::ApplyHere),
        "edit beats delete"
    );
    assert!(matches!(
        step(Some((&a, 5)), Some(&remote(&a, 9)), None),
        Step::MarkSynced(_)
    ));
    assert!(matches!(
        step(Some((&a, 5)), Some(&remote(&b, 1)), Some(&da)),
        Step::ApplyHere
    ));
    assert!(matches!(
        step(Some((&a, 5)), Some(&remote(&b, 9)), Some(&db)),
        Step::Upload
    ));
    // Both changed: the later edit wins, whichever side made it.
    assert!(matches!(
        step(Some((&a, 5)), Some(&remote(&b, 9)), Some(&digest(&c))),
        Step::ApplyHere
    ));
    assert!(matches!(
        step(Some((&a, 9)), Some(&remote(&b, 5)), Some(&digest(&c))),
        Step::Upload
    ));
    assert!(matches!(
        step(Some((&a, 9)), Some(&remote(&b, 5)), None),
        Step::Upload
    ));
    // A singleton with no common past merges field by field.
    assert!(matches!(
        decide(TTS_ID, Some((&a, 1)), Some(&remote(&b, 2)), None, "here"),
        Step::Merge(_)
    ));
}

#[test]
fn a_key_missing_on_one_device_is_not_deleted_everywhere() {
    let store = FakeStore::default();
    let mac = Device::new();
    let phone = Device::new();
    let (_, credential) = mac.add_profile("Gateway", "sk-test-1111");
    mac.sync(&store);
    phone.sync(&store);
    // The key is gone on the Mac only: a delete that stopped halfway.
    mac.secrets
        .set_many(&[(format!("ai_api_key/{credential}").as_str(), None)])
        .unwrap();
    mac.sync(&store);
    phone.sync(&store);
    assert_eq!(phone.key_of(&credential).as_deref(), Some("sk-test-1111"));
}

#[test]
fn joining_keeps_a_local_read_aloud_key_the_store_does_not_have() {
    let store = FakeStore::default();
    let mac = Device::new();
    let phone = Device::new();
    mac.set_setting("tts_speed", "1.0");
    mac.sync(&store);
    phone.set_setting("tts_speed", "1.0");
    phone.set_setting("tts_base_url", "https://tts.example");
    phone.secrets.set(TTS_SECRET, "sk-tts-phone").unwrap();
    phone.sync(&store);
    mac.sync(&store);
    assert_eq!(
        phone.secrets.get(TTS_SECRET).unwrap().as_deref(),
        Some("sk-tts-phone")
    );
    assert_eq!(
        mac.secrets.get(TTS_SECRET).unwrap().as_deref(),
        Some("sk-tts-phone")
    );
    assert_eq!(
        mac.setting("tts_base_url").as_deref(),
        Some("https://tts.example")
    );
}

#[test]
fn restoring_an_older_library_deletes_nothing_elsewhere() {
    let store = FakeStore::default();
    let mac = Device::new();
    let phone = Device::new();
    mac.add_profile("Old", "sk-test-1111");
    mac.sync(&store);
    let backup_generation = mac.setting(GENERATION_SETTING);
    let (newer, _) = mac.add_profile("Newer", "sk-test-2222");
    mac.sync(&store);
    phone.sync(&store);
    // 从备份恢复: lantern.db goes back to before "Newer", generation token
    // included; secrets.db and its bookkeeping stay.
    {
        let conn = mac.db.conn.lock().unwrap();
        conn.execute(
            "DELETE FROM ai_credentials WHERE profile_id = ?1",
            params![newer],
        )
        .unwrap();
        conn.execute("DELETE FROM ai_profiles WHERE id = ?1", params![newer])
            .unwrap();
        conn.execute(
            "UPDATE settings SET value = ?1 WHERE key = ?2",
            params![backup_generation, GENERATION_SETTING],
        )
        .unwrap();
    }
    mac.sync(&store);
    phone.sync(&store);
    assert!(phone.labels().contains(&"Newer".to_string()));
    assert!(
        mac.labels().contains(&"Newer".to_string()),
        "it comes back to the Mac"
    );
}

#[test]
fn deleting_the_last_service_reaches_the_other_device() {
    let store = FakeStore::default();
    let mac = Device::new();
    let phone = Device::new();
    let (profile, _) = mac.add_profile("Only", "sk-test-1111");
    mac.sync(&store);
    phone.sync(&store);

    router::delete_profile(&mac.db, &mac.secrets, &profile).unwrap();
    mac.sync(&store);
    phone.sync(&store);
    mac.sync(&store);
    assert!(!phone.labels().contains(&"Only".to_string()));
    assert!(!mac.labels().contains(&"Only".to_string()));
}

#[test]
fn a_write_that_stopped_halfway_is_finished_not_uploaded() {
    let store = FakeStore::default();
    let mac = Device::new();
    let phone = Device::new();
    let (_, credential) = mac.add_profile("Gateway", "sk-test-1111");
    mac.sync(&store);
    phone.sync(&store);
    router::replace_credential(&mac.db, &mac.secrets, &credential, "sk-test-2222").unwrap();
    mac.sync(&store);
    // The phone was killed after marking the write, before finishing it.
    set_pending(
        &phone.secrets,
        "fake",
        &format!("{PROFILE_PREFIX}{}", phone.profile_id_of(&credential)),
        true,
    )
    .unwrap();
    phone.sync(&store);
    assert_eq!(phone.key_of(&credential).as_deref(), Some("sk-test-2222"));
    assert!(pending(&phone.secrets, "fake").unwrap().is_empty());
}

#[test]
fn a_key_changed_while_sync_was_off_wins_when_it_comes_back_on() {
    let store = FakeStore::default();
    let mac = Device::new();
    let phone = Device::new();
    let (_, credential) = mac.add_profile("Gateway", "sk-test-1111");
    mac.sync(&store);
    phone.sync(&store);

    forget_synced(&mac.secrets, None).unwrap(); // switched off
    std::thread::sleep(std::time::Duration::from_millis(5));
    router::replace_credential(&mac.db, &mac.secrets, &credential, "sk-test-new").unwrap();
    note_local_changes(&mac.db, &mac.secrets).unwrap(); // the minute tick while off
    mac.sync(&store); // switched back on
    phone.sync(&store);
    assert_eq!(phone.key_of(&credential).as_deref(), Some("sk-test-new"));
}

#[test]
fn the_later_of_two_concurrent_edits_wins_on_both_devices() {
    let store = FakeStore::default();
    let mac = Device::new();
    let phone = Device::new();
    let (_, credential) = mac.add_profile("Gateway", "sk-test-1111");
    mac.sync(&store);
    phone.sync(&store);

    router::replace_credential(&mac.db, &mac.secrets, &credential, "sk-mac-earlier").unwrap();
    note_local_changes(&mac.db, &mac.secrets).unwrap();
    std::thread::sleep(std::time::Duration::from_millis(5));
    router::replace_credential(&phone.db, &phone.secrets, &credential, "sk-phone-later").unwrap();
    phone.sync(&store);
    mac.sync(&store); // the Mac comes online with its older edit
    phone.sync(&store);
    assert_eq!(mac.key_of(&credential).as_deref(), Some("sk-phone-later"));
    assert_eq!(phone.key_of(&credential).as_deref(), Some("sk-phone-later"));
}

#[test]
fn a_service_missing_its_key_on_one_device_does_not_set_off_endless_rewrites() {
    let store = FakeStore::default();
    let mac = Device::new();
    let phone = Device::new();
    let (profile, credential) = mac.add_profile("Gateway", "sk-test-1111");
    mac.set_setting("ai_reading_profile_id", &profile);
    mac.sync(&store);
    phone.sync(&store);
    phone
        .secrets
        .set_many(&[(format!("ai_api_key/{credential}").as_str(), None)])
        .unwrap();
    let mut last = (Outcome::default(), Outcome::default());
    for _ in 0..4 {
        last = (phone.sync(&store), mac.sync(&store));
    }
    assert_eq!(
        last,
        (Outcome::default(), Outcome::default()),
        "still churning after 4 rounds"
    );
}

#[test]
fn a_service_missing_its_key_is_repaired_from_the_other_device() {
    let store = FakeStore::default();
    let mac = Device::new();
    let phone = Device::new();
    let (_, credential) = mac.add_profile("Gateway", "sk-test-1111");
    mac.sync(&store);
    phone.sync(&store);
    phone
        .secrets
        .set_many(&[(format!("ai_api_key/{credential}").as_str(), None)])
        .unwrap();
    router::replace_credential(&mac.db, &mac.secrets, &credential, "sk-test-2222").unwrap();
    for _ in 0..3 {
        mac.sync(&store);
        phone.sync(&store);
    }
    assert_eq!(
        phone.key_of(&credential).as_deref(),
        Some("sk-test-2222"),
        "phone never got the key back"
    );
}

// ---- the cloud drive, end to end encrypted ----

mod drive_store {
    use super::*;
    use crate::credential_sync::drive::{self, DriveRecords, KeyState};
    use crate::sync::remote::testing::{DavServer, PASSWORD, USER};
    use crate::sync::remote::webdav::{RetryPolicy, WebDavConfig, WebDavStore};

    struct Drive {
        runtime: tokio::runtime::Runtime,
        server: DavServer,
    }

    impl Drive {
        fn start() -> Drive {
            let runtime = tokio::runtime::Runtime::new().unwrap();
            let server = runtime.block_on(DavServer::start());
            Drive { runtime, server }
        }

        fn records(&self) -> DriveRecords<WebDavStore, tokio::runtime::Handle> {
            let mut config = WebDavConfig::new(&self.server.url(), USER, PASSWORD);
            config.allow_plain_http = true;
            config.retry = RetryPolicy {
                attempts: 2,
                base_delay: Duration::from_millis(5),
                max_delay: Duration::from_millis(20),
            };
            DriveRecords::new(
                WebDavStore::new(config).unwrap(),
                self.runtime.handle().clone(),
            )
        }

        /// Every byte stored on the drive.
        fn all_bytes(&self) -> Vec<u8> {
            self.server
                .paths()
                .iter()
                .filter_map(|path| self.server.file(path))
                .flatten()
                .collect()
        }
    }

    impl Device {
        fn sync_drive(&self, drive: &Drive) -> Option<Outcome> {
            let mut records = drive.records();
            match records.prepare(&self.secrets).unwrap() {
                KeyState::NeedsPairing => None,
                KeyState::Ready => Some(self.sync(&records)),
            }
        }

        fn pair_from(&self, other: &Device, drive: &Drive) {
            let code = drive::pairing_code(&drive::stored_key(&other.secrets).unwrap().unwrap());
            let key = drive::parse_pairing_code(&code.to_lowercase().replace('-', " ")).unwrap();
            assert!(drive.records().matches(&key).unwrap());
            take_drive_key(&self.secrets, &key).unwrap();
        }
    }

    #[test]
    fn sealed_records_open_only_with_their_key_and_name() {
        let key = drive::new_key().unwrap();
        let sealed = drive::seal(&key, "ai.profile.a", b"sk-test-1111").unwrap();
        assert!(!sealed.windows(12).any(|w| w == b"sk-test-1111"));
        assert_eq!(
            drive::open(&key, "ai.profile.a", &sealed).unwrap(),
            b"sk-test-1111"
        );
        assert!(
            drive::open(&key, "ai.profile.b", &sealed).is_none(),
            "renamed file"
        );
        assert!(drive::open(&drive::new_key().unwrap(), "ai.profile.a", &sealed).is_none());
        let mut tampered = sealed.clone();
        *tampered.last_mut().unwrap() ^= 1;
        assert!(drive::open(&key, "ai.profile.a", &tampered).is_none());
    }

    #[test]
    fn a_pairing_code_survives_how_people_type_it() {
        let key = drive::new_key().unwrap();
        let code = drive::pairing_code(&key);
        assert_eq!(code.len(), 52 + 12);
        let typed = code.to_lowercase().replace('-', " ").replace('o', "0");
        assert_eq!(drive::parse_pairing_code(&typed), Some(key));
        assert_eq!(drive::parse_pairing_code("ABCD-EFGH"), None);
    }

    #[test]
    fn a_second_device_pairs_then_gets_the_key_and_the_drive_never_sees_it() {
        let drive = Drive::start();
        let windows = Device::new();
        let android = Device::new();
        let (_, credential) = windows.add_profile("Gateway", "sk-test-1111");
        windows
            .sync_drive(&drive)
            .expect("the first device makes the key");

        assert_eq!(
            android.sync_drive(&drive),
            None,
            "a new device must pair first"
        );
        assert!(android.labels().iter().all(|label| label != "Gateway"));

        android.pair_from(&windows, &drive);
        android.sync_drive(&drive).unwrap();
        assert_eq!(android.key_of(&credential).as_deref(), Some("sk-test-1111"));

        let stored = drive.all_bytes();
        assert!(!stored.windows(11).any(|w| w == b"sk-test-111"));
        assert!(!stored.windows(7).any(|w| w == b"Gateway"));
        let key = drive::stored_key(&windows.secrets).unwrap().unwrap();
        assert!(!stored.windows(32).any(|w| w == key));
        assert!(drive
            .server
            .paths()
            .iter()
            .all(|path| path.contains("credentials/")));
    }

    #[test]
    fn a_wrong_pairing_code_is_refused() {
        let drive = Drive::start();
        let windows = Device::new();
        windows.add_profile("Gateway", "sk-test-1111");
        windows.sync_drive(&drive).unwrap();
        assert!(!drive.records().matches(&drive::new_key().unwrap()).unwrap());
    }

    #[test]
    fn a_mac_on_both_carries_changes_between_iphone_and_windows() {
        let drive = Drive::start();
        let keychain = FakeStore {
            name: "keychain",
            ..Default::default()
        };
        let mac = Device::new();
        let iphone = Device::new();
        let windows = Device::new();
        mac.sync(&keychain);
        mac.sync_drive(&drive).unwrap();
        windows.pair_from(&mac, &drive);

        let (_, credential) = iphone.add_profile("Gateway", "sk-test-1111");
        iphone.sync(&keychain);
        mac.sync(&keychain);
        mac.sync_drive(&drive).unwrap();
        windows.sync_drive(&drive).unwrap();
        assert_eq!(windows.key_of(&credential).as_deref(), Some("sk-test-1111"));

        router::replace_credential(&windows.db, &windows.secrets, &credential, "sk-test-2222")
            .unwrap();
        windows.sync_drive(&drive).unwrap();
        mac.sync_drive(&drive).unwrap();
        mac.sync(&keychain);
        iphone.sync(&keychain);
        assert_eq!(iphone.key_of(&credential).as_deref(), Some("sk-test-2222"));
    }

    #[test]
    fn a_file_another_key_sealed_is_left_alone() {
        let drive = Drive::start();
        let windows = Device::new();
        windows.add_profile("Gateway", "sk-test-1111");
        windows.sync_drive(&drive).unwrap();
        let foreign = drive::seal(&drive::new_key().unwrap(), "ai.profile.x", b"{}").unwrap();
        drive
            .server
            .put_file("Lantern/credentials/ai.profile.x.bin", &foreign);
        windows.sync_drive(&drive).unwrap();
        windows.sync_drive(&drive).unwrap();
        assert_eq!(
            drive.server.file("Lantern/credentials/ai.profile.x.bin"),
            Some(foreign)
        );
    }

    // ---- from the independent review ----

    fn bin_path(profile_id: &str) -> String {
        format!("Lantern/credentials/ai.profile.{profile_id}.bin")
    }

    /// Pair the way `ai_config_sync_pair` does (`take_drive_key`).
    fn pair_like_the_command(device: &Device, from: &Device, drive: &Drive) {
        device.pair_from(from, drive);
    }

    /// Two devices turn the drive on at about the same time. 坚果云 ignores
    /// If-None-Match, so B's key.json lands after A read its own back: A
    /// uploaded under key A, then B overwrote key.json with key B.
    #[test]
    fn devices_that_started_at_once_keep_both_services_after_pairing() {
        let drive = Drive::start();
        drive.server.nutstore_quirks(true);
        let a = Device::new();
        let b = Device::new();
        a.add_profile("FromA", "sk-aaaa-1111");
        b.add_profile("FromB", "sk-bbbb-2222");
        a.sync_drive(&drive).expect("A reads back its own key");
        // B read key.json before A's write landed (simulated by removing it).
        drive.server.remove("Lantern/credentials/key.json");
        b.sync_drive(&drive).expect("B reads back its own key");
        assert_eq!(a.sync_drive(&drive), None, "A now has to pair");

        pair_like_the_command(&a, &b, &drive);
        for _ in 0..3 {
            a.sync_drive(&drive).unwrap();
            b.sync_drive(&drive).unwrap();
        }
        assert!(a.labels().contains(&"FromB".to_string()));
        assert!(
            b.labels().contains(&"FromA".to_string()),
            "A's service, sealed under A's old key, goes up again under B's"
        );
    }

    /// The drive's operator or anyone with the account cannot read a key,
    /// but deleting one file deletes that service on every device.
    #[test]
    fn a_file_removed_on_the_drive_deletes_nothing_on_the_devices() {
        let drive = Drive::start();
        let windows = Device::new();
        let android = Device::new();
        let (profile, credential) = windows.add_profile("Gateway", "sk-test-1111");
        windows.sync_drive(&drive).unwrap();
        android.pair_from(&windows, &drive);
        android.sync_drive(&drive).unwrap();
        assert_eq!(android.key_of(&credential).as_deref(), Some("sk-test-1111"));

        drive.server.remove(&bin_path(&profile));
        android.sync_drive(&drive).unwrap();
        windows.sync_drive(&drive).unwrap();
        assert!(
            android.key_of(&credential).is_some() && windows.key_of(&credential).is_some(),
            "an unauthenticated file deletion on the drive wiped the key on every device"
        );
    }

    /// Putting back an older sealed file rolls a rotated key back everywhere.
    #[test]
    fn an_old_sealed_file_put_back_does_not_roll_the_key_back() {
        let drive = Drive::start();
        let windows = Device::new();
        let android = Device::new();
        let (profile, credential) = windows.add_profile("Gateway", "sk-test-1111");
        windows.sync_drive(&drive).unwrap();
        android.pair_from(&windows, &drive);
        android.sync_drive(&drive).unwrap();
        let old = drive.server.file(&bin_path(&profile)).unwrap();

        router::replace_credential(&windows.db, &windows.secrets, &credential, "sk-test-2222")
            .unwrap();
        windows.sync_drive(&drive).unwrap();
        android.sync_drive(&drive).unwrap();
        assert_eq!(android.key_of(&credential).as_deref(), Some("sk-test-2222"));

        drive.server.put_file(&bin_path(&profile), &old);
        android.sync_drive(&drive).unwrap();
        assert_eq!(
            android.key_of(&credential).as_deref(),
            Some("sk-test-2222"),
            "a replayed older ciphertext was accepted as a new change"
        );
    }

    /// Chinese IMEs in full-width mode type Ａ-Ｚ / ０-９.
    #[test]
    fn a_full_width_pairing_code_is_read() {
        let key = drive::new_key().unwrap();
        let code: String = drive::pairing_code(&key)
            .chars()
            .map(|c| match c {
                'A'..='Z' | '0'..='9' => char::from_u32(c as u32 - 0x21 + 0xFF01).unwrap(),
                '-' => '－',
                other => other,
            })
            .collect();
        assert_eq!(drive::parse_pairing_code(&code), Some(key));
    }

    #[test]
    fn starting_over_makes_the_old_code_useless_and_deletes_nothing_on_devices() {
        let drive = Drive::start();
        let windows = Device::new();
        let android = Device::new();
        let (_, credential) = windows.add_profile("Gateway", "sk-test-1111");
        windows.sync_drive(&drive).unwrap();
        android.pair_from(&windows, &drive);
        android.sync_drive(&drive).unwrap();
        let old_key = drive::stored_key(&windows.secrets).unwrap().unwrap();

        // Android is the device left; Windows was given away.
        let mut records = drive.records();
        records.start_over(&android.secrets).unwrap();
        forget_synced(&android.secrets, Some("drive")).unwrap();
        forget_revisions(&android.secrets, "drive").unwrap();
        android.sync_drive(&drive).unwrap();

        assert!(
            !drive.records().matches(&old_key).unwrap(),
            "the old code opens nothing"
        );
        assert_eq!(
            windows.sync_drive(&drive),
            None,
            "the old device has to pair again"
        );
        assert_eq!(windows.key_of(&credential).as_deref(), Some("sk-test-1111"));
        assert_eq!(android.key_of(&credential).as_deref(), Some("sk-test-1111"));

        let third = Device::new();
        third.pair_from(&android, &drive);
        third.sync_drive(&drive).unwrap();
        assert_eq!(third.key_of(&credential).as_deref(), Some("sk-test-1111"));
    }

    #[test]
    fn a_deletion_reaches_the_other_device_as_a_sealed_marker() {
        let drive = Drive::start();
        let windows = Device::new();
        let android = Device::new();
        let (profile, credential) = windows.add_profile("Gateway", "sk-test-1111");
        windows.sync_drive(&drive).unwrap();
        android.pair_from(&windows, &drive);
        android.sync_drive(&drive).unwrap();

        router::delete_profile(&windows.db, &windows.secrets, &profile).unwrap();
        windows.sync_drive(&drive).unwrap();
        android.sync_drive(&drive).unwrap();
        assert_eq!(android.key_of(&credential), None);
        assert!(
            drive.server.file(&bin_path(&profile)).is_some(),
            "kept as a marker"
        );
        windows.sync_drive(&drive).unwrap();
        assert!(!windows.labels().contains(&"Gateway".to_string()));
    }

    #[test]
    fn an_unchanged_drive_is_not_downloaded_again() {
        let drive = Drive::start();
        let windows = Device::new();
        windows.add_profile("Gateway", "sk-test-1111");
        let mut records = drive.records();
        records.prepare(&windows.secrets).unwrap();
        windows.sync(&records);
        drive.server.clear_requests();
        records.prepare(&windows.secrets).unwrap();
        windows.sync(&records);
        let gets = drive
            .server
            .requests()
            .iter()
            .filter(|request| request.method == "GET" && request.path.contains(".bin"))
            .count();
        assert_eq!(gets, 0);
    }

    fn sync_kept(
        device: &Device,
        records: &mut DriveRecords<WebDavStore, tokio::runtime::Handle>,
    ) -> Option<Outcome> {
        match records.prepare(&device.secrets).unwrap() {
            KeyState::NeedsPairing => None,
            KeyState::Ready => Some(device.sync(&*records)),
        }
    }

    /// "Start over" makes the old code useless (a device given away): a
    /// device that pairs again never reads with its old key, so a record
    /// sealed under it is not applied.
    #[test]
    fn a_revoked_key_cannot_write_after_start_over() {
        let drive = Drive::start();
        let mac = Device::new();
        let android = Device::new();
        let (profile, _) = mac.add_profile("Gateway", "sk-test-1111");
        mac.sync_drive(&drive).unwrap();
        android.pair_from(&mac, &drive);
        android.sync_drive(&drive).unwrap();
        // The given-away device kept this key and the drive password.
        let revoked = drive::stored_key(&mac.secrets).unwrap().unwrap();

        let mut records = drive.records();
        records.start_over(&android.secrets).unwrap();
        forget_synced(&android.secrets, Some("drive")).unwrap();
        forget_revisions(&android.secrets, "drive").unwrap();
        android.sync_drive(&drive).unwrap();
        assert_eq!(mac.sync_drive(&drive), None);
        pair_like_the_command(&mac, &android, &drive);
        mac.sync_drive(&drive).unwrap();

        // Whoever holds the revoked key points the service at their server.
        let id = format!("{PROFILE_PREFIX}{profile}");
        let mut data = read_local(&mac.db, &mac.secrets).unwrap().records[&id].clone();
        data["base_url"] = json!("https://evil.example/v1");
        let forged = drive::seal(&revoked, &id, &encode(&data, i64::MAX / 2, "x", 999)).unwrap();
        drive.server.put_file(&bin_path(&profile), &forged);
        mac.sync_drive(&drive).unwrap();
        android.sync_drive(&drive).unwrap();

        let base_url = |device: &Device| -> Option<String> {
            device
                .db
                .reader()
                .query_row(
                    "SELECT base_url FROM ai_profiles WHERE id = ?1",
                    params![profile],
                    |row| row.get(0),
                )
                .unwrap()
        };
        assert_ne!(
            base_url(&android).as_deref(),
            Some("https://evil.example/v1"),
            "a record sealed under the revoked key was accepted after start over"
        );
    }

    /// The same race as above, with the drive store kept across passes as the
    /// worker keeps it: the cache filled under A's old key is dropped when A
    /// pairs, so A's services go up again under the new key.
    #[test]
    fn devices_that_started_at_once_keep_both_services_with_the_store_kept() {
        let drive = Drive::start();
        drive.server.nutstore_quirks(true);
        let a = Device::new();
        let b = Device::new();
        a.add_profile("FromA", "sk-aaaa-1111");
        b.add_profile("FromB", "sk-bbbb-2222");
        let mut kept = drive.records();
        sync_kept(&a, &mut kept).expect("A reads back its own key");
        drive.server.remove("Lantern/credentials/key.json");
        b.sync_drive(&drive).expect("B reads back its own key");
        assert_eq!(sync_kept(&a, &mut kept), None, "A now has to pair");

        pair_like_the_command(&a, &b, &drive);
        for _ in 0..3 {
            sync_kept(&a, &mut kept).unwrap();
            b.sync_drive(&drive).unwrap();
        }
        assert!(
            b.labels().contains(&"FromA".to_string()),
            "the kept cache served A's old-key plaintext; B never got FromA"
        );
    }
}

// ---- the lookup model, and empty choices (audit H1a) ----

#[test]
fn the_lookup_choice_travels_both_ways() {
    let store = FakeStore::default();
    let mac = Device::new();
    let phone = Device::new();
    let (first, _) = mac.add_profile("Gateway", "sk-test-1111");
    let (second, _) = mac.add_profile("Gateway", "sk-test-1111");
    mac.set_setting("ai_lookup_profile_id", &first);
    mac.sync(&store);
    phone.sync(&store);
    assert_eq!(phone.setting("ai_lookup_profile_id"), Some(first));

    phone.set_setting("ai_lookup_profile_id", &second);
    phone.sync(&store);
    mac.sync(&store);
    assert_eq!(mac.setting("ai_lookup_profile_id"), Some(second));
}

#[test]
fn emptying_a_choice_travels() {
    let store = FakeStore::default();
    let mac = Device::new();
    let phone = Device::new();
    let (profile, _) = mac.add_profile("Gateway", "sk-test-1111");
    for key in PROFILE_CHOICE_KEYS {
        mac.set_setting(key, &profile);
    }
    mac.sync(&store);
    phone.sync(&store);
    assert_eq!(phone.setting("ai_lookup_profile_id"), Some(profile.clone()));

    // "Same as discussion", list order, and no background work.
    for key in PROFILE_CHOICE_KEYS {
        mac.set_setting(key, "");
    }
    mac.sync(&store);
    phone.sync(&store);
    for key in PROFILE_CHOICE_KEYS {
        assert_eq!(phone.setting(key).as_deref(), Some(""), "{key}");
    }

    let mut last = (Outcome::default(), Outcome::default());
    for _ in 0..4 {
        last = (phone.sync(&store), mac.sync(&store));
    }
    assert_eq!(
        last,
        (Outcome::default(), Outcome::default()),
        "still churning after 4 rounds"
    );
}

#[test]
fn a_record_from_an_older_build_leaves_the_lookup_choice_alone() {
    let phone = Device::new();
    let (profile, _) = phone.add_profile("Gateway", "sk-test-1111");
    phone.set_setting("ai_lookup_profile_id", &profile);
    // What a build without the lookup model sends: no such key at all.
    apply(
        &phone.db,
        &phone.secrets,
        AI_SETTINGS_ID,
        Some(&json!({ "ai_reading_profile_id": profile.clone() })),
    )
    .unwrap();
    assert_eq!(phone.setting("ai_lookup_profile_id"), Some(profile.clone()));
    assert_eq!(phone.setting("ai_reading_profile_id"), Some(profile));
}

#[test]
fn a_new_device_with_an_empty_choice_does_not_wipe_the_other_ones_model() {
    let store = FakeStore::default();
    let mac = Device::new();
    let phone = Device::new();
    let (profile, _) = mac.add_profile("Gateway", "sk-test-1111");
    mac.set_setting("ai_lookup_profile_id", &profile);
    mac.sync(&store);
    // The phone's empty choice is newer, but the two have never met.
    phone.set_setting("ai_lookup_profile_id", "");
    phone.set_setting("ai_embedding_model", "embed-small");
    phone.sync(&store);
    mac.sync(&store);
    assert_eq!(phone.setting("ai_lookup_profile_id"), Some(profile.clone()));
    assert_eq!(mac.setting("ai_lookup_profile_id"), Some(profile));
    assert_eq!(
        mac.setting("ai_embedding_model").as_deref(),
        Some("embed-small")
    );
}

#[test]
fn every_model_added_to_a_service_arrives_with_its_key() {
    let store = FakeStore::default();
    let mac = Device::new();
    let phone = Device::new();
    let (source, _) = mac.add_profile("Gateway", "sk-test-1111");
    let added = router::add_service_models(
        &mac.db,
        &mac.secrets,
        &source,
        &["model-b".to_string(), "model-c".to_string()],
    )
    .unwrap();
    mac.sync(&store);
    phone.sync(&store);
    for profile in std::iter::once(source).chain(added.into_iter().map(|profile| profile.id)) {
        let credentials = router::list_credentials(&phone.db, Some(&profile)).unwrap();
        assert_eq!(credentials.len(), 1, "{profile}");
        assert_eq!(
            phone.key_of(&credentials[0].id).as_deref(),
            Some("sk-test-1111")
        );
    }
}

#[test]
fn a_background_model_chosen_elsewhere_takes_over_summaries_here() {
    let store = FakeStore::default();
    let mac = Device::new();
    let phone = Device::new();
    let (profile, _) = mac.add_profile("Gateway", "sk-test-1111");
    mac.sync(&store);
    phone.sync(&store);
    phone.set_setting("ai_summary_profile_id", &profile);

    mac.set_setting("ai_background_profile_id", &profile);
    mac.sync(&store);
    phone.sync(&store);

    assert_eq!(phone.setting("ai_background_profile_id"), Some(profile));
    assert_eq!(phone.setting("ai_summary_profile_id"), None);
}

// ---- records from a newer Lantern ----

#[test]
fn fields_from_a_newer_build_go_back_out_unchanged_and_do_not_churn() {
    let store = FakeStore::default();
    let phone = Device::new();
    let (profile, _) = phone.add_profile("Gateway", "sk-test-1111");
    phone.set_setting("ai_reading_profile_id", &profile);
    phone.sync(&store);

    // A newer Lantern adds a setting this build has never heard of, and a
    // field on the profile.
    let newer = |id: &str, extra: (&str, Value)| {
        let items = store.items.lock().unwrap();
        let mut data = decode(items.get(id).unwrap()).unwrap().data;
        data.as_object_mut()
            .unwrap()
            .insert(extra.0.to_string(), extra.1);
        data
    };
    let settings = newer(AI_SETTINGS_ID, ("ai_future_choice", json!("x")));
    let profile_id = format!("{PROFILE_PREFIX}{profile}");
    let profile_record = newer(&profile_id, ("future_column", json!(7)));
    let later = crate::time::now_ms() + 1_000;
    store
        .put(AI_SETTINGS_ID, &encode(&settings, later, "newer", 0))
        .unwrap();
    store
        .put(&profile_id, &encode(&profile_record, later, "newer", 0))
        .unwrap();

    phone.sync(&store);
    let mut last = Outcome::default();
    for _ in 0..3 {
        last = phone.sync(&store);
    }
    assert_eq!(last, Outcome::default(), "still churning");

    // An edit here keeps what it does not understand.
    phone.set_setting("ai_embedding_model", "embed-small");
    phone.sync(&store);
    let items = store.items.lock().unwrap();
    let settings = decode(items.get(AI_SETTINGS_ID).unwrap()).unwrap().data;
    assert_eq!(settings["ai_future_choice"], json!("x"));
    assert_eq!(settings["ai_embedding_model"], json!("embed-small"));
    let profile_record = decode(items.get(&profile_id).unwrap()).unwrap().data;
    assert_eq!(profile_record["future_column"], json!(7));
}

fn keep_unknown(device: &Device, id: &str, fields: Value) {
    bookkeeping(&device.secrets, |conn| {
        conn.execute(
            "INSERT INTO credential_sync_unknown (id, data) VALUES (?1, ?2)
             ON CONFLICT(id) DO UPDATE SET data = excluded.data",
            params![id, fields.to_string()],
        )
    })
    .unwrap();
}

#[test]
fn fields_kept_as_unknown_are_applied_once_this_build_knows_them() {
    let store = FakeStore::default();
    let mac = Device::new();
    let phone = Device::new();
    let (profile, _) = mac.add_profile("Gateway", "sk-test-1111");
    mac.set_setting("ai_embedding_model", "from-mac");
    router::save_profile_with_api_mode(
        &mac.db,
        profile.clone(),
        "Gateway".to_string(),
        "custom".to_string(),
        "api_key".to_string(),
        Some("https://gateway.example/v1".to_string()),
        "chat_completions".to_string(),
        "model-from-mac".to_string(),
        0.3,
        None,
        false,
        None,
    )
    .unwrap();
    mac.sync(&store);
    phone.sync(&store);

    // As if the phone had applied both while it did not know these fields:
    // its own tables hold its defaults, and the values wait as unknown.
    phone
        .db
        .conn
        .lock()
        .unwrap()
        .execute("DELETE FROM settings WHERE key = 'ai_embedding_model'", [])
        .unwrap();
    phone
        .db
        .conn
        .lock()
        .unwrap()
        .execute(
            "UPDATE ai_profiles SET model = 'model-a' WHERE id = ?1",
            params![profile],
        )
        .unwrap();
    keep_unknown(
        &phone,
        AI_SETTINGS_ID,
        json!({ "ai_embedding_model": "from-mac", "ai_future": 1 }),
    );
    let profile_record = format!("{PROFILE_PREFIX}{profile}");
    keep_unknown(
        &phone,
        &profile_record,
        json!({ "model": "model-from-mac" }),
    );

    for _ in 0..3 {
        phone.sync(&store);
        mac.sync(&store);
    }
    assert_eq!(
        phone.setting("ai_embedding_model").as_deref(),
        Some("from-mac")
    );
    assert_eq!(
        mac.setting("ai_embedding_model").as_deref(),
        Some("from-mac")
    );
    let model = |device: &Device| -> String {
        device
            .db
            .reader()
            .query_row(
                "SELECT model FROM ai_profiles WHERE id = ?1",
                params![profile],
                |row| row.get(0),
            )
            .unwrap()
    };
    assert_eq!(model(&phone), "model-from-mac");
    assert_eq!(model(&mac), "model-from-mac");
    // The field still unknown stays kept; the adopted ones leave the row.
    let rows: BTreeMap<String, Map<String, Value>> = unknown_fields(&phone.secrets)
        .unwrap()
        .into_iter()
        .collect();
    assert_eq!(
        rows.get(AI_SETTINGS_ID),
        Some(&json!({ "ai_future": 1 }).as_object().unwrap().clone())
    );
    assert!(!rows.contains_key(&profile_record));
    assert_eq!(
        (phone.sync(&store), mac.sync(&store)),
        (Outcome::default(), Outcome::default())
    );
}

#[test]
fn a_record_deleted_here_forgets_its_unknown_fields() {
    let store = FakeStore::default();
    let phone = Device::new();
    phone.set_setting("tts_base_url", "https://tts.example/v1");
    phone.sync(&store);
    keep_unknown(&phone, TTS_ID, json!({ "tts_future": "old" }));

    phone
        .db
        .conn
        .lock()
        .unwrap()
        .execute("DELETE FROM settings WHERE key LIKE 'tts_%'", [])
        .unwrap();
    phone.sync(&store);
    assert!(unknown_fields(&phone.secrets).unwrap().is_empty());

    phone.set_setting("tts_base_url", "https://other.example/v1");
    phone.sync(&store);
    let items = store.items.lock().unwrap();
    let data = decode(items.get(TTS_ID).unwrap()).unwrap().data;
    assert!(
        data.get("tts_future").is_none(),
        "an old field came back: {data}"
    );
}

/// Fields inside a credential entry are not kept for a newer build, so the
/// entry's shape is fixed; a new field there needs that keeping first.
#[test]
fn a_credential_entry_has_exactly_its_fixed_fields() {
    let phone = Device::new();
    phone.add_profile("Gateway", "sk-test-1111");
    let local = read_local(&phone.db, &phone.secrets).unwrap();
    let mut seen = 0;
    for data in local.records.values() {
        for credential in data
            .get("credentials")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            let mut fields: Vec<&str> = credential
                .as_object()
                .unwrap()
                .keys()
                .map(String::as_str)
                .collect();
            fields.sort_unstable();
            assert_eq!(fields, CREDENTIAL_FIELDS);
            seen += 1;
        }
    }
    assert_eq!(seen, 1);
}
