import assert from "node:assert/strict";
import test from "node:test";

import {
  capabilitiesFor,
  detectPlatform,
  type PlatformCapabilities,
  type PlatformId,
} from "../src/services/platform.ts";

/**
 * Fields that describe what the device *is* rather than what it can *do*. The
 * subset check below excludes them: a notch is not a feature iOS has and macOS
 * lacks, and `isMobile` is true on mobile by definition.
 */
const NOT_A_FEATURE = new Set([
  "isMobile",
  "isIOS",
  "hasSafeAreaInset",
  "hasTitleBarInset",
  // A cellular radio is hardware, not a software limit — see the field's own
  // doc comment in platform.ts. iOS having it while macOS does not is the
  // same shape as macOS having a notch-free traffic-light inset that iOS
  // does not; neither is "mobile has a feature desktop lacks".
  "hasCellularReachability",
  // A Taptic engine is hardware too; a Mac has nothing Lantern could tap.
  "hasHaptics",
  // A system back button or gesture is the OS's, not a feature the desktop
  // lacks: there is nothing on a Mac for the app to answer.
  "hasSystemBackGesture",
]);

function featureFlags(caps: PlatformCapabilities): [string, boolean][] {
  return Object.entries(caps).filter(
    ([key, value]) => typeof value === "boolean" && !NOT_A_FEATURE.has(key),
  ) as [string, boolean][];
}

test("an unrecognised platform gets nothing", () => {
  for (const [key, value] of Object.entries(capabilitiesFor("unknown"))) {
    if (typeof value === "boolean") {
      assert.equal(value, false, `${key} should be absent on an unknown platform`);
    }
  }
});

test("mobile is a strict subset of desktop", () => {
  // Model C, stated as a test: every feature a phone has, a Mac has too. A new
  // capability that mobile opts into but desktop does not is the failure this
  // is here to catch.
  const macos = capabilitiesFor("macos");
  for (const id of ["ios", "android"] as PlatformId[]) {
    for (const [key, enabled] of featureFlags(capabilitiesFor(id))) {
      if (!enabled) continue;
      assert.equal(
        macos[key as keyof PlatformCapabilities],
        true,
        `${key} is enabled on ${id} but not on macos`,
      );
    }
  }
});

test("iOS has no window management and none of the subprocess-backed features", () => {
  const ios = capabilitiesFor("ios");
  assert.equal(ios.isMobile, true);
  assert.equal(ios.isIOS, true);
  assert.equal(ios.hasWindow, false);
  assert.equal(ios.hasOcr, false);
  assert.equal(ios.hasFormatConvert, false);
  assert.equal(ios.hasMcpIntegration, false);
  assert.equal(ios.hasLocalModelRuntime, false);
  assert.equal(ios.hasDragDrop, false);
  assert.equal(ios.hasFileReveal, false);
  assert.equal(ios.hasFontImport, false);
  assert.equal(ios.hasReaderBackgroundImport, false);
});

test("Android is mobile but is not iOS", () => {
  const android = capabilitiesFor("android");
  assert.equal(android.isMobile, true);
  assert.equal(android.isIOS, false);
  assert.equal(android.id, "android");
});

test("iCloud sync is the macOS ↔ iOS pair, and nothing else", () => {
  // D-006 ships sync for macOS ↔ iOS; D-007 puts Windows out of scope. The
  // desktop capability set must not hand it to Windows just for being a desktop,
  // and the mobile set must not withhold it from iOS just for being mobile.
  // Windows and Android sync through a WebDAV cloud drive instead (Android:
  // package 10, docs/impls/android-cloud-sync.md).
  assert.equal(capabilitiesFor("macos").syncMethod, "icloud");
  assert.equal(capabilitiesFor("ios").syncMethod, "icloud");
  assert.equal(capabilitiesFor("windows").syncMethod, "webdav");
  assert.equal(capabilitiesFor("android").syncMethod, "webdav");
  for (const id of ["linux", "unknown"] as PlatformId[]) {
    assert.equal(capabilitiesFor(id).syncMethod, "none", `syncMethod should be none on ${id}`);
  }
});

test("Apple devices offer both sync switches; Windows and Android only the cloud drive", () => {
  // maple 2026-12-04: one switch per channel, so an iPhone can sync with a
  // Windows PC through the same cloud drive (docs/impls/sync-channel-switches.md).
  assert.deepEqual(capabilitiesFor("macos").syncChannels, ["icloud", "webdav"]);
  assert.deepEqual(capabilitiesFor("ios").syncChannels, ["icloud", "webdav"]);
  assert.deepEqual(capabilitiesFor("windows").syncChannels, ["webdav"]);
  assert.deepEqual(capabilitiesFor("android").syncChannels, ["webdav"]);
  for (const id of ["linux", "unknown"] as PlatformId[]) {
    assert.deepEqual(capabilitiesFor(id).syncChannels, [], `no sync switch on ${id}`);
  }
});

