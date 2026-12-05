/**
 * The one place that answers "what can this platform do".
 *
 * Per [D-005](../../docs/roadmap/archive/mobile-ios.md#d-005--capability-flags-not-platform-checks),
 * components ask `hasWindow`, never `isIOS`. The point is that "mobile is a
 * strict subset of desktop" becomes a concrete set of `false` values here
 * rather than a platform check scattered across the component that happens to
 * need it. A new capability is absent everywhere until a platform opts in:
 * `ABSENT` below is typed as the full capability set, so adding a field to
 * `PlatformCapabilities` fails to compile until it is given a default, and
 * every platform inherits that default until it overrides it.
 *
 * Why the OS plugin rather than the user agent: iPadOS reports `Macintosh` in
 * its webview UA, so a UA sniff would hand an iPad the full desktop capability
 * set. `platform()` is baked in at Rust compile time and answers `"ios"`.
 *
 * Safe to import outside a Tauri webview — a plain browser (`npm run dev`) or a
 * Node unit test falls back to a UA sniff, and an unrecognised UA gets `ABSENT`,
 * which fails closed.
 */

import { arch as osArch, platform as osPlatform } from "@tauri-apps/plugin-os";

export type PlatformId = "macos" | "windows" | "linux" | "ios" | "android" | "unknown";

/**
 * How this platform's library reaches the reader's other devices.
 *
 * - `icloud`: Lantern's own iCloud container, no setup beyond iCloud Drive
 *   being on (D-006, D-015). The macOS ↔ iOS pair.
 * - `webdav`: a WebDAV account the reader signs into (Android and Windows,
 *   planned). Nothing returns it until that channel exists.
 * - `none`: the library stays on this device.
 *
 * One field rather than a boolean per channel, because a platform syncs
 * through exactly one of them and the settings screen picks its section by it.
 */
export type SyncMethod = "icloud" | "webdav" | "none";

/**
 * A way the library can reach other devices, each with its own switch in
 * Settings (docs/impls/sync-channel-switches.md). An Apple device offers both
 * and the reader picks; Windows offers the cloud drive only.
 */
export type SyncChannel = "icloud" | "webdav";

/**
 * How the build reached the user. An App Store build and a sideload of the same
 * OS differ on what they may touch on disk, so this is deliberately not derived
 * from `PlatformId`.
 *
 * Not yet detected: every build Lantern currently ships is direct (`dmg`/`app`
 * /`nsis`, plus development sideloads on iOS). When an App Store build exists,
 * the release workflow has to bake the channel in — the value cannot be
 * recovered at runtime.
 */
export type DistChannel = "direct" | "appstore";

export interface PlatformCapabilities {
  readonly id: PlatformId;
  readonly isMobile: boolean;
  readonly isIOS: boolean;
  readonly distChannel: DistChannel;

