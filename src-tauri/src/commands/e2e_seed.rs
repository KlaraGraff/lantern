//! Seeding shared by the real-window end-to-end checks (scripts/e2e-*).

use rusqlite::{params, Connection};

/// Puts a fresh app data folder past every first-run card: onboarding done,
/// and the reading-aids choice already made. The app offers the reading-aids
/// card once to anyone with onboarding done and none of its five switches
/// written (`shouldOfferReadingAids`), and that card would sit over whatever a
/// check waits for. One switch written at its default is enough.
pub(crate) fn skip_first_run_cards(conn: &Connection) {
    for (key, value) in [
        ("onboarding_state", "done"),
        ("passive_vocab_enabled", "true"),
    ] {
        conn.execute(
            "INSERT INTO settings (key, value, updated_at, updated_by_device)
             VALUES (?1, ?2, 0, '')
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![key, value],
        )
        .unwrap();
    }
}
