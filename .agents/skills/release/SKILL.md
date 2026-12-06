---
name: release
description: Tag a new release, push, and publish on GitHub
---

# Release

Create a new versioned release for Lantern.

## Checklist

Every release walks these in order; automation does not skip any of them. The numbered steps below say how.

0. Health check and patrol (step 0): `npm run patrol` is green and the user has seen `overview.jpg`.
1. Notes file, version bump, release-candidate table (steps 2–4).
2. **The user confirms in words** (`确认发布 v{version}`) — only then the tag is pushed (step 5).
3. Read the `release-notes` job's asset table on the run page (step 6).
4. **Confirm notarization** in the macOS build log: `Notarizing Finished … Accepted` then `Stapling` (step 7). A pre-release or rehearsal takes the ad-hoc path and never shows these, so a passed rehearsal proves nothing about signing.
5. Publish the draft (step 8).
6. Check `latest.json` (`notes`, both platform `url`s and `signature`s present) and TestFlight (step 10, step 6's TestFlight check).

## Steps

0. **Health check and patrol** — before anything else, on the commit to be released:
   - The repo-wide health check (`CLAUDE.md` → Workflow): stale branches, outdated docs, dangling references, prune the issue ledger. Report only the conclusions.
   - `npm run patrol` (about 10 minutes; `docs/guide/checks.md` → Patrol). It runs every check and photographs every page, settings section and dialog in light/dark × desktop/phone.
   - Send the user `dist/patrol/overview.jpg` and the conclusions of `dist/patrol/report.md`: which checks passed, how many shots, which shots carry a ⚠, and the dialogs it cannot reach (`NOT_SHOT`) so they can open those by hand if they want.
   - **Anything red is fixed before step 1**; a ⚠ on a shot is looked at — a broken page is fixed, a step that only stopped finding its button is fixed in `scripts/patrol.mjs`.

1. Ask the user for the version number (e.g. `0.3.0`) if not provided as an argument.
   - **Version-reuse guard:** the version must be brand new. If the tag `v{version}` already exists (`git tag -l`), or that version was ever published on GitHub Releases (even if since deleted), refuse it and propose the next patch version instead. Never reissue a published version number — identically named artifacts with different contents have caused full debugging rounds (see `AGENTS.md` → Release Conventions).

2. **Write the notes first**: copy `docs/releases/TEMPLATE.md` to `docs/releases/v{version}.md` and fill it from the commits since the last tag (`git log $(git describe --tags --abbrev=0)..HEAD --oneline`). The format is in `docs/releases/README.md`: a Simplified Chinese and an English block (semantically equivalent), `###` sections (新功能 / 改进 / 问题修复 and What's New / Improvements / Bug Fixes, empty ones omitted), and a `[macOS]` / `[Windows]` / `[iPhone]` / `[Android]` tag at the start of any item only that platform gets. Do **not** write a download section or platform headings — `release.yml` generates both, the download section from what was actually built and signed. Validate with `node scripts/release-notes.mjs check {version}`; preview the page with `node scripts/release-notes.mjs body v{version} --macos-result success --macos-signed true --windows-result success --android-result success`.
   - **Never state a monetary cost** ("about a few cents a book"). Those numbers cannot be estimated accurately, and an inaccurate one should not be published.
   - **Never put the `xattr -d com.apple.quarantine` workaround in public release notes** — it has been unnecessary since notarization landed (`v2.11.2`), and printing it teaches downloaders to bypass Gatekeeper for no reason. It survives only as history in §3 of `docs/impls/archive/macos-distribution-gatekeeper-fix.md`.
   - When the sync format version went up in this release, the notes say that every device has to be updated before they can sync with each other (the text before the first `###` is shown on every platform).

3. **Bump the version with the script, never by hand or with `sed`**:
   - Confirm you're on `main` and the working tree is clean (`git status`). If not, stop and report.
   - `node scripts/bump-version.mjs {version}` writes `package.json`, `package-lock.json`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock`, and both version keys of `src-tauri/gen/apple/lantern_iOS/Info.plist` and of `src-tauri/gen/apple/project.yml` (xcodegen regenerates the plist from it), then runs `cargo check`. `node scripts/bump-version.mjs --check` confirms they agree; `ci.yaml` and `release.yml` run the same check, and `release.yml` also refuses a tag that differs from the files.
   - The script edits the plist as text and keeps the hand-written comment above `UTImportedTypeDeclarations`. `xcodegen generate` and `npm run tauri ios build` rewrite that file wholesale and have eaten the comment three times — if `git diff` on the plist shows it missing, restore it rather than committing the deletion (it explains why fb2/fbz/cbz must be declared by hand; without the block those formats go grey and unpickable in the iOS file picker, with no error).
   - Commit the bump and the notes file together: `chore: bump version to v{version}`. Push to `main`.

4. **Release candidate**: run the `Release candidate` workflow (Actions tab, `release-candidate.yml`) on that commit. It runs every real-window check, the iPhone simulator smoke test and the sync tests, and writes one result table on the run page. Show the user the table; a red row is a decision for them, not something to push past.

5. **Tag — only after the user confirms the release in words** (`确认发布 v{version}`): `git tag -a v{version} -m "v{version}"` and `git push origin v{version}`. Cloud sessions cannot push tags; this runs on the user's Mac.

6. Wait for the release workflow: `gh run list --workflow=release.yml --limit 1 --json status,conclusion,databaseId`. One tag now does everything:
   - `prepare` checks the version files against the tag and renders the notes from `docs/releases/v{version}.md`;
   - the macOS and Windows builds create the draft release with that body (and `latest.json` with the same notes);
   - `build-android` runs `android-build.yml` (APKs, Kotlin tests, manifest check, emulator launch and import), signing with the release key on a pushed tag; `release-notes` attaches `Lantern_{version}_arm64.apk` only if that whole run passed. The APK goes out as a direct download (no Play Store); the Android app's update prompt links to it by that exact name;
   - `release-notes` adds the download section from the real build results, re-syncs `latest.json`, checks the seven assets by name and size and sets their display names (「macOS 安装包（Apple Silicon）」「Windows 安装包」「Android 安装包」, the rest 「自动更新用，无需下载」) — its run page shows the table;
   - `testflight` builds the iPhone app, uploads it with "What to Test" from the same notes, adds it to the public group and submits it for Beta App Review (stable tags only; a pre-release runs the unsigned build only). It is independent: a failure there does not touch the desktop release, and vice versa. Re-run it alone from the `iOS TestFlight` workflow's button if needed.
   - **Check TestFlight before calling the release done**: the `testflight / Build, upload, distribute` job is green and its log shows the build number it picked and the distribute step's group and review submission. The rehearsal never runs this job (pre-release names skip the upload), so the first stable tag after G2 (v4.0.0) is its first real run through `release.yml`. If it fails there, the desktop release is unaffected: fix the cause, then run the `iOS TestFlight` workflow by hand on `main` with "What to Test" from `node scripts/release-notes.mjs testflight v{version}` — the build number picks itself, so a re-run never collides.

7. **A green run does not by itself mean the build was notarized.** The workflow falls back to an ad-hoc build — silently, still green — when the Apple secrets are absent, when the certificate fails to import (that step is `continue-on-error` on purpose), or when the tag is a pre-release. The generated download section already states which one happened; confirm the signed path actually ran before publishing:

    ```bash
    gh run view <run-id> --log | grep -iE "Notarizing Finished|Stapling|skipping Developer ID"
    ```

    Expect `Notarizing Finished with status Accepted` followed by `Stapling app...`. If instead the log says signing was skipped, the build is ad-hoc and the notes say so: tell the user and let them decide whether to re-cut the release under a new version.

8. **Publish**: `gh release edit v{version} --draft=false`. The installed apps see the update only now.

9. **Only if the notes were edited after the build** (on GitHub, or by `gh release edit --notes-file`), push them into `latest.json` again — the updater reads its changelog from that asset, not from the release body:

    ```bash
    node scripts/update-notes.mjs v{version}
    ```

    Run it **after** the edit, never before: it copies whatever the body says at the moment it runs. It drops the download section, rewrites nothing but `notes` (every `signature` and `url` untouched — a mangled signature would break updating for every client on every platform) and is safe to re-run. Edit `docs/releases/v{version}.md` in the same breath so the file stays the source.

10. **Confirm the artifacts without downloading them**: `node scripts/release-assets.mjs v{version}` (with `GH_REPO` set) prints the seven expected assets — `Lantern_{version}_aarch64.dmg`, `Lantern_{version}_x64-setup.exe` and its `.sig`, `Lantern_{version}_arm64.apk`, `Lantern_aarch64.app.tar.gz` and its `.sig`, `latest.json` — with sizes and labels, and fails on a missing, unexpected or implausibly small one. The `.app.tar.gz` carries no version in its name by design. **Do not download the release to verify it**: it costs the user disk and bandwidth, and the list proves completeness (the version-reuse guard in step 1 and the tag check in `release.yml` prevent the same-name-different-contents incident). Do an on-device check only when the user asks for one, or when something about signing actually changed.

11. After publishing, `sync-compat-fixtures.yml` opens a PR adding this version's sync samples to `src-tauri/tests/fixtures/sync-compat/` (once the released code has `scripts/write-sync-compat-fixture.mjs`). Push to it or re-run its checks so CI runs, then merge it like any PR.

**The goal is a successful publish.** If a step fails, fix it and release again under a fresh version number (never reuse one — step 1). Report what broke and what you did about it.

## Rehearsal

To try the whole pipeline without a release, run `release.yml` from the Actions tab (or `gh api -X POST repos/OA-Creation/lantern/actions/workflows/release.yml/dispatches -f ref=<branch> -f 'inputs[tag]=v<next>-rc.<n>'`) with a pre-release tag name. It builds macOS, Windows and Android from that branch (the APK with a throwaway key, after checking that the release keystore opens), creates a draft pre-release under that name (a draft creates no git tag), runs the unsigned iPhone build, checks the asset list against the bundles' version and deletes the draft at the end unless `keep_draft` is ticked. A stable tag name is refused.

## Notarization Commands

- **Check notarization history**:
  ```
  xcrun notarytool history --apple-id "$APPLE_ID" --password "$APPLE_PASSWORD" --team-id "$APPLE_TEAM_ID"
  ```

- **Check a specific submission**:
  ```
  xcrun notarytool info <submission-id> --apple-id "$APPLE_ID" --password "$APPLE_PASSWORD" --team-id "$APPLE_TEAM_ID"
  ```

- **Verify stapling on a DMG or .app**:
  ```
  stapler validate <file>
  ```

- **Check code signing**:
  ```
  codesign -dvv <path-to-app>
  ```

Note: Apple credentials are in `~/.zshrc`. The shell may not have them loaded — use literal values if env vars are empty.