test("Android switches on only what its shell has proven", () => {
  // Each one is switched on as the Android build proves it there, rather than
  // inherited from iOS. `isMobile` is identity, not a capability. The safe
  // area and the back button come from the shell (android-shell.ts); the
  // update check reads latest.json and links to the APK
  // (platform/update/android.rs).
  const proven = new Set(["isMobile", "hasSafeAreaInset", "hasSystemBackGesture", "hasUpdater"]);
  for (const [key, value] of Object.entries(capabilitiesFor("android"))) {
    if (typeof value === "boolean") {
      assert.equal(value, proven.has(key), `${key} on android`);
    }
  }
});

test("in-app install is desktop only, and never without an updater", () => {
  for (const id of ["macos", "windows", "linux"] as PlatformId[]) {
    assert.equal(capabilitiesFor(id).hasInAppInstall, true, `hasInAppInstall should be true on ${id}`);
  }
  for (const id of ["macos", "windows", "linux", "ios", "android", "unknown"] as PlatformId[]) {
    const caps = capabilitiesFor(id);
    if (caps.hasInAppInstall) assert.equal(caps.hasUpdater, true, `${id} installs without an updater`);
  }
});

test("only Android answers a system back gesture", () => {
  for (const id of ["macos", "windows", "linux", "ios", "android", "unknown"] as PlatformId[]) {
    assert.equal(capabilitiesFor(id).hasSystemBackGesture, id === "android", `hasSystemBackGesture on ${id}`);
  }
});

test("the title-bar inset is macOS only", () => {
  assert.equal(capabilitiesFor("macos").hasTitleBarInset, true);
  assert.equal(capabilitiesFor("windows").hasTitleBarInset, false);
});

test("the retrieval index follows chat, and chat is desktop-only", () => {
  // The one capability here that is a product decision rather than a platform
  // limit (D-012). Desktop opts in; mobile and unknown stay absent.
  for (const id of ["macos", "windows", "linux"] as PlatformId[]) {
    assert.equal(capabilitiesFor(id).hasEmbeddingIndex, true, `hasEmbeddingIndex should be true on ${id}`);
  }
  for (const id of ["ios", "android", "unknown"] as PlatformId[]) {
    assert.equal(capabilitiesFor(id).hasEmbeddingIndex, false, `hasEmbeddingIndex should be false on ${id}`);
  }
});

test("a local model server is a desktop-only runtime", () => {
  // Ollama listens on localhost; a phone has no such process and no such port.
  // The escape hatch is the custom OpenAI-compatible preset with a LAN address,
  // which is plain HTTP and stays available everywhere.
  for (const id of ["macos", "windows", "linux"] as PlatformId[]) {
    assert.equal(capabilitiesFor(id).hasLocalModelRuntime, true, `hasLocalModelRuntime should be true on ${id}`);
  }
  for (const id of ["ios", "android", "unknown"] as PlatformId[]) {
    assert.equal(capabilitiesFor(id).hasLocalModelRuntime, false, `hasLocalModelRuntime should be false on ${id}`);
  }
});

test("read-aloud, the authoring surfaces and the score estimator are NOT gated", () => {
  // A phone-only reader has to be able to do these; they were briefly slated
  // for removal on "the phone consumes, it does not produce" grounds and that
  // was reversed on 2026-08-06. This test exists so the flags do not come back
  // by accident — the surfaces are gated by nothing, so there is nothing to
  // assert but the absence of a gate.
  const caps = capabilitiesFor("ios") as unknown as Record<string, unknown>;
  for (const gone of ["hasSpeech", "hasComposerSurfaces", "hasScoreEstimator"]) {
    assert.equal(gone in caps, false, `${gone} must not exist — those surfaces ship on every platform`);
  }
});

test("cellular reachability is iOS only (D-016)", () => {
  // Not Android (deferred, D-010), not any desktop target Lantern ships on —
  // none of them carry a cellular modem.
  assert.equal(capabilitiesFor("ios").hasCellularReachability, true);
  for (const id of ["macos", "windows", "linux", "android", "unknown"] as PlatformId[]) {
    assert.equal(
      capabilitiesFor(id).hasCellularReachability,
      false,
      `hasCellularReachability should be false on ${id}`,
    );
  }
});

test("haptics are iOS only until Android opts in", () => {
  assert.equal(capabilitiesFor("ios").hasHaptics, true);
  for (const id of ["macos", "windows", "linux", "android", "unknown"] as PlatformId[]) {
    assert.equal(capabilitiesFor(id).hasHaptics, false, `hasHaptics should be false on ${id}`);
  }
});

test("detection outside a Tauri webview falls back instead of throwing", () => {
  // The module is imported by components that unit tests reach; a `window` the
  // OS plugin can read does not exist here.
  assert.equal(typeof detectPlatform(), "string");
});

test("capability sets are frozen", () => {
  const caps = capabilitiesFor("macos") as { hasOcr: boolean };
  assert.throws(() => {
    "use strict";
    caps.hasOcr = false;
  });
});