  /**
   * More than one OS window can exist. Drives `openReaderWindow()` vs
   * `navigate()`, the cross-window event fan-outs, and per-window size
   * persistence.
   */
  readonly hasWindow: boolean;
  /**
   * The window chrome overlaps the content and the top strip has to be left
   * clear for it (macOS traffic lights). No consumer yet — the top strip is
   * currently reserved unconditionally; P2 is what reads this.
   */
  readonly hasTitleBarInset: boolean;
  /**
   * Content has to inset itself from a notch or home indicator. No consumer
   * yet; P2 mobile chrome is what reads this.
   */
  readonly hasSafeAreaInset: boolean;
  /** Files can be dragged onto the window from the OS. */
  readonly hasDragDrop: boolean;
  /** Right-click opens a context menu (as opposed to long-press). */
  readonly hasContextMenu: boolean;
  /** OCR can run — it downloads and spawns a subprocess. See D-003. */
  readonly hasOcr: boolean;
  /** The MCP tab: writes local CLI config and serves a localhost endpoint. */
  readonly hasMcpIntegration: boolean;
  /**
   * MOBI-family books can be normalised to EPUB, which shells out to Calibre's
   * `ebook-convert`. True means the platform permits it, not that Calibre is
   * installed — the backend probes for that separately at runtime.
   */
  readonly hasFormatConvert: boolean;
  /**
   * Which sync channel this platform uses — see {@link SyncMethod}. For
   * `icloud`, nothing is picked — Lantern owns the folder
   * ([D-015](../../docs/roadmap/archive/mobile-ios.md)); the value says this platform
   * can reach it at all. See D-006, D-007.
   */
  readonly syncMethod: SyncMethod;
  /**
   * The channels this platform offers a switch for. `syncMethod` is the one a
   * new install starts from; this is every one the reader may turn on.
   */
  readonly syncChannels: readonly SyncChannel[];
  /**
   * AI services and their keys can sync through iCloud Keychain
   * (`src-tauri/src/credential_sync.rs`). Apple platforms only; whether this
   * particular build has the entitlement is a runtime answer from
   * `ai_config_sync_status`.
   */
  readonly hasKeychainSync: boolean;
  /**
   * The app tells the reader about new versions. False on Apple's mobile
   * platforms, which update through the store — and the updater plugin is not
   * even compiled for them, so every piece of update UI (the toast, the
   * auto-check toggle) has to be gated on this. Android checks too, and hands
   * over a download link (see `hasInAppInstall`).
   */
  readonly hasUpdater: boolean;
  /**
   * A downloaded update can be installed from inside the app. Desktop only:
   * Android offers an update by opening the release's APK link in the
   * browser (`platform/update/android.rs`), and Apple's mobile platforms
   * update through the store.
   */
  readonly hasInAppInstall: boolean;
  /**
   * The OS has a system back gesture or button the app must answer, closing
   * the topmost card or panel before leaving the page (Android, wired in
   * `android-shell.ts`).
   */
  readonly hasSystemBackGesture: boolean;
  /**
   * The app can relaunch itself (`plugin-process`, desktop-only like the
   * updater). 重置全部数据 needs it: the wipe runs at the start of the next
   * launch, and iOS has no way for an app to start itself again.
   */
  readonly hasAppRelaunch: boolean;
  /** A file can be revealed in a file manager (Finder, Explorer). */
  readonly hasFileReveal: boolean;
  /** Font files can be imported through a native picker. */
  readonly hasFontImport: boolean;
  /**
   * A picture can be picked from disk for the reader's background. Desktop
   * only for now, like font import: both need the native file picker.
   */
  readonly hasReaderBackgroundImport: boolean;
  /**
   * A model server can run on this machine and be reached over the loopback
   * address. Gates the Ollama preset in the AI catalog: Ollama is a process the
   * reader starts alongside Lantern and Lantern talks to at
   * `http://localhost:11434`, and iOS has neither the process nor the port.
   *
   * Named for the runtime rather than for Ollama so it does not have to be
   * renamed when a second local backend appears, and kept apart from `hasOcr`
   * and `hasFormatConvert` — those are Lantern spawning a helper of its own,
   * which is a different fact about the platform and could plausibly diverge.
   *
   * Reaching a Mac's Ollama from a phone still works: it goes through the
   * custom OpenAI-compatible preset with a LAN address, which is an ordinary
   * HTTP endpoint and needs no capability.
   */
  readonly hasLocalModelRuntime: boolean;

