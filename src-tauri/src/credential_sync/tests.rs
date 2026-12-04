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
        }
    }

    fn sync(&self, store: &FakeStore) -> Outcome {
        reconcile(&self.db, &self.secrets, store).unwrap()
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
    store.put("ai.profile.future", &future).unwrap();
    store.put("something.else", b"{}").unwrap();

    mac.sync(&store);

    assert_eq!(mac.labels(), vec!["DeepSeek".to_string()]);
    let items = store.items.lock().unwrap();
    assert_eq!(items.get("ai.profile.future"), Some(&future));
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
    assert_eq!(phone.setting("tts_model").as_deref(), Some("voice-mac"));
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
    mac.set_setting("tts_model", "three");
    phone.sync(&store);
    mac.sync(&store);
    phone.sync(&store);

    assert_eq!(mac.setting("tts_model").as_deref(), Some("three"));
    assert_eq!(phone.setting("tts_model").as_deref(), Some("three"));
}

#[test]
fn decision_table() {
    let a = json!({"x": 1});
    let b = json!({"x": 2});
    let da = digest(&a);
    let db = digest(&b);
    assert!(matches!(decide(None, None, Some(&da)), Step::Forget));
    assert!(matches!(decide(Some(&a), None, None), Step::Upload(_)));
    assert!(matches!(
        decide(Some(&a), None, Some(&da)),
        Step::DeleteHere
    ));
    assert!(matches!(decide(Some(&a), None, Some(&db)), Step::Upload(_)));
    assert!(matches!(decide(None, Some(&a), None), Step::ApplyHere(_)));
    assert!(matches!(
        decide(None, Some(&a), Some(&da)),
        Step::DeleteRemote
    ));
    assert!(matches!(
        decide(None, Some(&a), Some(&db)),
        Step::ApplyHere(_)
    ));
    assert!(matches!(
        decide(Some(&a), Some(&a), None),
        Step::MarkSynced(_)
    ));
    assert!(matches!(
        decide(Some(&a), Some(&b), None),
        Step::ApplyHere(_)
    ));
    assert!(matches!(
        decide(Some(&a), Some(&b), Some(&da)),
        Step::ApplyHere(_)
    ));
    assert!(matches!(
        decide(Some(&a), Some(&b), Some(&db)),
        Step::Upload(_)
    ));
    let c = json!({"x": 3});
    assert!(matches!(
        decide(Some(&a), Some(&b), Some(&digest(&c))),
        Step::Upload(_)
    ));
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
