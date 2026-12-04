/**
 * The settings-hint check (`?smoke=settings`).
 *
 * A settings row's hint is one line under the title and the control, and on
 * the desktop it does not wrap (docs/impls/settings-redesign.md S2). Copy that
 * outgrows the row is a bug, and the language most likely to outgrow it is
 * whichever one the writer did not read. So: open every settings pane in every
 * shipped interface language, at the desktop dialog's width, and report each
 * `.settings-hint` whose text needs more room than the row gives it.
 *
 * Adding an interface language to `SUPPORTED_LANGUAGES` adds it here.
 *
 * The report has the sweep's shape (`SmokeReport`, see `smoke.ts`) so
 * `scripts/smoke-ci.mjs` gates and prints it the same way; a finding is an
 * error of kind `hint-overflow`.
 */
import i18n, { SUPPORTED_LANGUAGES } from "../src/i18n";
import { SETTINGS_HOMES } from "../src/components/settings/settings-sections";
import type { SmokeReport } from "./smoke";
import { sleep } from "./task";

const SETTLE_MS = 700;

function step(what: string) {
  window.__SMOKE_STEP__ = { at: Date.now(), what };
}

function open(section: string, view?: string) {
  window.dispatchEvent(new CustomEvent("open-settings", { detail: view ? { section, view } : section }));
}

export async function runSettingsHints(): Promise<SmokeReport> {
  const startedAt = Date.now();
  const report: SmokeReport = {
    ok: true,
    done: false,
    mode: "settings-hints",
    visited: [],
    actions: 0,
    skipped: [],
    unstubbed: [],
    errors: [],
    rejectedByHarness: [],
    durationMs: 0,
    errorBoundary: null,
    readerRendered: false,
    coverageGaps: [],
    notes: [],
    restarts: 0,
    unstubbedAll: [],
  };
  window.__SMOKE__ = report;
  window.__SMOKE_DONE__ = false;

  await sleep(2500);
  if (!window.matchMedia("(min-width: 48rem)").matches) {
    report.notes.push("narrow viewport: hints may wrap on a phone, nothing to check");
  }

  const panes: { section: string; view?: string }[] = SETTINGS_HOMES.flatMap((home) =>
    home.layout === "list" ? [{ section: "advanced" }, ...home.panes] : [...home.panes],
  );
  let checked = 0;
  for (const language of SUPPORTED_LANGUAGES) {
    step(`language ${language}`);
    await i18n.changeLanguage(language);
    for (const pane of panes) {
      const name = `${language} ${pane.section}${pane.view ? `/${pane.view}` : ""}`;
      step(name);
      open(pane.section, pane.view);
      await sleep(SETTLE_MS);
      report.visited.push(name);
      report.actions += 1;
      const hints = document.querySelectorAll<HTMLElement>(".settings-pane .settings-hint");
      for (const hint of hints) {
        if (!hint.offsetParent) continue;
        checked += 1;
        const room = hint.clientWidth;
        const needed = hint.scrollWidth;
        if (needed > room + 1) {
          report.errors.push({
            route: name,
            element: hint.closest(".settings-row")?.querySelector(".settings-title")?.textContent ?? null,
            kind: "hint-overflow",
            message: `"${hint.textContent}" needs ${needed}px, the row has ${room}px`,
            stack: null,
            stubsInFlight: [],
            fatal: false,
          });
        }
      }
    }
  }
  report.notes.push(`${checked} hints measured across ${SUPPORTED_LANGUAGES.join(", ")}`);
  // A check that measured nothing passes by accident: a renamed class or a
  // pane that no longer opens would leave it green forever.
  if (checked === 0 && window.matchMedia("(min-width: 48rem)").matches) {
    report.errors.push({
      route: "settings",
      element: null,
      kind: "hint-overflow",
      message: "no settings hint was measured: the panes did not open, or `.settings-hint` is gone",
      stack: null,
      stubsInFlight: [],
      fatal: false,
    });
  }
  report.ok = report.errors.length === 0;
  report.done = true;
  report.durationMs = Date.now() - startedAt;
  window.__SMOKE_DONE__ = true;
  return report;
}
