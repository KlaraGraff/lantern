# Lantern's copy of pdfium-render

Lantern reads PDFs (metadata, page count, cover render, text for the
assistant, OCR checks) through [pdfium-render](https://github.com/ajrcarey/pdfium-render).
This directory is version **0.9.1** as published on crates.io (upstream commit
`fe0424870280b278348235362f720d4c9534f0d6`), changed so that chrono is an
optional feature that is off. `src-tauri/Cargo.toml` points `[patch.crates-io]`
here.

**Why.** chrono is unmaintained (RUSTSEC-2026-0543). pdfium-render needed it
only to write annotation and form-field dates; Lantern never creates or edits
annotations or form fields. Lantern drops chrono everywhere (audit item 15,
J5); this copy is the pdfium-render part.

## What differs from 0.9.1

- `Cargo.toml`: `chrono` is optional, behind a new `chrono` feature that is not
  in `default`. The dev-dependencies are removed (they serve upstream's examples,
  which are not here).
- With `chrono` off (Lantern's build), these go away, each marked
  `Lantern patch` in the source:
  - `PdfPageAnnotationCommon::set_creation_date` and `set_modification_date`
    (`src/pdf/document/page/annotation.rs`, `annotation/private.rs`); the
    getters stay, they return the stored text;
  - the creation date a new annotation gets (`annotations.rs`,
    `create_annotation`);
  - the modification date (`M`) written on every annotation or form-field edit
    (`annotation/private.rs`: `set_string_value`, `set_bounds_impl`;
    `field/private.rs`: `set_value_impl`, `set_string_value`);
  - `utils::dates` and its test (`src/utils.rs`).
  With `chrono` on, the code is upstream's, unchanged.
- Left out, about 20 MB: `include/` (Pdfium's C headers, read only by the
  `bindings` feature's build script) and every file in `src/bindgen/` except
  `pdfium_7763.rs`, the API version the default `pdfium_latest` feature selects.
  So the `bindings` feature and the other `pdfium_*` version features do not
  build from this copy. Also left out: upstream's `Cargo.lock`,
  `Cargo.toml.orig`, `.github/`, `.gitignore` and `config.toml` (test-thread
  setting for upstream's own test runs).
- Everything else is byte-for-byte 0.9.1, including `README.md`, which
  `src/lib.rs` includes as the crate documentation.

**Checked from Lantern**: this copy is not a workspace member, so its own tests
never run. Lantern's PDF tests (`commands::books`, `ai::grounding::extract`,
`commands::ocr`) run against it in `cargo test`; the phone builds
(`android-*.yml`, the iOS build) compile it for each mobile target.

## Upgrading

1. Check whether the new upstream release still requires chrono. If it is
   optional or gone, delete this directory and its `[patch.crates-io]` line,
   turning the feature off in `Cargo.toml` if needed; done.
2. Otherwise copy the new release's crates.io source here, leave out the same
   files (keep the bindings file `pdfium_latest` points to), and apply the
   changes above: search the old copy for `Lantern patch` and for
   `feature = "chrono"`. Update the version and commit in this file.
3. Run `cargo test` and the phone builds. Upgrade on purpose, not inside an
   unrelated change: a new release defaults to a newer Pdfium API, and the
   Pdfium binary Lantern ships is pinned separately (`PDFIUM_VERSION` in
   `src-tauri/build.rs`).
