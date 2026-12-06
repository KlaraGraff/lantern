//! Where Calibre's `ebook-convert` can be on each OS.
//!
//! Lantern converts MOBI and AZW3 to EPUB with Calibre when it is installed
//! (`commands/books/convert_prepare.rs`). PATH comes first, but it misses
//! common installs: a Mac app does not get a login shell's PATH, and on
//! Windows the folder Calibre's installer adds to PATH reaches only programs
//! started after the install. So Calibre's usual install folders are tried
//! after PATH. On Windows the program is `ebook-convert.exe`.

use std::ffi::OsString;
use std::path::PathBuf;

/// Every place to try, in order: each PATH directory, then Calibre's usual
/// install folders on this OS. Callers check which exist (and are Calibre).
pub fn ebook_convert_candidates() -> Vec<PathBuf> {
    candidates_for(std::env::consts::OS, &|key| std::env::var_os(key))
}

fn candidates_for(os: &str, env: &dyn Fn(&str) -> Option<OsString>) -> Vec<PathBuf> {
    let name = if os == "windows" {
        "ebook-convert.exe"
    } else {
        "ebook-convert"
    };
    let mut candidates: Vec<PathBuf> = env("PATH")
        .map(|path| std::env::split_paths(&path).map(|dir| dir.join(name)).collect())
        .unwrap_or_default();
    if os == "windows" {
        // The installer's folder: 64-bit, then the older 32-bit build.
        // `ProgramW6432` is the 64-bit folder even when `ProgramFiles` is not.
        for key in ["ProgramFiles", "ProgramW6432", "ProgramFiles(x86)"] {
            if let Some(dir) = env(key) {
                let path = PathBuf::from(dir).join("Calibre2").join(name);
                if !candidates.contains(&path) {
                    candidates.push(path);
                }
            }
        }
    } else {
        candidates.push(PathBuf::from("/opt/homebrew/bin/ebook-convert"));
        candidates.push(PathBuf::from("/usr/local/bin/ebook-convert"));
        candidates.push(PathBuf::from(
            "/Applications/calibre.app/Contents/MacOS/ebook-convert",
        ));
        if let Some(home) = env("HOME") {
            candidates.push(
                PathBuf::from(home).join("Applications/calibre.app/Contents/MacOS/ebook-convert"),
            );
        }
    }
    candidates
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn env_of(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<OsString> {
        let map: HashMap<String, OsString> = pairs
            .iter()
            .map(|(key, value)| (key.to_string(), OsString::from(value)))
            .collect();
        move |key| map.get(key).cloned()
    }

    // 2026-12-05: Windows looked only for `ebook-convert` (no `.exe`) on PATH
    // and in macOS folders, so Lantern never found Calibre there.
    #[test]
    fn windows_tries_the_exe_in_calibre2_under_program_files() {
        let env = env_of(&[
            ("ProgramFiles", r"C:\Program Files"),
            ("ProgramW6432", r"C:\Program Files"),
            ("ProgramFiles(x86)", r"C:\Program Files (x86)"),
        ]);
        let found = candidates_for("windows", &env);
        assert_eq!(
            found,
            vec![
                PathBuf::from(r"C:\Program Files")
                    .join("Calibre2")
                    .join("ebook-convert.exe"),
                PathBuf::from(r"C:\Program Files (x86)")
                    .join("Calibre2")
                    .join("ebook-convert.exe"),
            ],
            "each folder once, 64-bit first, and no macOS paths"
        );
    }

    #[test]
    fn path_comes_first_with_the_name_this_os_uses() {
        let dir = std::env::temp_dir();
        let path = std::env::join_paths([dir.clone()]).unwrap();
        let env = env_of(&[("PATH", path.to_str().unwrap()), ("HOME", "/Users/reader")]);
        let windows = candidates_for("windows", &env);
        assert_eq!(windows, vec![dir.join("ebook-convert.exe")]);
        let mac = candidates_for("macos", &env);
        assert_eq!(mac[0], dir.join("ebook-convert"));
        assert!(mac.contains(&PathBuf::from(
            "/Applications/calibre.app/Contents/MacOS/ebook-convert"
        )));
        assert_eq!(
            mac.last(),
            Some(&PathBuf::from(
                "/Users/reader/Applications/calibre.app/Contents/MacOS/ebook-convert"
            ))
        );
    }
}
