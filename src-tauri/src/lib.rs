mod ai;
mod background_jobs;
mod backup;
mod calibration;
mod commands;
mod credential_sync;
// `pub` so `tests/mcp_binary.rs` can call `Db::init` to seed a DB at
// the temp HOME path the binary will read from. Otherwise integration
// tests would need to hand-roll the full migration suite.
pub mod db;
mod epub;
mod error;
mod lifecycle;
mod mastery;
mod mcp;
mod panic_hook;
mod pdfium;
mod platform;
mod reset;
mod restore;
mod secrets;
mod startup_failure;
mod sync;
mod time;
mod tls;
mod word_frequency;

// Moved under `platform` with the rest of the per-OS code; the old path is
// kept so the sync engine's call sites did not have to change with it.
use platform::icloud;

use std::path::{Path, PathBuf};
use std::sync::Arc;

use commands::sync::SyncState;
use db::Db;
use secrets::Secrets;
use sync::device::DeviceIdentity;
use sync::log::EventLog;
use sync::replay::ReplayEngine;
use sync::writer::SyncWriter;
use tauri::Emitter;
use tauri::Manager;

/// The resolved local app data directory, accounting for dev-mode isolation.
pub struct LocalDir(pub PathBuf);

/// Load and bind the bundled PDFium library without starting Tauri.
///
/// The release workflow invokes this through the signed app executable so
/// macOS applies the exact hardened-runtime library-validation policy that
/// users get. A static `codesign --verify --deep` cannot catch Team ID
/// mismatches discovered only when `dlopen()` maps a nested dylib.
pub fn pdfium_smoke_test() -> Result<(), String> {
    pdfium::availability().map_err(str::to_owned)
}

/// Write, read back and delete one item in iCloud Keychain without starting
/// Tauri. Release CI runs this through the signed Mac app: the keychain
/// access group only works when the embedded Developer ID profile and the
/// entitlements agree, and a mismatch shows up as `errSecMissingEntitlement`
/// here instead of as "sync unavailable" on a reader's Mac. The id is not a
/// record id, so a sync pass on the same account would skip it.
pub fn keychain_smoke_test() -> Result<(), String> {
    let store = platform::keychain::store();
    let id = format!("smoke.{}", std::process::id());
    let data = b"lantern keychain smoke".to_vec();
    store.put(&id, &data).map_err(|error| format!("put: {error:?}"))?;
    let found = store.list().map_err(|error| format!("list: {error:?}"));
    let deleted = store.delete(&id).map_err(|error| format!("delete: {error:?}"));
    let found = found?;
    deleted?;
    match found.iter().find(|(name, _)| *name == id) {
        Some((_, read)) if *read == data => Ok(()),
        Some(_) => Err("list: the item came back with other data".into()),
        None => Err("list: the item just written was not found".into()),
    }
}

/// Resolve the plugin's level filter, honoring `RUST_LOG` over the cfg
/// default. Plain `LevelFilter` only — no `env_logger`-style
/// `target=level` syntax. The spec asks devs be able to "crank it up
/// without rebuilding," which a single global level satisfies; the
/// plugin's native `.level()` is the only filter point we wire.
///
/// Unparseable values (typos like `RUST_LOG=verbose`) fall back to the
/// default rather than killing plugin init.
/// Whether a record reaches the log file. Without `RUST_LOG`, other crates
/// stop at Info: their debug output (the HTML parser logs every selector match
/// while a chapter is read) filled the 10 MB file in seconds and rotated it
/// under anything tailing the log. `RUST_LOG` still opens everything up.
fn keep_log_record(target: &str, level: log::Level, rust_log_set: bool) -> bool {
    rust_log_set || level <= log::Level::Info || target.starts_with("lantern")
}

fn resolve_log_level(default: log::LevelFilter) -> log::LevelFilter {
    std::env::var("RUST_LOG")
        .ok()
        .and_then(|s| s.trim().parse::<log::LevelFilter>().ok())
        .unwrap_or(default)
}

/// Entry point for the `lantern mcp` subcommand. Opens the SQLite
/// materialized view and serves the MCP protocol over stdin/stdout
/// until the client disconnects.
///
/// When `mcp_write_enabled` is `"true"` in the settings table, the DB
/// is opened read-write and a `SyncWriter` is constructed so write
/// tools can mutate the library. Otherwise the DB stays read-only.
///
/// Runs entirely outside the Tauri runtime — no plugins, no windows,
/// no event loop. Stderr is reserved for diagnostic messages so it
/// doesn't pollute the MCP wire on stdout.
pub fn mcp_stdio_main() {
    tls::install_crypto_provider();
    let local_dir = platform::paths::resolve_app_data_dir();
    // Deliberately does not accept the pre-rename filename: the rename runs
    // in the app's own startup path, and a second process racing it on the
    // same directory is exactly what must not happen.
    let db_path = local_dir.join(db::DB_FILE_NAME);

    if reset::is_pending(&local_dir) {
        eprintln!("lantern mcp: a data reset is pending — reopen the Lantern app first.");
        std::process::exit(1);
    }

    if !db_path.exists() {
        eprintln!(
            "lantern mcp: no library found at {} — launch the Lantern app at least once to initialize it.",
            db_path.display()
        );
        std::process::exit(1);
    }

    let write_enabled = is_mcp_write_enabled(&db_path);

    // The marker stores user intent, not unrestricted path authority. Only
    // use the shared directory after confirming it is still an accessible,
    // writable iCloud Drive folder; otherwise MCP stays on the local copy.
    let sync_enabled = sync::migration::is_sync_enabled(&local_dir);
    let shared_dir = sync_enabled
        .then(|| sync::migration::recorded_usable_sync_dir(&local_dir))
        .flatten();
    let data_dir = shared_dir.clone().unwrap_or_else(|| local_dir.clone());

    let (db, sync) = if write_enabled {
        let db = match Db::open_readwrite(&db_path) {
            Ok(mut db) => {
                db.set_data_dir(&data_dir);
                db
            }
            Err(e) => {
                eprintln!(
                    "lantern mcp: failed to open (rw) {}: {e}",
                    db_path.display()
                );
                std::process::exit(1);
            }
        };
        let device = sync::device::DeviceIdentity::load_or_create(&local_dir)
            .expect("failed to load device identity");
        let sw = SyncWriter::new(device.device_uuid);
        sw.set_process_lock_path(local_dir.join(".sync-transition.lock"));
        if sync_enabled {
            sw.set_should_queue(true);
        }
        if shared_dir.is_some() {
            sw.spawn_cover_writer();
        }
        (db, Some(sw))
    } else {
        let db = match Db::open_readonly(&db_path) {
            Ok(mut db) => {
                db.set_data_dir(&data_dir);
                db
            }
            Err(e) => {
                eprintln!("lantern mcp: failed to open {}: {e}", db_path.display());
                std::process::exit(1);
            }
        };
        (db, None)
    };

    let state = mcp::McpState::new(db, sync, Some(&local_dir));

    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");

    if let Err(e) = runtime.block_on(mcp::server::serve_stdio(state)) {
        eprintln!("lantern mcp: serve error: {e}");
        std::process::exit(1);
    }
}

