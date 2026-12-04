//! Seeding for the real-window UI latency check (scripts/e2e-ui-latency.mjs).

use std::path::PathBuf;

use rusqlite::params;

use crate::commands::books::do_import_epub;
use crate::db::Db;
use crate::sync::writer::SyncWriter;

/// Imports `$LANTERN_E2E_EPUB` `$LANTERN_E2E_BOOKS` times into the app data
/// folder `$LANTERN_E2E_DIR`, each copy under its own title, the way a batch
/// import leaves the shelf just before its background work starts. Indexing
/// and difficulty are left for the check to start inside the app.
#[test]
#[ignore = "run by scripts/e2e-ui-latency.mjs"]
fn e2e_ui_latency_seed() {
    let env = |key: &str| std::env::var(key).unwrap_or_else(|_| panic!("{key}"));
    let dir = PathBuf::from(env("LANTERN_E2E_DIR"));
    let epub = env("LANTERN_E2E_EPUB");
    let count: usize = env("LANTERN_E2E_BOOKS").parse().unwrap();
    let db = Db::init(&dir).unwrap();
    let sync = SyncWriter::new("e2e".into());
    for i in 0..count {
        let book = do_import_epub(&epub, &db, &sync).unwrap();
        db.conn
            .lock()
            .unwrap()
            .execute(
                "UPDATE books SET title = ?2 WHERE id = ?1",
                params![book.id, format!("Latency Book {:02}", i + 1)],
            )
            .unwrap();
    }
    // Not `e2e_seed::skip_first_run_cards`: this file is one of the check's own
    // files that e2e-ui-latency.yml's `before` variant lays over an older tree,
    // which may not have that module. The latency driver waits on no card.
    db.conn
        .lock()
        .unwrap()
        .execute(
            "INSERT INTO settings (key, value, updated_at, updated_by_device)
             VALUES ('onboarding_state', 'done', 0, '')
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            [],
        )
        .unwrap();
    println!("e2e: seeded {count} books into {}", dir.display());
}
