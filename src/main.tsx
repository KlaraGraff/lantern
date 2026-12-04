import React from "react";
import ReactDOM from "react-dom/client";
import { invoke } from "@tauri-apps/api/core";
import App from "./App";
import ErrorBoundary from "./components/ErrorBoundary";
import StartupFailure from "./components/StartupFailure";
import type { StartupFailureInfo } from "./components/startup-failure";
import "./index.css";
import { i18nReady } from "./i18n";
import { installReaderDiagnostics } from "./utils/readerDiagnostics";
import { installBuiltinFontFaces, installCjkFontFaces } from "./components/builtin-fonts";
import { applyAppZoom, readAppZoom } from "./services/app-zoom-window";
import { markWindowChrome } from "./services/window-chrome";
import { installFocusZoomGuard } from "./services/focus-zoom-guard";
import { installKeyboardViewport } from "./services/keyboard-viewport";
import { installHaptics } from "./services/haptics";
import { installFocusSource } from "./services/focus-source";
import { installBridgedSpeech } from "./components/speech/android-speech";

// Install global fault sinks before anything else runs. On macOS 12 / Safari
// 15.1 a missing runtime API can throw at module top-level or inside the PDF
// Worker, where no local try/catch sees it; this routes those to the app log.
installReaderDiagnostics();

// Before React mounts, so the first focusable thing the app renders is already
// covered — an autofocused field in a panel that opens on load would otherwise
// zoom the page before any listener existed. Inert off a coarse pointer.
installFocusZoomGuard();

// Also before React mounts: the shells read `--app-viewport-height` on their
// first paint, and a route that opens with a field already focused would
// otherwise lay itself out one keyboard too tall.
installKeyboardViewport();

// `[data-haptic]` taps; a no-op off a phone (`platform.hasHaptics`).
installHaptics();

// Android's WebView has no speechSynthesis; stand one up on the system
// text-to-speech before anything asks for voices. A no-op wherever the WebView
// has its own.
installBridgedSpeech();

// Focus rings follow the keyboard only: a dialog that moves focus into itself
// on open shows no ring until Tab or an arrow key asks for one.
installFocusSource();

// Polyfill Map.getOrInsertComputed for PDF.js v5.5+ (Stage 3 proposal, not yet in WebKit)
// eslint-disable-next-line @typescript-eslint/no-explicit-any
if (!(Map.prototype as any).getOrInsertComputed) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (Map.prototype as any).getOrInsertComputed = function (key: any, callbackFn: (key: any) => any) {
    if (this.has(key)) return this.get(key);
    const value = callbackFn(key);
    this.set(key, value);
    return value;
  };
}

// Declare the bundled reading fonts before React mounts, so the first paint of
// the reader and the settings preview already has the faces available.
installBuiltinFontFaces();
// The CJK half of every reading chain. `CJK_SERIF` / `CJK_SANS` name wrapper
// families, not the system faces directly, so without this declaration those
// names resolve to nothing and Chinese falls through to the generic keyword —
// in the .txt reader, the marker previews and the settings previews alike.
installCjkFontFaces();

// Apply cached theme synchronously before React mounts so the window doesn't
// flash light-mode on cold start. Reconciled with the DB in App.tsx.
const cachedTheme = localStorage.getItem("lantern-theme") ?? "system";
const prefersDark =
  cachedTheme === "dark" ||
  (cachedTheme === "system" &&
    window.matchMedia("(prefers-color-scheme: dark)").matches);
if (prefersDark) document.documentElement.classList.add("dark");

// Same reason, for the window zoom: waiting for React would show one frame at
// 100% before the app jumped to the size the user actually chose.
applyAppZoom(readAppZoom());
// And which window this is, before the first paint, so the traffic-light
// room is right from the first frame (services/window-chrome.ts).
markWindowChrome();

// One IPC before the first render: when the library or the key store would
// not open, the backend registered none of the state `App` reads, so the
// window shows the failure page instead of mounting the app at all.
const root = ReactDOM.createRoot(document.getElementById("root") as HTMLElement);
void Promise.all([
  invoke<StartupFailureInfo | null>("startup_failure").catch(() => null),
  // A locale that failed to load still renders (keys show instead of text)
  // rather than leaving the window blank.
  i18nReady.catch(() => undefined),
]).then(([failure]) => {
  root.render(
    <React.StrictMode>
      {/* Last resort. The boundaries inside `App` contain a page or a panel and
          leave the rest usable; this one only exists so that a failure in the
          shell itself — router, providers, `App`'s own effects — is an error
          screen with a way out rather than an empty white window. */}
      <ErrorBoundary scope="app">
        {failure ? <StartupFailure info={failure} /> : <App />}
      </ErrorBoundary>
    </React.StrictMode>,
  );
});