/// Check whether `mcp_write_enabled` is `"true"` in the settings table.
/// Opens a temporary read-only connection just for this check.
fn is_mcp_write_enabled(db_path: &Path) -> bool {
    let Ok(conn) = rusqlite::Connection::open_with_flags(
        db_path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
    ) else {
        return false;
    };
    conn.query_row(
        "SELECT value FROM settings WHERE key = 'mcp_write_enabled'",
        [],
        |row| row.get::<_, String>(0),
    )
    .map(|v| v == "true")
    .unwrap_or(false)
}

/// Open the library database and the API-key store, seeding the default AI
/// profile. Any failure becomes the startup failure page rather than a panic
/// before the window exists.
fn open_stores(
    local_dir: &Path,
    data_dir: &Path,
) -> Result<(Db, bool, Secrets), startup_failure::StartupFailure> {
    use startup_failure::{FailedStore, StartupFailure};
    let library_failed =
        |error: error::AppError| StartupFailure::new(FailedStore::Library, &error, local_dir, data_dir);
    let (db, needs_cover_backfill) = Db::init_split(local_dir, data_dir).map_err(library_failed)?;
    sync::transfer::sweep_leftover_estimates(local_dir);
    ai::router::ensure_default_ai_profile(&db).map_err(library_failed)?;
    let secrets = Secrets::init(&local_dir.to_path_buf()).map_err(|error| {
        StartupFailure::new(FailedStore::Secrets, &error, local_dir, data_dir)
    })?;
    Ok((db, needs_cover_backfill, secrets))
}

/// Boot the sync engine: open EventLog, create ReplayEngine, spawn
/// watcher, wire the SyncWriter, and kick off the initial replay tick.
///
/// All iCloud I/O lives here (EventLog::open, watcher::spawn, initial
/// tick). Called from a background thread so setup() is never blocked.
fn boot_sync_engine(
    shared_dir: PathBuf,
    device_uuid: &str,
    db: &Db,
    sync_writer: &SyncWriter,
    sync_state: &SyncState,
    app_handle: &tauri::AppHandle,
    needs_cover_backfill: bool,
) -> error::AppResult<()> {
    let _transition = sync_writer.begin_transition()?;
    let local_dir: tauri::State<LocalDir> = app_handle.state();
    commands::sync::reconcile_local_blobs_to_ubiquity(&local_dir.0, &shared_dir)?;

    let log_path = shared_dir.join("logs").join(format!("{device_uuid}.jsonl"));
    let log = Arc::new(EventLog::open(&log_path, device_uuid, true)?);

    let engine = Arc::new(
        ReplayEngine::new(
            shared_dir.clone(),
            device_uuid.to_string(),
            Arc::clone(&log),
        )
        .with_app_handle(app_handle.clone()),
    );

    let watcher = sync::watcher::spawn(shared_dir, db.clone(), Arc::clone(&engine))?;

    // Atomic check-and-install: hold the engine mutex across both the
    // marker recheck and the state writes. sync_disable also locks
    // engine before clearing, so this prevents the race where disable
    // slips in between the check and the install.
    {
        let mut engine_guard = sync_state
            .engine
            .lock()
            .map_err(|e| error::AppError::Other(format!("engine mutex: {e}")))?;
        if !sync::migration::is_sync_enabled(&local_dir.0) {
            log::warn!("sync: boot finished but sync was disabled during boot — discarding engine");
            drop(watcher);
            return Ok(());
        }
        let mut watcher_guard = sync_state
            .watcher
            .lock()
            .map_err(|e| error::AppError::Other(format!("watcher mutex: {e}")))?;
        *engine_guard = Some(Arc::clone(&engine));
        *watcher_guard = Some(watcher);
        sync_writer.set_log(Some(Arc::clone(&log)));
        sync_writer.spawn_cover_writer();
        sync_writer.spawn_flush_worker(db.clone(), log);
    }

    let bg_engine = Arc::clone(&engine);
    let bg_db = db.clone();
    let bg_handle = app_handle.clone();
    std::thread::Builder::new()
        .name("sync-initial-tick".into())
        .spawn(move || {
            let result = bg_engine.tick_with_progress(&bg_db, Some(&bg_handle));
            if let Err(e) = result {
                log::warn!("sync: initial replay tick failed: {e}");
            }
            // Chained: DB backfill first (cover files → BLOBs), then
            // file backfill (BLOBs → .img). Sequential so .img writes
            // always see the full set of cover_data.
            if needs_cover_backfill {
                bg_db.backfill_cover_data();
            }
            let bg_writer: tauri::State<SyncWriter> = bg_handle.state();
            bg_writer.backfill_cover_files(&bg_db);
            // Peer imports can add text books after the startup scan ran.
            // Their source blobs are now reconciled, so build local reader
            // caches without holding the sync worker or UI thread.
            commands::books::schedule_pending_text_book_preparations(bg_handle.clone());
            commands::books::schedule_pending_book_conversions(bg_handle.clone());
            let _ = bg_handle.emit("sync-initial-tick-done", ());
        })
        .ok();

    Ok(())
}

/// Attach the application menu bar and its event handler.
///
/// `Builder::menu` and `Builder::on_menu_event` are `#[cfg(desktop)]` in Tauri,
/// so calling them unconditionally is a compile error for an ios/android target.
/// A phone has no menu bar and no Finder/Explorer to reveal logs in, so the
/// mobile arm is the identity function rather than a reduced menu.
#[cfg(desktop)]
fn install_menu(builder: tauri::Builder<tauri::Wry>) -> tauri::Builder<tauri::Wry> {
    builder
        .menu(|handle| {
            // Start from the per-platform default menu so the standard
            // App / Edit / View / Window entries stay intact. Only the
            // Help submenu is augmented — the default Help on macOS is
            // effectively empty (the About entry lives in the app menu),
            // so we append a single "Reveal Logs" item there.
            //
            // Label is English at boot. Tauri's `.menu()` callback runs
            // before `.setup()`, so the user-language setting (in the
            // SQLite `settings` table) isn't readable yet. The i18n keys
            // (`menu.help.revealLogs`) exist in en.json/zh.json for the
            // Settings UI; menu localization would mean deferring menu
            // construction to setup() via `app.set_menu()`. Tracked as a
            // follow-up.  [[follow-up-220-menu-i18n]]
            let menu = tauri::menu::Menu::default(handle)?;
            let label = if cfg!(target_os = "macos") {
                "Reveal Logs in Finder"
            } else {
                "Show Logs in Explorer"
            };
            if let Some(help_kind) = menu.get(tauri::menu::HELP_SUBMENU_ID) {
                if let Some(help) = help_kind.as_submenu() {
                    let item = tauri::menu::MenuItem::with_id(
                        handle,
                        "reveal_logs",
                        label,
                        true,
                        None::<&str>,
                    )?;
                    help.append(&item)?;
                }
            }

            // "Check for Updates…" belongs in the app submenu — items[0] on
            // macOS, the "Lantern" menu — directly under About, which is
            // where a Mac user looks for it. Index 1 is the slot right after
            // About. Windows/Linux placement is deliberately out of scope for
            // this pass; the launch auto-check still runs there.
            //
            // English at boot for the same reason as the item above.
            #[cfg(target_os = "macos")]
            if let Some(app_kind) = menu.items()?.first() {
                if let Some(app_submenu) = app_kind.as_submenu() {
                    let item = tauri::menu::MenuItem::with_id(
                        handle,
                        "check_for_updates",
                        "Check for Updates…",
                        true,
                        None::<&str>,
                    )?;
                    app_submenu.insert(&item, 1)?;
                }
            }

            Ok(menu)
        })
        .on_menu_event(|app, event| {
            if event.id() == "reveal_logs" {
                if let Err(e) = commands::app::reveal_logs(app.clone()) {
                    log::warn!("menu: reveal_logs failed: {e}");
                }
            }
            // The update UI lives in the main window, which on macOS may be
            // hidden (red button hides rather than closes), so surface it
            // before asking it to check — otherwise the click does nothing
            // visible.
            if event.id() == "check_for_updates" {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.set_focus();
                }
                let _ = app.emit("menu:check-for-updates", ());
            }
        })
}

