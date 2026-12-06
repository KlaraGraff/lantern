//! Books the OS asks Lantern to open by starting it. On Windows a double-click
//! or 打开方式 runs `lantern.exe "<path>"` (Linux desktops do the same), a new
//! process every time.
//!
//! The first launch takes its own arguments. A launch while Lantern is already
//! running must not open the same library a second time:
//! `tauri-plugin-single-instance` stops it during plugin setup, before any
//! window or database exists, and passes its arguments and working directory
//! to the Lantern that is running, which comes forward and takes the files.
//! Either way they reach `start_receiving`'s handler once the library is open.
//!
//! macOS never starts a second copy: Launch Services sends the running app an
//! open event instead (`RunEvent::Opened` in lib.rs), and Android an intent
//! (`book_intake.rs`). Nothing here runs there, or on iOS.
#![cfg_attr(not(any(target_os = "windows", target_os = "linux")), allow(dead_code))]

use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// Takes the files of one or more launches, one list per launch, in order.
type Handler = Arc<dyn Fn(Vec<Vec<PathBuf>>) + Send + Sync>;

/// Files that arrived before the library was open, and who takes them once
/// it is. A second launch can hand files over while this one is still in
/// `setup()` (Explorer starts one process per file when several are opened
/// at once), and this launch's own files are read before there is a library.
/// Kept per launch: each launch is its own request to open what it brought.
struct Inbox {
    handler: Option<Handler>,
    waiting: Vec<Vec<PathBuf>>,
}

impl Inbox {
    const fn new() -> Self {
        Self {
            handler: None,
            waiting: Vec::new(),
        }
    }

    /// The handler to give `files` to now, or `None` when they wait for one.
    fn offer(&mut self, files: Vec<PathBuf>) -> Option<(Handler, Vec<PathBuf>)> {
        match &self.handler {
            Some(handler) => Some((Arc::clone(handler), files)),
            None => {
                self.waiting.push(files);
                None
            }
        }
    }

    /// Sets the handler; returns the launches that were waiting for it.
    fn open(&mut self, handler: Handler) -> Vec<Vec<PathBuf>> {
        self.handler = Some(handler);
        std::mem::take(&mut self.waiting)
    }
}

#[cfg(any(target_os = "windows", target_os = "linux"))]
static INBOX: std::sync::Mutex<Inbox> = std::sync::Mutex::new(Inbox::new());

#[cfg(any(target_os = "windows", target_os = "linux"))]
fn inbox() -> std::sync::MutexGuard<'static, Inbox> {
    INBOX
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

#[cfg(any(target_os = "windows", target_os = "linux"))]
fn deliver(files: Vec<PathBuf>) {
    if files.is_empty() {
        return;
    }
    // Called outside the lock: the handler may take its time.
    let ready = inbox().offer(files);
    if let Some((handler, files)) = ready {
        handler(vec![files]);
    }
}

/// Registers the plugin that hands a later launch's files to this one, and
/// takes this launch's own. Registered before every other plugin, so a second
/// launch is stopped before they start.
pub fn register_plugins(builder: tauri::Builder<tauri::Wry>) -> tauri::Builder<tauri::Wry> {
    #[cfg(any(target_os = "windows", target_os = "linux"))]
    {
        let args: Vec<OsString> = std::env::args_os().collect();
        let cwd = std::env::current_dir().unwrap_or_default();
        // Waits for `start_receiving`; too early to log, the log plugin is not up.
        deliver(launch_files(&args, &cwd));
        let builder = without_launch_files(builder, &args);
        builder.plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
            let args: Vec<OsString> = args.into_iter().map(OsString::from).collect();
            let files = launch_files(&args, Path::new(&cwd));
            log::info!(
                "open with: another launch handed over {} file(s)",
                files.len()
            );
            bring_forward(app);
            deliver(files);
        }))
    }
    #[cfg(not(any(target_os = "windows", target_os = "linux")))]
    builder
}