  /**
   * The vector/retrieval index.
   *
   * The one flag here that is a product decision rather than a platform limit,
   * and the distinction is worth keeping visible: everything above says "this
   * platform cannot" (no subprocess, no window manager, no updater plugin),
   * while this one says the feature it serves is not on the phone. The index
   * exists for AI chat's retrieval augmentation, and chat is not on the phone
   * ([D-012](../../docs/roadmap/archive/mobile-ios.md#d-012--the-phone-gets-ai-contextual-glosses-not-ai-chat)).
   * Contextual gloss reads the selected sentence directly — it never queries an
   * index. It is a named flag rather than an `isMobile` check at the call site
   * so that the reason lives here (D-005).
   *
   * A related set of cuts was considered and rejected: read-aloud, the three
   * card/menu/marker authoring surfaces, and the CEFR score estimator were all
   * going to be phone-absent on the same "consumes, does not produce" grounds.
   * They are not, by an explicit product decision on 2026-08-06 — a reader whose
   * only device is a phone must be able to do those things, so they are baseline
   * usage conditions, not desktop luxuries. Do not add flags for them.
   */
  readonly hasEmbeddingIndex: boolean;
  /**
   * The device has a cellular radio the OS can report on, so a book download
   * can ask before spending its data ([D-016](../../docs/roadmap/archive/mobile-ios.md)).
   * Reachability is read through `SCNetworkReachability`, which only exists on
   * iOS — Android is deferred (D-010) and every desktop target Lantern ships
   * on has no cellular radio at all.
   *
   * Grouped with `hasSafeAreaInset` and `hasTitleBarInset`, not with the
   * software-limit flags above: this says what the hardware *is* (does it
   * have a cellular modem), not what the platform lets Lantern *do*. That is
   * also why it is exempt from "mobile is a strict subset of desktop" in
   * `tests/platform-capabilities.test.ts` — a MacBook having no cellular
   * modem is not desktop missing a feature phones have, the same way a Mac
   * having no notch is not desktop missing `hasSafeAreaInset`. Named as a
   * capability rather than checked via `isIOS` at the call site regardless,
   * per D-005 — see `hasEmbeddingIndex` above for the same reasoning applied
   * to an actual feature flag.
   */
  readonly hasCellularReachability: boolean;
  /**
   * The device has a Taptic engine Lantern can drive — `tauri-plugin-haptics`,
   * compiled and permitted for mobile targets only (`src/services/haptics.ts`).
   * Hardware, like `hasCellularReachability`, and exempt from the subset rule
   * for the same reason: a Mac trackpad has no API Lantern could tap.
   */
  readonly hasHaptics: boolean;
}

/*
 * Deliberately not a capability: whether a keyboard is attached. It looks like
 * one — the reader's shortcut recorder and the menu-shortcut hints are useless
 * without keys — but an iPad with a Magic Keyboard is an ordinary setup, so
 * gating those on the platform would take the feature away from the people who
 * can use it. Keyboard-dependence is not platform-dependence here.
 */

type Capability = Omit<PlatformCapabilities, "id" | "distChannel">;

/** Every capability absent. Platforms opt in; nothing opts in by default. */
const ABSENT: Capability = {
  isMobile: false,
  isIOS: false,
  hasWindow: false,
  hasTitleBarInset: false,
  hasSafeAreaInset: false,
  hasDragDrop: false,
  hasContextMenu: false,
  hasOcr: false,
  hasMcpIntegration: false,
  hasFormatConvert: false,
  syncMethod: "none",
  syncChannels: [],
  hasKeychainSync: false,
  hasUpdater: false,
  hasInAppInstall: false,
  hasSystemBackGesture: false,
  hasAppRelaunch: false,
  hasFileReveal: false,
  hasFontImport: false,
  hasReaderBackgroundImport: false,
  hasLocalModelRuntime: false,
  hasEmbeddingIndex: false,
  hasCellularReachability: false,
  hasHaptics: false,
};

const DESKTOP: Capability = {
  ...ABSENT,
  hasWindow: true,
  hasDragDrop: true,
  hasContextMenu: true,
  hasOcr: true,
  hasMcpIntegration: true,
  hasFormatConvert: true,
  hasUpdater: true,
  hasInAppInstall: true,
  hasAppRelaunch: true,
  hasFileReveal: true,
  hasFontImport: true,
  hasReaderBackgroundImport: true,
  hasLocalModelRuntime: true,
  hasEmbeddingIndex: true,
};

const MOBILE: Capability = {
  ...ABSENT,
  isMobile: true,
};

