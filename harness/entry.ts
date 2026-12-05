/**
 * Harness bootstrap. `vite.config.harness.ts` injects this as a module script
 * *ahead of* `/src/main.tsx`, and module scripts execute in document order, so
 * everything here runs before a single line of app code — which is the only way
 * to catch a throw at app module top-level or in the first render.
 *
 * Nothing in `src/` knows this file exists.
 */
import { installCollectors } from "./collectors";
import { applySceneRoute, runScene } from "./promo/scenes";
import { harness } from "./state";

installCollectors();

console.info("[harness] collectors installed; Tauri APIs are mocked");

// Before `/src/main.tsx`: a `?shot=` scene rewrites the address bar so the
// router opens on the right page instead of flashing the library first.
applySceneRoute();

const params = new URLSearchParams(window.location.search);

// After first paint: put the scene in place and flag `data-shot-ready`, which
// is the signal `scripts/shoot-readme.mjs` waits on before capturing.
if (params.get("shot")) {
  window.addEventListener("load", () => {
    void runScene();
  });
}

if (["1", "reader"].includes(params.get("smoke") ?? "")) {
  // Load the sweep lazily so a plain harness run (no `?smoke=1`) does not pay
  // for it, and start it only once the app has had its first paint.
  window.addEventListener("load", () => {
    void import("./smoke")
      .then(({ runSmoke }) => runSmoke())
      .catch((error: unknown) => {
        // `__smoke_restart__` is the sweep unwinding itself before a deliberate
        // reload — not a failure, and it must not surface as an unhandled
        // rejection the collectors would then report as an app bug.
        const message = error instanceof Error ? error.message : String(error);
        if (message === "__smoke_restart__" || message === "__smoke_give_up__") return;
        console.error("[harness] smoke runner crashed", error);
      });
  });
}

if (params.get("smoke") === "settings") {
  // Every settings pane, every interface language: does each hint fit its row?
  window.addEventListener("load", () => {
    void import("./settings-hints")
      .then(({ runSettingsHints }) => runSettingsHints())
      .catch((error: unknown) => console.error("[harness] settings-hint check crashed", error));
  });
}

if (params.get("smoke") === "contrast") {
  // The reader under one reading theme (`&readertheme=`), both app sheets:
  // is every visible piece of text readable on what it is drawn on?
  window.addEventListener("load", () => {
    void import("./contrast")
      .then(({ runContrast }) => runContrast())
      .catch((error: unknown) => console.error("[harness] contrast check crashed", error));
  });
}

if (params.get("smoke") === "centering") {
  // Every main screen: do the strokes in each button sit in its middle?
  // The driver takes the pictures (scripts/smoke-ci.mjs, harness/centering-pixels.mjs).
  window.addEventListener("load", () => {
    void import("./centering")
      .then(({ runCentering }) => runCentering())
      .catch((error: unknown) => console.error("[harness] centring check crashed", error));
  });
}

// Convenience for a human driving the harness by hand from devtools.
Object.defineProperty(window, "__harnessCalls", {
  get: () => harness.calls.map((c) => c.command),
  configurable: true,
});