/// Starts handing over the files this launch was given and any a later launch
/// hands over, now and from then on: one list per launch, in the order they
/// came. Call once the library's state is managed; `on_open` runs on whichever
/// thread the files arrive on.
pub fn start_receiving<F>(app: &tauri::AppHandle, on_open: F)
where
    F: Fn(tauri::AppHandle, Vec<Vec<PathBuf>>) + Send + Sync + 'static,
{
    #[cfg(any(target_os = "windows", target_os = "linux"))]
    {
        let app = app.clone();
        let handler: Handler = Arc::new(move |launches| on_open(app.clone(), launches));
        let waiting = inbox().open(Arc::clone(&handler));
        if !waiting.is_empty() {
            let files: usize = waiting.iter().map(Vec::len).sum();
            log::info!(
                "open with: {files} file(s) from {} launch(es) while starting",
                waiting.len()
            );
            handler(waiting);
        }
    }
    #[cfg(not(any(target_os = "windows", target_os = "linux")))]
    let _ = (app, on_open);
}

/// Brings the library window forward for a launch that handed over to this
/// one. While Lantern is still starting the window is hidden, and the page
/// shows it once it has painted (`app_ready`).
#[cfg(any(target_os = "windows", target_os = "linux"))]
fn bring_forward(app: &tauri::AppHandle) {
    use tauri::Manager;
    let Some(window) = app.get_webview_window(crate::commands::traffic_lights::MAIN_WINDOW_LABEL)
    else {
        return;
    };
    if window.is_visible().unwrap_or(false) {
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

/// Every relaunch Tauri does starts the app with `app.env().args_os`: a
/// restart (重置全部数据, 从备份恢复, the startup failure page) and the
/// relaunch after an update installs. Managed here first, without the file
/// arguments, so none of them imports this launch's books a second time, into
/// a library that may just have been wiped or restored. Tauri's own `manage`
/// of `Env` in `build()` then leaves this one in place.
fn without_launch_files<R: tauri::Runtime>(
    builder: tauri::Builder<R>,
    args: &[OsString],
) -> tauri::Builder<R> {
    let mut env = tauri::Env::default();
    env.args_os = args
        .iter()
        .enumerate()
        .filter(|(index, arg)| *index == 0 || is_flag(arg))
        .map(|(_, arg)| arg.clone())
        .collect();
    builder.manage(env)
}

fn is_flag(arg: &OsStr) -> bool {
    arg.to_string_lossy().starts_with('-')
}

/// The files among a launch's arguments (`args[0]` is the program), relative
/// paths resolved against the launch's working directory. Flags are left out;
/// `mcp` and the smoke checks never get here (main.rs). Whether a file is a
/// book Lantern can import is the importer's call, and it reports the rest.
fn launch_files(args: &[OsString], cwd: &Path) -> Vec<PathBuf> {
    args.iter()
        .skip(1)
        .filter_map(|arg| launch_file(arg, cwd))
        .collect()
}

fn launch_file(arg: &OsStr, cwd: &Path) -> Option<PathBuf> {
    if arg.is_empty() || is_flag(arg) {
        return None;
    }
    let text = arg.to_string_lossy();
    // A hand-made 打开方式 entry can quote the path twice, and Explorer then
    // passes the quotes through as part of it.
    let path = match text
        .strip_prefix('"')
        .and_then(|rest| rest.strip_suffix('"'))
    {
        Some(inner) if !inner.is_empty() => PathBuf::from(inner),
        Some(_) => return None,
        None if text.starts_with("file://") => {
            tauri::Url::parse(&text).ok()?.to_file_path().ok()?
        }
        None => PathBuf::from(arg),
    };
    Some(if path.is_absolute() {
        path
    } else {
        cwd.join(path)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    fn args(list: &[&str]) -> Vec<OsString> {
        std::iter::once("lantern")
            .chain(list.iter().copied())
            .map(OsString::from)
            .collect()
    }

    fn absolute(name: &str) -> PathBuf {
        std::env::temp_dir().join(name)
    }

    #[test]
    fn a_double_clicked_book_is_the_file_to_open() {
        let book = absolute("Pride and Prejudice.epub");
        let files = launch_files(&args(&[book.to_str().unwrap()]), Path::new("/elsewhere"));
        assert_eq!(files, vec![book]);
    }

    #[test]
    fn a_relative_path_is_taken_from_the_launch_folder_not_ours() {
        let cwd = absolute("downloads");
        let files = launch_files(&args(&["My Book.epub", "sub/other.pdf"]), &cwd);
        assert_eq!(
            files,
            vec![cwd.join("My Book.epub"), cwd.join("sub/other.pdf")]
        );
    }

    #[test]
    fn quotes_left_around_a_path_are_not_part_of_it() {
        let book = absolute("quoted book.epub");
        let quoted = format!("\"{}\"", book.display());
        let files = launch_files(&args(&[&quoted, "\"\"", "\""]), Path::new("/x"));
        // `"` alone is a (relative) name, not a pair of quotes around nothing.
        assert_eq!(files, vec![book, Path::new("/x").join("\"")]);
    }

    #[test]
    fn every_file_of_a_multiple_selection_is_kept_in_order() {
        let (a, b, c) = (absolute("a.epub"), absolute("b.txt"), absolute("c.png"));
        let files = launch_files(
            &args(&[
                a.to_str().unwrap(),
                b.to_str().unwrap(),
                c.to_str().unwrap(),
            ]),
            Path::new("/"),
        );
        // c.png is not a book; the importer says so, this only finds files.
        assert_eq!(files, vec![a, b, c]);
    }

    #[test]
    fn flags_and_empty_arguments_are_not_files() {
        let files = launch_files(&args(&["--updated", "-psn_0_1234", ""]), Path::new("/"));
        assert!(files.is_empty(), "{files:?}");
        assert!(launch_files(&args(&[]), Path::new("/")).is_empty());
    }

    #[test]
    fn a_file_url_is_its_path() {
        let book = absolute("from a link.epub");
        let url = tauri::Url::from_file_path(&book).unwrap();
        let files = launch_files(&args(&[url.as_str()]), Path::new("/"));
        assert_eq!(files, vec![book]);
    }

    #[test]
    fn files_wait_until_the_library_is_open_one_launch_at_a_time() {
        let mut inbox = Inbox::new();
        let (own, handed) = (absolute("own.epub"), absolute("handed over.epub"));
        let pair = vec![absolute("one.epub"), absolute("two.pdf")];
        assert!(inbox.offer(vec![own.clone()]).is_none());
        assert!(inbox.offer(vec![handed.clone()]).is_none());
        assert!(inbox.offer(pair.clone()).is_none());
        let seen = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&seen);
        let waiting = inbox.open(Arc::new(move |launches| {
            sink.lock().unwrap().extend(launches)
        }));
        // Not one list of four: each launch opens its own book.
        assert_eq!(waiting, vec![vec![own], vec![handed], pair]);

        let (handler, files) = inbox
            .offer(vec![absolute("late.epub")])
            .expect("open by now");
        handler(vec![files]);
        assert_eq!(*seen.lock().unwrap(), vec![vec![absolute("late.epub")]]);
        assert!(inbox.waiting.is_empty());
    }

    /// The relaunch after 重置全部数据 or an update reads `app.env()`. This
    /// fails if a Tauri upgrade stops leaving the `Env` managed first in place.
    #[test]
    fn a_relaunch_does_not_carry_the_books_this_launch_opened() {
        let book = absolute("opened.epub");
        let launch = args(&["--flag", book.to_str().unwrap()]);
        let app = without_launch_files(tauri::test::mock_builder(), &launch)
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        use tauri::Manager;
        assert_eq!(
            app.env().args_os,
            vec![OsString::from("lantern"), OsString::from("--flag")]
        );
    }
}