const BY_PLATFORM: Record<PlatformId, Capability> = {
  // Traffic lights overlap the content; iCloud Drive backs folder sync (D-006).
  // The cloud drive is offered beside iCloud so a Mac can sync with Windows
  // and Android too (docs/impls/sync-channel-switches.md).
  macos: { ...DESKTOP, hasTitleBarInset: true, syncMethod: "icloud", syncChannels: ["icloud", "webdav"], hasKeychainSync: true },
  // iCloud sync is macOS ↔ iOS only (D-007). Windows syncs through a WebDAV
  // cloud drive (坚果云 or any WebDAV server; docs/impls/webdav-settings.md).
  windows: { ...DESKTOP, syncMethod: "webdav", syncChannels: ["webdav"] },
  // Not a shipping target — `bundle.targets` is dmg/app/nsis. Reachable only
  // from a development run, and treated as a desktop for that purpose.
  linux: DESKTOP,
  // The app's own ubiquity container is reachable from the sandbox, and it is
  // the other half of the pair macOS syncs with (D-006, D-007).
  ios: {
    ...MOBILE,
    hasSafeAreaInset: true,
    hasHaptics: true,
    syncMethod: "icloud",
    syncChannels: ["icloud", "webdav"],
    hasKeychainSync: true,
    hasCellularReachability: true,
  },
  // Starts with nothing: each capability is switched on as the Android build
  // proves it works there, not inherited from iOS on the assumption that it
  // does. `syncMethod` becomes `webdav` with the WebDAV channel.
  // The shell measures the system bars and answers back (android-shell.ts).
  // Syncs through a WebDAV cloud drive, like Windows (package 10:
  // docs/impls/android-cloud-sync.md).
  android: {
    ...MOBILE,
    hasSafeAreaInset: true,
    hasSystemBackGesture: true,
    hasUpdater: true,
    syncMethod: "webdav",
    syncChannels: ["webdav"],
  },
  unknown: ABSENT,
};

/**
 * Falls back to the user agent when the OS plugin is unreachable, which means
 * the app is not running inside a Tauri webview: a browser pointed at the dev
 * server, or a Node unit test. Native calls fail in both cases regardless of
 * what this returns, so the useful answer is the one that renders the UI the
 * real app would render.
 */
export function detectPlatform(): PlatformId {
  try {
    const id = osPlatform();
    if (id === "macos" || id === "windows" || id === "linux") return id;
    if (id === "ios") return "ios";
    if (id === "android") return "android";
    return "unknown";
  } catch {
    // Not under Tauri.
  }

  if (typeof navigator === "undefined") return "unknown";
  const ua = navigator.userAgent;
  // Ordered: iPadOS says "Macintosh" too, so the mobile tests come first.
  if (/iPhone|iPad|iPod/.test(ua)) return "ios";
  if (/Android/.test(ua)) return "android";
  if (ua.includes("Macintosh")) return "macos";
  if (ua.includes("Windows")) return "windows";
  if (ua.includes("Linux")) return "linux";
  return "unknown";
}

/**
 * A phone, as opposed to a tablet or a computer. The platform id cannot say:
 * iOS and Android both run on tablets too. The user agent can, on both: an
 * iPhone's web view says "iPhone" where an iPad's says "iPad" or passes for a
 * Mac, and Android phones say "Mobile" where Android tablets do not.
 */
export function isPhoneUserAgent(userAgent: string): boolean {
  return /iPhone|iPod/.test(userAgent) || /Android.*Mobile/.test(userAgent);
}

export function isPhoneFormFactor(): boolean {
  return typeof navigator !== "undefined" && isPhoneUserAgent(navigator.userAgent);
}

/** Exported for tests; prefer the frozen `platform` singleton below. */
export function capabilitiesFor(id: PlatformId): PlatformCapabilities {
  return Object.freeze({
    ...BY_PLATFORM[id],
    id,
    isIOS: id === "ios",
    distChannel: "direct" as DistChannel,
  });
}

/**
 * The capability set for the platform this build is running on. Read once —
 * `platform()` is a compile-time constant, so nothing can change underneath it.
 */
export const platform: PlatformCapabilities = capabilitiesFor(detectPlatform());

const OS_NAMES: Partial<Record<PlatformId, string>> = {
  macos: "macOS",
  windows: "Windows",
  linux: "Linux",
  ios: "iOS",
  android: "Android",
};

/**
 * "macOS · aarch64" for Settings → About. Informational only. The architecture
 * comes from the OS plugin rather than the UA string, which says "Macintosh"
 * on iPadOS and carries no architecture at all in a webview. Outside Tauri it
 * is the OS name alone; an unrecognised platform gets an empty string.
 */
export function platformLabel(): string {
  const os = OS_NAMES[platform.id];
  if (!os) return "";
  try {
    return `${os} · ${osArch()}`;
  } catch {
    return os;
  }
}
