# Lantern's copy of msedge-tts

Edge Read aloud (`src/commands/speech.rs`) talks to Microsoft through
[msedge-tts](https://github.com/hs-CN/msedge-tts). This directory is version
**0.4.1** as published on crates.io (upstream commit
`79d6d83c8e1ac6507b37f775055e7a4abbe78a82`), patched so that it no longer
depends on chrono. `src-tauri/Cargo.toml` points `[patch.crates-io]` here.

**Why.** chrono is unmaintained (RUSTSEC-2026-0543), and msedge-tts needed it
for one thing: the `X-Timestamp` header on two websocket messages. Lantern
removed chrono everywhere (audit item 15, J5); this copy is the msedge-tts part.

## What differs from 0.4.1

- `src/tts/mod.rs`: `chrono::Local::now().to_rfc2822()` (twice) became
  `x_timestamp()`, which formats `jiff::ZonedDateTime::now()` with
  `%a, %-d %b %Y %H:%M:%S %z`. That is chrono's RFC 2822 text character for
  character (`Sun, 6 Dec 2026 01:30:00 +0100`, day not zero-padded).
  `x_timestamp_at` (hidden) exposes the same formatting for a given instant.
- `Cargo.toml`: `chrono` replaced by `jiff = "1.0.3"`; the dev-dependencies
  removed (they serve upstream's examples, which are not here).
- Left out: upstream's `Cargo.lock`, `.github/`, `AGENTS.md` and examples. Nothing
  else changed; every other file is byte-for-byte 0.4.1.

**Tested from Lantern**, because this copy is not a workspace member and its own
tests never run: `commands::speech::tests::edge_timestamp_is_the_text_chrono_wrote`
checks the header text, and `https-tls.yml` runs the live Edge tests
(`commands::speech::tests::live_edge`) on macOS and Windows whenever
`Cargo.toml` or `Cargo.lock` changes.

## Upgrading

1. Check whether the new upstream release still depends on chrono. If it does
   not, delete this directory and its `[patch.crates-io]` line; done.
2. Otherwise copy the new release's crates.io source here (the `.crate`
   contents, as above), apply the two changes listed under "What differs", and
   update the version and commit in this file.
3. Run `cargo test --lib edge_timestamp` and the live tests (`https-tls.yml`).
   Microsoft changed the connection in 2026-10 (0.4.1 is the release that
   handles it); a newer release may be needed for the same reason again, so
   check upstream's changelog before deciding to stay on this copy.