#[cfg(mobile)]
fn install_menu(builder: tauri::Builder<tauri::Wry>) -> tauri::Builder<tauri::Wry> {
    builder
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // First line on purpose: the file target initializes lazily on the first
    // `log::` call, so a panic during plugin init still lands in the log.
    panic_hook::install();
    tls::install_crypto_provider();

    let default_level = if cfg!(debug_assertions) {
        log::LevelFilter::Debug
    } else {
        log::LevelFilter::Info
    };
    let level = resolve_log_level(default_level);
    let rust_log_set = std::env::var("RUST_LOG").is_ok();

    // Debug-only smoke trigger for the panic-hook pipeline. Reproduces
    // spec smoke #5: `LANTERN_PANIC_TEST=1 cargo run` arms a panicking
    // thread 5s after launch so we can verify the hook chained, the
    // backtrace landed in the log file, and the OS CrashReporter still
    // fired. Gated on debug builds so it can't ship to users.
    #[cfg(debug_assertions)]
    if std::env::var("LANTERN_PANIC_TEST").is_ok() {
        std::thread::spawn(|| {
            std::thread::sleep(std::time::Duration::from_secs(5));
            panic!("LANTERN_PANIC_TEST: intentional panic for smoke testing the panic hook");
        });
    }

    // First: a launch that only hands a book to the Lantern already running
    // exits in here, before any other plugin starts.
    let builder = platform::open_files::register_plugins(tauri::Builder::default())
        .plugin(
            tauri_plugin_log::Builder::new()
                .targets([
                    tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::Folder {
                        path: platform::paths::resolve_log_dir(),
                        file_name: Some("lantern".into()),
                    }),
                    #[cfg(debug_assertions)]
                    tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::Stdout),
                ])
                .level(level)
                .filter(move |meta| keep_log_record(meta.target(), meta.level(), rust_log_set))
                .max_file_size(10 * 1024 * 1024)
                .rotation_strategy(tauri_plugin_log::RotationStrategy::KeepSome(3))
                .build(),
        )
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_os::init());

    let builder = platform::update::register_plugins(builder);
    let builder = platform::register_plugins(builder);

    // Phones only, like the dependency itself (Cargo.toml, capabilities/mobile.json).
    #[cfg(mobile)]
    let builder = builder.plugin(tauri_plugin_haptics::init());

    let app = install_menu(builder)
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Focused(true) = event {
                // Another device may have changed an AI service meanwhile.
                credential_sync::nudge();
            }
            if let tauri::WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) = event {
                commands::books::import_external_paths(paths.clone(), window.app_handle().clone());
            }

            // On macOS, closing the main window via the red button should hide
            // it, not quit the app — matches the standard Mac convention. The
            // user reopens it from the dock icon (RunEvent::Reopen below) or
            // by relaunching from Spotlight. cmd-Q still quits because that
            // path goes through applicationShouldTerminate, not CloseRequested.
            //
            // Reader windows are unaffected and close normally.
            #[cfg(target_os = "macos")]
            if window.label() == "main" {
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    if !commands::reader_exit::has_reader(window.app_handle(), window.label()) {
                        let _ = window.hide();
                    }
                }
            }
            #[cfg(not(target_os = "macos"))]
            {
                let _ = (window, event);
            }
        })
        .setup(|app| {
            platform::on_setup();
            let local_dir = {
                let base = app
                    .path()
                    .app_data_dir()
                    .expect("failed to resolve app data dir");
                if platform::paths::separate_dev_data_dir() {
                    base.with_file_name("com.klaragraff.lantern-dev")
                } else {
                    base
                }
            };
            std::fs::create_dir_all(&local_dir).expect("failed to create app data dir");
            // The library window's traffic lights. The config no longer places
            // them (see commands/traffic_lights.rs), so this does, before the
            // hidden window is first shown; the page moves them with the zoom.
            if let Some(window) = app.get_webview_window(commands::traffic_lights::MAIN_WINDOW_LABEL) {
                commands::traffic_lights::place(
                    &window,
                    commands::traffic_lights::DEFAULT_X,
                    commands::traffic_lights::DEFAULT_Y,
                );
            }
            // 重置全部数据 finishes here, before anything below opens a file
            // in this directory. See `reset` for why it cannot run in-session.
            reset::apply_pending_at_launch(&local_dir);
            // 从备份恢复 swaps its snapshot in here, for the same reason.
            restore::apply_pending_at_launch(&local_dir);
            // The `$APPDATA/**` scopes in tauri.conf.json and the default
            // capability are resolved from the bundle identifier, which never
            // carries the `-dev` suffix the debug data dir above uses. Without
            // widening them here, every book the reader opens in a dev build
            // fails the asset protocol with a 403. Release builds already agree.
            #[cfg(debug_assertions)]
            {
                use tauri_plugin_fs::FsExt;
                if let Err(error) = app.asset_protocol_scope().allow_directory(&local_dir, true) {
                    log::warn!("dev: failed to widen the asset protocol scope: {error}");
                }
                if let Err(error) = app.fs_scope().allow_directory(&local_dir, true) {
                    log::warn!("dev: failed to widen the fs scope: {error}");
                }
            }
            std::fs::create_dir_all(local_dir.join("prepared"))
                .expect("failed to create text preparation cache");
            // Before the caches have anything in them to be backed up.
            backup::exclude_regenerable_paths(&local_dir);
            // The local imported-font dir. When sync is on the fonts live in the
            // shared directory instead, which is granted asset access further
            // down alongside the other blobs — this grant covers the sync-off
            // case and the pre-migration files still sitting here.
            let imported_font_dir = local_dir.join("imported-fonts");
            std::fs::create_dir_all(&imported_font_dir)
                .expect("failed to create imported font directory");
            app.asset_protocol_scope()
                .allow_directory(&imported_font_dir, true)
                .expect("failed to allow imported fonts in asset scope");

            // Self-heal: if .sync_setting survived but the SQLite file
            // was deleted (e.g. user cleared app data via Finder, which
            // skips hidden dot-files), remove the stale marker so the
            // app starts fresh.
            if !db::library_exists_in(&local_dir) && sync::migration::is_sync_enabled(&local_dir) {
                log::warn!(
                    "sync: {} missing but .sync_setting survived — \
                     clearing stale marker to start fresh",
                    db::DB_FILE_NAME
                );
                let _ = std::fs::remove_file(local_dir.join(".sync_setting"));
            }

            // The marker stores intent only. Never create or serve blobs from
            // a recorded path unless it remains inside iCloud Drive and is
            // writable this launch.
            let sync_enabled = sync::migration::is_sync_enabled(&local_dir);
            let ubiquity_dir = sync_enabled
                .then(|| sync::migration::recorded_usable_sync_dir(&local_dir))
                .flatten();

            let device =
                DeviceIdentity::load_or_create(&local_dir).expect("failed to load device id");

            // When sync is on, blobs (books/, covers/) live in iCloud;
            // otherwise they're local.
            let data_dir = ubiquity_dir.clone().unwrap_or_else(|| local_dir.clone());
            if let Some(shared_dir) = ubiquity_dir.as_ref() {
                app.asset_protocol_scope()
                    .allow_directory(shared_dir, true)
                    .expect("failed to allow selected sync folder in asset scope");
            }
            // Registered before either store opens: the exit and window-close
            // paths read it, and they run on the startup failure page too.
            app.manage(commands::reader_exit::ReaderExit::default());
            let (db, needs_cover_backfill, secrets) = match open_stores(&local_dir, &data_dir) {
                Ok(stores) => stores,
                Err(failure) => {
                    log::error!(
                        "lantern start v{version} failed: {store:?} would not open: {detail}",
                        version = env!("CARGO_PKG_VERSION"),
                        store = failure.info.store,
                        detail = failure.info.detail,
                    );
                    // Nothing else is registered: the main window asks for
                    // this first and renders the failure page instead of the
                    // app, so no command that needs the library is reached.
                    app.manage(failure);
                    return Ok(());
                }
            };

            // DB cover backfill for non-sync users. When sync boots, the
            // initial-tick thread handles both DB and .img backfill sequentially.
            let sync_will_boot = ubiquity_dir.is_some();
            if needs_cover_backfill && !sync_will_boot {
                let backfill_db = db.clone();
                std::thread::Builder::new()
                    .name("cover-backfill".into())
                    .spawn(move || {
                        backfill_db.backfill_cover_data();
                    })
                    .ok();
            }

            // Local calibration (migration 046): recompute at most once a
            // day, off the UI-critical path. The computation itself is a
            // couple of bounded SQL aggregates — see
            // calibration::maybe_recompute_daily — but every other startup
            // DB touch here (cover backfill, OCR recovery) already runs off
            // this thread or after setup returns, and there is no reason
            // for a reader's launch to wait on this one either.
            {
                let calibration_db = db.clone();
                std::thread::Builder::new()
                    .name("local-calibration".into())
                    .spawn(move || {
                        let now = crate::time::now_ms();
                        if let Err(error) =
                            calibration::maybe_recompute_daily(&calibration_db, now)
                        {
                            log::warn!("calibration: daily recompute failed: {error}");
                        }
                    })
                    .ok();
            }

            log::info!(
                "lantern start v{version} os={os} arch={arch} data_dir={data_dir} schema_v={schema}",
                version = env!("CARGO_PKG_VERSION"),
                os = std::env::consts::OS,
                arch = std::env::consts::ARCH,
                data_dir = data_dir.display(),
                schema = db.schema_version(),
            );
            // Every per-day count follows this zone; the iOS and Android smoke
            // runs check this line (src/time.rs).
            log::info!("time zone: {}", time::local_zone_report());

            // Before any background worker exists, so none of them can be
            // mid-write the first time the user swipes the app away.
            lifecycle::install(db.clone());

            let sync_writer = SyncWriter::new(device.device_uuid.clone());
            sync_writer.set_process_lock_path(local_dir.join(".sync-transition.lock"));
            if sync_enabled {
                sync_writer.set_should_queue(true);
            }

            // Register managed state immediately so setup() returns fast
            // and the webview can render. The sync engine boots on a
            // background thread — EventLog::open, watcher::spawn, and the
            // initial tick all touch iCloud paths that can stall for
            // seconds when files are evicted. Running them here would
            // white-screen the app.

            // Watch the MCP sentinel file so the UI can refresh when an
            // MCP subprocess writes to the library. The sentinel is a
            // tiny JSON file (~80 bytes) that the MCP subprocess
            // overwrites after each write tool invocation.
            let mcp_notify_path = local_dir.join(".mcp-notify");
            let app_handle = app.handle().clone();
            mcp::notify::spawn_watcher(mcp_notify_path, app_handle);

            #[cfg(not(any(target_os = "ios", target_os = "android")))]
            let ocr_manager = {
                let manager = commands::ocr::manager::OcrJobManager::default();
                if let Err(error) = manager.recover_interrupted(&db) {
                    log::warn!("ocr: failed to recover interrupted jobs: {error}");
                }
                manager
            };
            app.manage(LocalDir(local_dir.clone()));
            app.manage(background_jobs::BackgroundJobs::default());
            app.manage(db);
            app.manage(secrets);
            app.manage(device);
            app.manage(sync_writer);
            app.manage(SyncState::new(None, None));
            app.manage(commands::transfer::PendingImport::default());
            app.manage(commands::books::OpenRequest::default());
            app.manage(commands::remote_sync::RemoteSyncState::default());
            // iOS: the cloud-drive runner hears of going to the back and
            // coming back from UIKit itself; the last pass then starts before
            // the page is frozen.
            {
                let handle = app.handle().clone();
                platform::background_task::on_enter_background(move || {
                    commands::remote_sync::remote_sync_set_foreground(handle.clone(), false);
                });
                let handle = app.handle().clone();
                platform::background_task::on_enter_foreground(move || {
                    commands::remote_sync::remote_sync_set_foreground(handle.clone(), true);
                });
                // Android: book files wait for Wi-Fi unless the reader allowed
                // mobile data (package 10); the OS reports every change.
                platform::network::watch(app.handle(), |app| {
                    commands::remote_sync::apply_network(app);
                });
            }
            #[cfg(not(any(target_os = "ios", target_os = "android")))]
            app.manage(ocr_manager);
            #[cfg(not(any(target_os = "ios", target_os = "android")))]
            {
                use tauri::Listener;
                app.manage(commands::library_backup::LibraryBackup::default());
                let handle = app.handle().clone();
                app.listen("book-imported", move |_| {
                    commands::library_backup::schedule_auto(&handle);
                });
                commands::library_backup::spawn_watcher(app.handle().clone());
            }

            // TXT, Markdown, and HTML books keep their source files in the
            // library, while their reader documents are local derived caches.
            // Resume any interrupted work after managed state is available;
            // this deliberately runs away from setup's UI-critical path.
            commands::books::resume_interrupted_text_book_preparations(app.handle().clone());
            commands::offline_dictionary::resume_pending(app.handle());
            commands::books::resume_interrupted_book_conversions(app.handle().clone());
            commands::book_difficulty::resume_interrupted_book_difficulty(app.handle().clone());
            // A discussion answer the app quit in the middle of keeps what it
            // wrote, marked 上次没写完. Before the webview can ask a new
            // question in that discussion, so the kept text stays above it.
            commands::ai::resume_interrupted_chat_answers(app.handle().clone());

            // Books opened from other apps ("Open with", "Share") on Android.
            // Started only now, with the library's state managed, so the book
            // that launched the app is imported rather than dropped.
            platform::book_intake::start_receiving(app.handle(), |app, received| {
                commands::books::import_received_files(received, app);
            });
            // Books opened from the file manager (a double-click on Windows,
            // 打开方式 on macOS), by the same rule.
            platform::open_files::start_receiving(app.handle(), |app, launches| {
                commands::books::open_external_paths(launches, app);
            });

            // Fill in book_difficulty_sections (migration 057) for books
            // analyzed before that table existed. Pure local recomputation
            // from the file already on disk, paced across launches — see
            // the module doc for why this needs no switch and no AppHandle.
            {
                let db = app.state::<Db>().inner().clone();
                commands::book_difficulty_backfill::spawn_on_start(db);
            }
            // Fill in the file hash of books imported before it was kept
            // (migration 018), so the same file opened again finds them.
            commands::books::spawn_source_hash_backfill(app.state::<Db>().inner().clone());
            credential_sync::spawn(app.handle().clone());

            // Boot the sync engine on a background thread. Everything
            // that touches iCloud paths (EventLog::open, watcher::spawn,
            // initial tick) runs here so setup() is never blocked by
            // bird/NSFileCoordinator stalls or evicted-file downloads.
            //
            // The SyncWriter is already in queue-only mode (if sync is
            // enabled), so any writes the user makes before the engine
            // finishes booting are safely queued in _pending_publish
            // and drained on the first successful tick.
            let should_boot = ubiquity_dir.clone();
            if let Some(ub) = should_boot {
                let bg_handle = app.handle().clone();
                let bg_needs_backfill = needs_cover_backfill;
                std::thread::Builder::new()
                    .name("sync-boot".into())
                    .spawn(move || {
                        let bg_db: tauri::State<Db> = bg_handle.state();
                        let bg_writer: tauri::State<SyncWriter> = bg_handle.state();
                        let bg_device: tauri::State<DeviceIdentity> = bg_handle.state();
                        let bg_sync: tauri::State<SyncState> = bg_handle.state();
                        match boot_sync_engine(
                            ub,
                            &bg_device.device_uuid,
                            &bg_db,
                            &bg_writer,
                            &bg_sync,
                            &bg_handle,
                            bg_needs_backfill,
                        ) {
                            Ok(()) => {
                                log::info!("sync: engine booted (replay + watcher active)");
                                if commands::remote_sync::drive_mode(&bg_handle.state::<LocalDir>().0).is_some() {
                                    if let Err(e) = commands::remote_sync::start(&bg_handle, false) {
                                        log::error!("sync: cloud-drive transfer did not start: {e}");
                                    }
                                }
                                let _ = bg_handle.emit("sync-status-changed", ());
                            }
                            Err(e) => {
                                log::error!("sync: failed to boot sync engine: {e}");
                            }
                        }
                    })
                    .ok();
            } else if sync_enabled {
                log::warn!(
                    "sync: skipping engine boot — selected sync folder not reachable \
                     this launch; outbox preserved for the next launch"
                );
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::reader_exit::reader_exit_register,
            commands::reader_exit::reader_exit_ack,
            commands::reader_exit::reader_close_saved,
            // App lifecycle
            commands::app::app_ready,
            commands::app::reveal_logs,
            commands::app::app_build_info,
            commands::app::read_pool_waits,
            commands::app::log_webview_warning,
            commands::traffic_lights::set_traffic_light_position,
            commands::traffic_lights::read_traffic_lights,
            commands::traffic_lights::e2e_window_action,
            startup_failure::startup_failure,
            #[cfg(not(any(target_os = "ios", target_os = "android")))]
            commands::library_backup::startup_restore_choose,
            #[cfg(not(any(target_os = "ios", target_os = "android")))]
            commands::library_backup::startup_restore_apply,
            // Self-update. Registered everywhere; on mobile they report
            // UPDATE_UNSUPPORTED (`platform::update`).
            commands::app_update::update_check,
            commands::app_update::update_download,
            commands::app_update::update_install,
            // Books
            #[cfg(not(any(target_os = "ios", target_os = "android")))]
            commands::library_backup::library_backup_status,
            #[cfg(not(any(target_os = "ios", target_os = "android")))]
            commands::library_backup::library_backup_choose_dir,
            #[cfg(not(any(target_os = "ios", target_os = "android")))]
            commands::library_backup::library_backup_run,
            #[cfg(not(any(target_os = "ios", target_os = "android")))]
            commands::library_backup::library_backup_cancel,
            #[cfg(not(any(target_os = "ios", target_os = "android")))]
            commands::library_backup::library_backup_set_auto,
            #[cfg(not(any(target_os = "ios", target_os = "android")))]
            commands::library_backup::library_restore_choose,
            #[cfg(not(any(target_os = "ios", target_os = "android")))]
            commands::library_backup::library_restore_apply,
            commands::books::import_book_from_dialog,
            commands::books::take_open_request,
            commands::books::list_books,
            commands::books::move_book,
            commands::books::get_book,
            commands::books::get_book_counts,
            commands::books::delete_book,
            commands::books::update_reading_progress,
            commands::books::mark_finished,
            commands::books::update_book_status,
            commands::books::update_book_pages,
            commands::books::check_book_available,
            commands::books::diagnose_book_file,
            icloud::download::cancel_book_download,
            commands::books::cover_image_preview,
            commands::books::update_book_cover,
            commands::books::update_book_metadata,
            commands::books::get_text_book_document,
            commands::books::retry_text_book_preparation,
            commands::books::get_converted_book_path,
            commands::books::retry_book_conversion,
            commands::books::book_conversion_available,
            // Local vocabulary-difficulty preview (pure table lookup, never
            // synced — see migration 041)
            commands::book_difficulty::get_book_difficulty,
            commands::book_difficulty::compute_book_difficulty,
            commands::book_difficulty::set_book_difficulty_override,
            // Open-card read-only queries (docs/impls/archive/book-open-card-mockup.html)
            commands::book_difficulty::get_vocab_pass_rates,
            commands::book_difficulty::get_book_difficulty_sections,
            commands::book_difficulty::get_reading_pace,
            // Reader-relative coverage — the same book counted against this
            // reader's own known words rather than against the frequency
            // table (migration 066, docs/impls/archive/handoff-coverage-and-aliases.md §2)
            commands::coverage::get_book_coverage,
            commands::coverage::compute_book_coverage,
            commands::coverage::get_vocab_profile,
            commands::coverage::get_book_unknown_words,
            commands::coverage::list_shelf_coverage,
            commands::coverage::preview_vocab_profile_clear,
            commands::coverage::clear_vocab_profile,
            // Local reading history and optional AI prose (never synced)
            commands::reading_stats::record_reading_session,
            commands::reading_stats::checkpoint_reading_session,
            commands::reading_stats::get_reading_stats_dashboard,
            commands::reading_stats::generate_reading_review,
            commands::reading_stats::run_book_finished_analysis,
            commands::reading_stats::save_reading_review,
            // Raw viewport dwell/exposure collection for the future
            // mastery/review engine (device-local for now; see the
            // migration's header comment for the sync note).
            commands::reading_behavior::record_reading_behavior_batch,
            commands::reading_behavior::list_word_exposures,
            // Optional local scanned-PDF OCR runtime and job pipeline.
            // Desktop-only — see the cfgs in `commands::ocr` for why. Only the
            // pipeline is gated; the asset resolver behind it ships everywhere.
            #[cfg(not(any(target_os = "ios", target_os = "android")))]
            commands::ocr::package::ocr_package_status,
            #[cfg(not(any(target_os = "ios", target_os = "android")))]
            commands::ocr::package::ocr_package_download,
            #[cfg(not(any(target_os = "ios", target_os = "android")))]
            commands::ocr::package::ocr_package_cancel,
            #[cfg(not(any(target_os = "ios", target_os = "android")))]
            commands::ocr::package::ocr_package_uninstall,
            #[cfg(not(any(target_os = "ios", target_os = "android")))]
            commands::ocr::manager::ocr_start,
            #[cfg(not(any(target_os = "ios", target_os = "android")))]
            commands::ocr::manager::ocr_cancel,
            #[cfg(not(any(target_os = "ios", target_os = "android")))]
            commands::ocr::manager::ocr_retry,
            #[cfg(not(any(target_os = "ios", target_os = "android")))]
            commands::ocr::manager::ocr_job_status,
            #[cfg(not(any(target_os = "ios", target_os = "android")))]
            commands::ocr::manager::ocr_assets_overview,
            #[cfg(not(any(target_os = "ios", target_os = "android")))]
            commands::ocr::manager::ocr_asset_delete,
            commands::ai::ai_vocab_gloss,
            commands::ai::ai_reindex_book,
            commands::ai::ai_update_book_index,
            commands::ai::ai_stop_book_index,
            commands::ai::ai_books_needing_index,
            commands::ai::ai_reindex_converted_books,
            commands::ai::ai_index_all_books,
            commands::ai::ai_stop_index_all_books,
            commands::ai::ai_index_all_books_status,
            commands::ai::context_line_progress,
            commands::ai::resume_context_lines,
            commands::ai::ai_index_details,
            commands::ai::get_book_overview,
            commands::ai::update_book_overview,
            commands::ai::update_book_section_summary,
            commands::ai::ai_regenerate_book_summaries,
            commands::ai::list_person_aliases,
            commands::ai::list_people_so_far,
            commands::ai::build_person_aliases,
            commands::ai::add_person_alias,
            commands::ai::teach_description_alias,
            commands::ai::delete_person_alias,
            commands::ai::clear_person_aliases,
            // Settings
            commands::settings::get_all_settings,
            commands::settings::ai_api_key_configured,
            commands::settings::ai_vector_retrieval_status,
            commands::settings::ai_embedding_probe,
            commands::settings::set_ai_vector_retrieval,
            commands::settings::set_ai_api_key,
            commands::settings::ai_active_profile,
            commands::settings::ai_list_profiles,
            commands::settings::ai_slowed_at,
            commands::settings::ai_create_profile,
            commands::settings::ai_add_service_models,
            commands::settings::ai_set_service_key,
            commands::settings::ai_rename_service,
            commands::settings::ai_delete_service,
            commands::settings::ai_save_profile,
            commands::settings::ai_update_profile,
            commands::settings::ai_set_profile_enabled,
            commands::settings::ai_reorder_profiles,
            commands::settings::ai_delete_profile,
            commands::settings::ai_list_models,
            commands::settings::ai_check_model,
            commands::settings::ai_model_checks,
            commands::settings::ai_check_models_due,
            commands::settings::ai_reasoning_effort_options,
            commands::settings::ai_forget_reasoning_effort_options,
            commands::settings::ai_test_profile,
            commands::settings::ai_list_credentials,
            commands::settings::ai_add_credential,
            commands::settings::ai_replace_credential,
            commands::settings::ai_set_credential_enabled,
            commands::settings::ai_reorder_credentials,
            commands::settings::ai_delete_credential,
            credential_sync::ai_config_sync_status,
            credential_sync::ai_config_sync_set_enabled,
            credential_sync::ai_config_sync_now,
            credential_sync::ai_config_sync_pairing_code,
            credential_sync::ai_config_sync_pair,
            credential_sync::ai_config_sync_start_over,
            commands::settings::ai_test_credential,
            commands::settings::get_setting,
            commands::settings::set_setting,
            commands::settings::set_settings_bulk,
            commands::settings::get_book_settings,
            commands::settings::set_book_settings_bulk,
            commands::settings::delete_book_settings,
            commands::settings::list_reader_setting_conflicts,
            commands::settings::promote_book_settings_to_global,
            commands::settings::undo_promote_book_settings,
            commands::settings::open_settings_on_main,
            commands::settings::open_library_on_main,
            // Local reading fonts (font binaries are never synced)
            commands::fonts::import_custom_fonts,
            commands::fonts::list_custom_fonts,
            commands::fonts::delete_custom_font,
            // The reader's background picture (local only, never synced)
            commands::reader_background::import_reader_background,
            commands::reader_background::clear_reader_background,
            commands::enhanced_fonts::enhanced_font_status,
            commands::enhanced_fonts::enhanced_font_download,
            commands::enhanced_fonts::enhanced_font_set_enabled,
            commands::enhanced_fonts::enhanced_font_remove,
            // Dictionary pronunciation audio (cached on disk, never synced)
            commands::dictionary::dictionary_gloss,
            commands::dictionary::dictionary_lookup_word,
            commands::offline_dictionary::offline_dictionary_status,
            commands::offline_dictionary::offline_dictionary_download,
            commands::offline_dictionary::offline_dictionary_cancel,
            commands::offline_dictionary::offline_dictionary_remove_ecdict,
            commands::offline_dictionary::offline_dictionary_import_mdx,
            commands::offline_dictionary::offline_dictionary_remove_mdx,
            commands::dictionary_glance::record_dictionary_glance,
            commands::speech::speech_dictionary_audio,
            commands::speech::speech_edge_audio,
            commands::speech::speech_custom_audio,
            commands::speech::speech_custom_key_configured,
            commands::speech::set_speech_custom_key,
            commands::speech::speech_cache_stats,
            commands::speech::speech_cache_clear,
            commands::speech::speech_list_models,
            commands::speech::speech_voice_options,
            commands::speech::speech_forget_voice_options,
            // Learner profile and exam-to-CEFR estimates
            commands::language_assessments::estimate_cefr,
            commands::language_assessments::summarize_language_assessments,
            commands::language_assessments::save_language_assessment,
            commands::language_assessments::list_language_assessments,
            commands::language_assessments::delete_language_assessment,
            // Bookmarks & Highlights
            commands::bookmarks::add_bookmark,
            commands::bookmarks::remove_bookmark,
            commands::bookmarks::list_bookmarks,
            commands::bookmarks::add_highlight,
            commands::bookmarks::remove_highlight,
            commands::bookmarks::replace_highlights,
            commands::bookmarks::list_highlights,
            commands::bookmarks::update_highlight_color,
            // Highlights nobody drew: derived from lookups and quoted passages
            commands::auto_highlights::list_auto_highlights,
            commands::auto_highlights::set_auto_highlight_dismissed,
            commands::auto_highlights::promote_auto_highlight,
            // Learning notes and automatic whole-book word markers
            commands::notes::save_note,
            commands::notes::delete_note,
            commands::notes::list_notes,
            commands::notes::list_context_notes,
            commands::annotations::list_annotations,
            commands::word_marks::ensure_word_mark_rule,
            commands::word_marks::find_covering_word_mark_rule,
            commands::word_marks::set_word_mark_rule_enabled,
            commands::word_marks::remove_word_mark,
            commands::word_marks::list_word_marks,
            commands::word_marks::set_word_mark_exception,
            commands::word_marks::list_word_mark_exceptions,
            commands::word_marks::ensure_lookup_occurrence_mark,
            commands::word_marks::set_lookup_occurrence_mark_enabled,
            commands::word_marks::list_lookup_occurrence_marks,
            commands::reader_marks::reader_marks_for_word,
            commands::reader_marks::reader_marks_revision,
            commands::word_marks::clear_lookup_marks_for_book,
            commands::word_marks::list_word_forms,
            commands::word_marks::set_word_forms,
            commands::word_marks::get_word_forms,
            // Collections
            commands::collections::list_collections,
            commands::collections::create_collection,
            commands::collections::rename_collection,
            commands::collections::delete_collection,
            commands::collections::reorder_collections,
            commands::collections::add_book_to_collection,
            commands::collections::remove_book_from_collection,
            commands::collections::list_books_in_collection,
            // AI
            commands::ai::ai_chat,
            commands::ai::ai_chat_answer_snapshot,
            commands::ai::ai_chat_stop,
            commands::ai::ai_network_changed,
            commands::ai::ai_prepare_book,
            commands::ai::get_book_ai_state,
            commands::ai::ai_learning_card,
            commands::ai::ai_optimize_prompt,
            commands::ai::ai_custom_action,
            commands::ai::ai_complete_text,
            commands::ai::ai_xray,
            commands::ai::ai_word_forms,
            commands::ai::word_memory_hint,
            commands::ai::ai_explain,
            commands::ai::ai_generate_title,
            commands::ai::ai_cancel,
            commands::ai::ai_usage_summary,
            commands::ai::ai_request_counts_summary,
            // OAuth
            commands::oauth::openai_oauth_login,
            commands::oauth::openai_oauth_status,
            commands::oauth::openai_oauth_logout,
            // Vocabulary
            commands::vocab::add_vocab_word,
            commands::vocab::get_vocab_card_snapshot,
            commands::vocab::update_vocab_card,
            commands::vocab::remove_vocab_word,
            commands::vocab::list_vocab_words,
            commands::vocab::check_vocab_exists,
            commands::vocab::check_vocab_exists_global,
            commands::vocab::list_all_vocab_words,
            commands::vocab::update_vocab_mastery,
            commands::vocab::record_vocab_review,
            commands::vocab::list_vocab_due_for_review,
            commands::vocab::get_vocab_stats,
            commands::vocab::export_vocab_backup,
            commands::vocab::preview_vocab_import,
            commands::vocab::import_vocab_backup,
            commands::vocab::bulk_delete_vocab_words,
            commands::vocab::bulk_update_vocab_mastery,
            commands::vocab_regloss::regenerate_vocab_definition,
            commands::vocab_learning::get_vocab_learning_dashboard,
            commands::review_piles::list_review_piles,
            commands::review_pile_ai::refresh_review_pile_curation,
            commands::review_pile_ai::review_pile_curation,
            commands::mastery_events::list_mastery_events,
            // The one gate every system-initiated AI call passes through
            commands::auto_analysis::auto_analysis_console,
            commands::auto_analysis::set_auto_analysis_enabled,
            commands::auto_analysis::set_all_auto_analysis_enabled,
            commands::auto_analysis::note_manual_analysis_run,
            commands::auto_analysis::dismiss_auto_analysis_recommendation,
            // The declared level, held against the reader's own record.
            // Reads and remembers a dismissal; never writes cefr_level.
            commands::level_observation::get_level_observation,
            commands::level_observation::dismiss_level_observation,
            // User profile — a reader-written free-text segment plus seven
            // system-derived dimension cards. See commands::profile's module
            // doc; injecting either segment into follow-up prompts is a
            // later batch.
            commands::profile::profile_get,
            commands::profile::profile_card_evidence,
            commands::profile::profile_injection_preview,
            commands::profile::profile_save_text,
            commands::profile::profile_save_draft,
            commands::profile::profile_move_card,
            commands::profile::profile_undo_move,
            commands::profile::profile_delete_card,
            commands::profile::profile_delete_all,
            commands::profile::profile_summarize_now,
            commands::profile::profile_compress_text,
            commands::profile::profile_tidy_text,
            // Quiz-scroll (词卷) papers + wrong-word repetition pool
            // Local lookup history
            commands::lookup_history::save_lookup_record,
            commands::lookup_history::get_cached_lookup,
            commands::lookup_history::list_lookup_records,
            commands::lookup_history::list_all_lookup_records,
            commands::lookup_history::delete_lookup_record,
            commands::lookup_history::clear_lookup_records,
            commands::lookup_history::prune_lookup_records,
            // Persisted AI explanations — cache (saved = 0) plus reader-saved
            // list (saved = 1). See docs/impls/archive/q257-persist-explanations.md.
            commands::explanations::get_cached_explanation,
            commands::pregloss::pregloss_section,
            commands::pregloss_select::pregloss_visible,
            commands::pregloss_select::pregloss_feedback,
            commands::sentence_gloss::sentence_gloss_section,
            commands::sentence_gloss::sentence_gloss_visible,
            commands::sentence_gloss::sentence_gloss_feedback,
            commands::weave::weave_section,
            commands::weave_select::weave_visible,
            commands::weave_select::weave_claim_anchors,
            commands::explanations::save_explanation,
            commands::explanations::set_explanation_saved,
            commands::explanations::list_explanations,
            commands::explanations::delete_explanation,
            commands::explanations::prune_explanation_cache,
            // Chats
            commands::chats::create_chat,
            commands::chats::list_chats,
            commands::chats::find_chat_by_context_cfi,
            commands::chats::list_all_chats,
            commands::chats::get_chat,
            commands::chats::delete_chat,
            commands::chats::rename_chat,
            commands::chats::list_chat_messages,
            commands::chats::save_chat_message,
            commands::chats::replace_chat_message,
            // Translation
            commands::translation::ai_translate_passage,
            // MCP client integrations
            commands::mcp::mcp_integration_status,
            commands::mcp::mcp_set_integration,
            commands::mcp::mcp_config_snippet,
            commands::mcp::mcp_set_write_access,
            commands::mcp::mcp_list_pending_approvals,
            commands::mcp::mcp_get_approval,
            commands::mcp::mcp_approve_action,
            commands::mcp::mcp_reject_action,
            // Sync
            commands::sync::sync_status,
            commands::transfer::transfer_export,
            commands::transfer::transfer_choose_import,
            commands::transfer::transfer_import,
            commands::transfer::transfer_cancel_import,
            commands::sync::sync_reveal_folder,
            commands::sync::sync_enable,
            commands::sync::sync_disable,
            commands::app::reset_data_summary,
            commands::app::reset_all_data,
            commands::sync::sync_now,
            commands::sync::sync_cancel,
            commands::sync::sync_compact,
            commands::sync::sync_remove_peer,
            commands::remote_sync::remote_sync_status,
            commands::remote_sync::remote_sync_test,
            commands::remote_sync::remote_sync_enable,
            commands::remote_sync::remote_sync_disable,
            commands::remote_sync::remote_sync_now,
            commands::remote_sync::remote_sync_set_foreground,
            commands::remote_sync::remote_sync_leave_icloud,
            commands::remote_sync::remote_sync_add_icloud,
            commands::remote_sync::remote_sync_confirm_deletions,
            commands::remote_sync::remote_sync_take_over,
            commands::remote_sync::remote_sync_retry_failed,
            commands::remote_sync::remote_sync_set_books_on_metered,
        ])
        .build(platform::open_files::context_for_this_build(
            tauri::generate_context!(),
        ))
        .expect("error while building tauri application");

    app.run(|app_handle, event| match &event {
        tauri::RunEvent::ExitRequested { api, code, .. } => {
            commands::reader_exit::requested(app_handle, api, *code);
        }
        #[cfg(target_os = "macos")]
        tauri::RunEvent::Opened { urls } => {
            // Files dropped on the dock icon or opened through a file
            // association (打开方式) are OS-originated selections, so they are
            // imported without round-tripping their paths through the
            // webview, and opened like a double-click on Windows: one book
            // opens, a book already on the shelf where it was left.
            let paths: Vec<PathBuf> = urls
                .iter()
                .filter_map(|url| url.to_file_path().ok())
                .collect();
            // When the event started Lantern it comes before the library is
            // open, and waits for it (`open_files::deliver`).
            if !paths.is_empty() {
                platform::open_files::bring_library_forward(app_handle);
                platform::open_files::deliver(paths);
            }
        }
        // Dock icon click while the app is already running. If the main
        // (library) window is hidden — including when only reader windows are
        // visible — bring it back. The user explicitly asked for this so the
        // library is always one dock-click away.
        #[cfg(target_os = "macos")]
        tauri::RunEvent::Reopen { .. } => {
            if let Some(window) = app_handle.get_webview_window("main") {
                if !window.is_visible().unwrap_or(true) {
                    let _ = window.show();
                    let _ = window.set_focus();
                }
            }
        }
        // On non-macOS, closing the main window quits the app (close-all-windows
        // convention). On macOS the main window is hidden instead (handled above
        // in on_window_event), so this branch is a no-op there.
        // Android: onPause / onResume reach the cloud-drive runner from the
        // OS itself (`platform::foreground_change`), like iOS through UIKit.
        tauri::RunEvent::WindowEvent { label, event: window_event, .. }
            if label == "main" && platform::foreground_change(window_event).is_some() =>
        {
            if let Some(foreground) = platform::foreground_change(window_event) {
                commands::remote_sync::remote_sync_set_foreground(app_handle.clone(), foreground);
            }
        }
        tauri::RunEvent::WindowEvent {
            label,
            event: tauri::WindowEvent::Destroyed,
            ..
        } => {
            commands::reader_exit::destroyed(app_handle, label);
            #[cfg(not(target_os = "macos"))]
            if label == "main" {
                for (_, window) in app_handle.webview_windows() {
                    let _ = window.close();
                }
            }
        }
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::{keep_log_record, resolve_log_level};
    use log::LevelFilter;

    /// E3 in the 2026-11-27 audit: a damaged `lantern.db` used to panic in
    /// `setup()` before any window existed. It must come back as a failure
    /// the startup page can show.
    #[test]
    fn a_damaged_library_is_a_startup_failure_not_a_panic() {
        use crate::startup_failure::{FailedStore, FailureReason};
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join(crate::db::DB_FILE_NAME),
            b"not a database, just enough bytes to look like a header to sqlite",
        )
        .unwrap();
        let failure = match super::open_stores(dir.path(), dir.path()) {
            Ok(_) => panic!("a damaged library must not open"),
            Err(failure) => failure,
        };
        assert_eq!(failure.info.store, FailedStore::Library);
        assert_eq!(failure.info.reason, FailureReason::Damaged);
        assert!(failure.info.can_restore);
    }

    #[test]
    fn a_healthy_data_dir_opens_both_stores() {
        let dir = tempfile::tempdir().unwrap();
        assert!(super::open_stores(dir.path(), dir.path()).is_ok());
    }

    /// Regression guard: `tauri-plugin-log` resolves the file target's
    /// directory via the bundle identifier in `tauri.conf.json`. Renaming
    /// the identifier silently moves the log path on every platform and
    /// any user's existing log directory orphans. Pinning the expected
    /// value here forces a deliberate update of both this test and the
    /// migration story if the identifier ever needs to change.
    #[test]
    fn bundle_identifier_matches_log_path_assumption() {
        let conf = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/tauri.conf.json"))
            .expect("read tauri.conf.json");
        let v: serde_json::Value = serde_json::from_str(&conf).expect("parse tauri.conf.json");
        let id = v["identifier"].as_str().expect("identifier field");
        assert_eq!(
            id, "com.klaragraff.lantern",
            "bundle identifier changed — update log path docs and migration",
        );
    }

    #[test]
    fn other_crates_debug_stays_out_of_the_log_unless_rust_log_asks() {
        use log::Level;
        assert!(keep_log_record("lantern_lib::commands::pregloss", Level::Debug, false));
        assert!(keep_log_record("selectors::matching", Level::Info, false));
        assert!(!keep_log_record("selectors::matching", Level::Debug, false));
        assert!(keep_log_record("selectors::matching", Level::Debug, true));
    }

    /// `RUST_LOG` overrides win over the cfg-based default; unset or
    /// garbage falls back to the default. Single test that flips
    /// `RUST_LOG` between cases — env vars are process-global so we
    /// serialize the mutations within one test rather than relying on
    /// test isolation.
    #[test]
    fn resolve_log_level_honors_rust_log_env() {
        // Save whatever the caller's env had so the test harness isn't
        // poisoned for later tests in the same process.
        let saved = std::env::var("RUST_LOG").ok();

        // Unset → default.
        std::env::remove_var("RUST_LOG");
        assert_eq!(resolve_log_level(LevelFilter::Info), LevelFilter::Info);
        assert_eq!(resolve_log_level(LevelFilter::Warn), LevelFilter::Warn);

        // Valid value overrides the default.
        std::env::set_var("RUST_LOG", "warn");
        assert_eq!(resolve_log_level(LevelFilter::Info), LevelFilter::Warn);
        std::env::set_var("RUST_LOG", "trace");
        assert_eq!(resolve_log_level(LevelFilter::Info), LevelFilter::Trace);
        std::env::set_var("RUST_LOG", "off");
        assert_eq!(resolve_log_level(LevelFilter::Info), LevelFilter::Off);

        // Garbage falls back to default rather than killing init.
        std::env::set_var("RUST_LOG", "verbose");
        assert_eq!(resolve_log_level(LevelFilter::Info), LevelFilter::Info);

        // Whitespace tolerated.
        std::env::set_var("RUST_LOG", "  debug  ");
        assert_eq!(resolve_log_level(LevelFilter::Info), LevelFilter::Debug);

        // Restore.
        match saved {
            Some(v) => std::env::set_var("RUST_LOG", v),
            None => std::env::remove_var("RUST_LOG"),
        }
    }

}
