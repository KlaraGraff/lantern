# iPhone builds on TestFlight

How the iPhone app reaches people outside the developer team: a public TestFlight link.
The App Store is out of scope for now ([D-014](../roadmap/archive/mobile-ios.md#d-014--first-ios-release-is-testflight-not-the-app-store)).

## One-time setup (account holder, in App Store Connect)

1. **Create the app record** — Apps → + → New App: platform iOS, bundle ID
   `com.klaragraff.lantern` (already registered for development), any SKU. The App Store
   name must be unique store-wide; it is only the listing name, the home-screen name stays
   `Lantern`.
2. **TestFlight → Test Information** — beta app description, feedback email, privacy policy
   URL (`https://github.com/OA-Creation/lantern/blob/main/docs/privacy.md`), and the Beta App
   Review contact (name, phone, email). Sign-in required: no.
   That URL is the public privacy policy, and the App Store listing will use it too: a change
   to where data goes (what is sent to whom, what is stored or synced where) updates
   `docs/privacy.md` in the same change. Docs guard pairs it with the key-sync, lookup and
   read-aloud code (`privacy-policy` in `scripts/doc-drift.json`).
3. **API key** — Users and Access → Integrations → App Store Connect API → Team Keys, role
   **Admin** (Admin is what allows the cloud-managed distribution certificate, so no `.p12`
   or provisioning profile is stored anywhere). Save as repository secrets:
   `ASC_KEY_ID`, `ASC_ISSUER_ID`, `ASC_KEY_P8` (the whole `.p8` text).

## Each release

Nothing to do: pushing a stable `v*` tag runs `release.yml`, which calls this workflow with
"What to Test" rendered from `docs/releases/v<version>.md` (the standing description plus the
Chinese all-platform and `[iPhone]` items). A pre-release tag runs the unsigned build only.
To re-upload without a release (a build about to expire, a failed upload), use Actions →
**iOS TestFlight** → Run workflow (on `main`). Either way it:

- builds the App Store build on a GitHub macOS runner; the build number is one more than the
  highest App Store Connect already has (never below run number + 1000, the old scheme), so
  uploads from either workflow never collide;
- signs it through the API key (`tauri ios build --export-method app-store-connect`);
- validates and uploads with `altool`;
- runs `scripts/testflight-distribute.mjs`: waits for processing, writes What to Test, adds
  the build to the external group **Public** (created with a public link on first run), and
  submits it for Beta App Review.

The public link works once the first build passes Beta App Review (usually within a day);
later builds of the same version often go through without a full review. Each build expires
90 days after upload, so a new build is needed at least every three months.

A pull request that touches the iPhone project runs the same release build unsigned
(`check` job) and checks the privacy manifest, the export-compliance key and the build
number in the archived app.

## What App Store Connect checks on upload

- `lantern_iOS/PrivacyInfo.xcprivacy` — required-reason APIs and no tracking. If an upload
  mail reports ITMS-91053 for a category, add that category with its reason there.
- `ITSAppUsesNonExemptEncryption = false` — the app's only encryption is HTTPS, which is
  exempt; without the key every build waits on a manual compliance answer.
- `LSSupportsOpeningDocumentsInPlace = false` — opened books are imported as copies;
  without the key every upload warns ITMS-90737 (Missing Document Configuration).
