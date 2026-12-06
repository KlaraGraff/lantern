# Lantern's copy of swift-rs

swift-rs 1.0.9 as published on crates.io, plus the build-script half of
swift-rs PR #80, an Xcode 27 link fix upstream has not released.
`src-tauri/Cargo.toml` points `[patch.crates-io] swift-rs` here, so every crate
in the tree (Tauri, its plugins) builds against this copy. swift-rs only
compiles on Apple targets; on Linux, Windows and Android it is in the lock file
and nowhere else.

Probably no longer needed. 1.0.9 fixed the same link failure on the Swift side
(upstream #85 made the SwiftRs `@_cdecl` exports public, and Tauri 2.13's Swift
package asks for SwiftRs 1.0.9 or later), and Tauri 2.13 and the plugins Lantern
uses on iOS (dialog, opener, log, haptics) declare theirs public too. The change
below only runs on Xcode 27 and GitHub's Mac runners have Xcode 26, so no CI
build shows whether it still matters. Delete this directory, the
`[patch.crates-io]` lines in `src-tauri/Cargo.toml` and `SWIFT_RS_RUNTIME_ARCHIVE`
in `.cargo/config.toml` once an iOS build on Xcode 27 links without them.

The project is MIT or Apache-2.0; see `LICENSE-MIT` and `LICENSE-APACHE`.

## What differs from 1.0.9

Only `src-rs/build.rs`, the code that builds and links the Swift packages
(`LANTERN.patch` is the whole diff):

- The `@_cdecl` exports of the SwiftRs runtime module live in a dependency
  member of each package's archive, which the own-member guard skips, so on
  Xcode 27 no archive exports them and the final link fails. With
  `SWIFT_RS_RUNTIME_ARCHIVE` set, the named archive exports them, exactly once.
  The repository's `.cargo/config.toml` sets it to `Tauri`.
- `SWIFT_RS_DISABLE_SANDBOX` passes `--disable-sandbox` to SwiftPM, whose
  sandbox cannot nest inside another one (CI jails). Opt-in; nothing sets it.

Both come from swift-rs PR #80 (the fork `alchaplinsky/swift-rs` at
`aaf38d45ab3a4b10a5af3a3dbc64424e998fae8c`, which the repository used as a git
patch until Tauri 2.13 required swift-rs 1.0.9; that commit is 1.0.8 plus this
change, and 1.0.9's Rust code is identical to 1.0.8's).

Left out of the published crate: `Cargo.lock`, `.github/`, `.gitignore`,
`.gitattributes`.

## Updating

Until the copy goes (see the top), to move to a newer swift-rs, from the
repository root:

```bash
curl -sL https://static.crates.io/crates/swift-rs/swift-rs-<version>.crate | tar -xz -C /tmp
# replace this directory's files with /tmp/swift-rs-<version>/ (minus the ones
# listed above; keep LANTERN.md and LANTERN.patch), then:
patch -p1 -d src-tauri/vendor/swift-rs < src-tauri/vendor/swift-rs/LANTERN.patch
```

The copy's version has to meet what Tauri requires (2.13 asks for 1.0.9 or
later), or cargo skips the patch, warns "patch was not used in the crate
graph" and builds the unpatched crate from crates.io.
