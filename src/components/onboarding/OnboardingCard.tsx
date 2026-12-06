import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { PresenceLayer, presencePortal, usePresence } from "../presence";
import { focusFirstElement, trapTabKey } from "../focus-trap";
import { Check } from "../icons.ts";
import { useSettings } from "../../hooks/useSettings";
import { useBookOpenGate } from "../BookOpenGateProvider";
import { type Book, type ImportBatchResult, IMPORT_SLOW_HINT_MS } from "../../hooks/useBooks";
import { summarizeImportFailures } from "../../hooks/import-batch";
import {
  ONBOARDING_DONE,
  ONBOARDING_STATE_KEY,
  READING_AIDS_OFFERED_STORAGE_KEY,
  onboardingProgressLabel,
  readingAidValuesToKeep,
  shouldOfferReadingAids,
  shouldShowOnboarding,
  shouldTurnAllAutoJobsOn,
  type OnboardingStep,
} from "./onboarding-state";
import StepLevel from "./StepLevel";
import StepImport from "./StepImport";
import StepAi from "./StepAi";
import ReadingAidsStep, { type ReadingAidChoices } from "./ReadingAidsStep";
import { openSettings } from "../settings-open";

function readOffered(): boolean {
  try {
    return localStorage.getItem(READING_AIDS_OFFERED_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

function markOffered() {
  try {
    localStorage.setItem(READING_AIDS_OFFERED_STORAGE_KEY, "true");
  } catch {
    // Private storage off: the card may come back once more, nothing worse.
  }
}

/**
 * First-launch onboarding: English level, a first book, an AI service — each
 * skippable on its own, none of them blocking the other two — and last the
 * reading aids to keep (12-03). Someone who finished onboarding before that
 * card existed and never touched those switches gets the card alone, once. Mounted once,
 * next to `SettingsHost`/`McpApprovalDialog` — see `docs/impls/onboarding-
 * three-steps-mockup.html` for the design this follows.
 *
 * Visibility is derived, not owned: it drops out the instant
 * `onboarding_state` reads `"done"` in settings, whether that write came from
 * this card's own skip/finish buttons or from another window entirely.
 */
export default function OnboardingCard() {
  const { t } = useTranslation();
  const { settings, loading, save, saveBulk } = useSettings();
  // The same door a cover click goes through, so a first book gets its open
  // card like any other unread book (the 12-05 audit, item 11).
  const requestOpen = useBookOpenGate();

  const [offered, setOffered] = useState(readOffered);
  const onboarding = !loading && shouldShowOnboarding(settings);
  const aidsOnly = !loading && !onboarding && shouldOfferReadingAids(settings, offered);
  const visible = onboarding || aidsOnly;

  const [step, setStep] = useState<OnboardingStep>(1);

  const [importing, setImporting] = useState(false);
  const [importSlow, setImportSlow] = useState(false);
  const [importedBooks, setImportedBooks] = useState<Book[]>([]);
  // The picked file was a book on the shelf already (synced from another
  // device, say): nothing was imported, and that book is the one to open.
  const [importedOnShelf, setImportedOnShelf] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [aidChoices, setAidChoices] = useState<ReadingAidChoices>({});
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleId = useId();

  // A closed-then-reopened card (the Settings "watch onboarding again" row)
  // should always start clean, not wherever the previous run left off.
  const wasVisibleRef = useRef(visible);
  useEffect(() => {
    if (visible && !wasVisibleRef.current) {
      setStep(1);
      setImporting(false);
      setImportSlow(false);
      setImportedBooks([]);
      setImportedOnShelf(false);
      setImportError(null);
      setAidChoices({});
    }
    wasVisibleRef.current = visible;
  }, [visible]);

  useEffect(() => {
    if (!importing) {
      setImportSlow(false);
      return;
    }
    const timer = setTimeout(() => setImportSlow(true), IMPORT_SLOW_HINT_MS);
    return () => clearTimeout(timer);
  }, [importing]);

  const handleImportStart = () => {
    setImporting(true);
    setImportError(null);
  };
  // Same batch a normal toolbar import produces — the backend's own
  // `book-imported` event (emitted once per batch) is what tells `Home`'s
  // book list and sidebar counts to refresh; this only owns what the
  // onboarding card itself shows about the run.
  const handleImportDone = (result: ImportBatchResult) => {
    setImporting(false);
    const chosen = result.imported.length > 0 ? result.imported : result.on_shelf;
    if (chosen.length > 0) {
      setImportedBooks(chosen);
      setImportedOnShelf(result.imported.length === 0);
    }
    const failureSummary = summarizeImportFailures(result.failures);
    if (failureSummary.kind === "singleFailure") {
      setImportError(failureSummary.message);
    } else if (failureSummary.kind === "batchFailure") {
      setImportError(t("import.batchFailedCount", { count: failureSummary.failedCount }));
    }
  };
  const handleImportError = (message: string) => {
    setImporting(false);
    setImportError(message);
  };

  const chooseAid = (key: keyof ReadingAidChoices, enabled: boolean) => {
    setAidChoices((current) => ({ ...current, [key]: enabled }));
  };

  // Whichever way the reading-aids card closes, it is done with on this
  // device, and the aids left as they were are written down as chosen, so a
  // device that loses its local mark does not take them for never seen
  // (`readingAidValuesToKeep`). The state flips here too: the mark alone is
  // only read at mount, and the card came straight back the moment
  // onboarding finished (the 12-05 audit, item 6).
  const retireReadingAids = () => {
    markOffered();
    setOffered(true);
    const keep = readingAidValuesToKeep(settings, aidChoices);
    if (Object.keys(keep).length > 0) void saveBulk(keep).catch(() => {});
  };

  const finishReadingAids = () => {
    retireReadingAids();
    if (aidsOnly) return;
    void save(ONBOARDING_STATE_KEY, ONBOARDING_DONE);
    // The first of the batch, when more than one was picked — there is only
    // one reader to open into.
    if (importedBooks[0]) requestOpen(importedBooks[0]);
  };
  // Escape finishes too; the key listener reads the latest version of this.
  const finishRef = useRef(finishReadingAids);
  useLayoutEffect(() => {
    finishRef.current = finishReadingAids;
  });

  // In onboarding the AI step is one step back; on its own the card hands
  // over to Settings and counts as shown.
  const configureAi = () => {
    if (!aidsOnly) {
      setStep(3);
      return;
    }
    retireReadingAids();
    openSettings({ section: "services", view: "models" });
  };

  useEffect(() => {
    if (!visible) return;
    const dialog = dialogRef.current;
    focusFirstElement(dialog);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (aidsOnly || step === 4) {
          finishRef.current();
        } else {
          setStep((current) => (current >= 4 ? current : ((current + 1) as OnboardingStep)));
        }
        return;
      }
      if (event.key !== "Tab") return;
      trapTabKey(event, dialog);
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [visible, step, aidsOnly]);

  const presence = usePresence(visible);
  if (!presence.mounted) return null;

  const dots = [1, 2, 3, 4] as const;

  const progress = onboardingProgressLabel(step, "steps");
  const progressLabel = progress.key === "onboarding.progress.stepOf"
    ? t(progress.key, { step: progress.step })
    : t(progress.key);

  // The 16px gutter is a floor, not the value: on a phone this card is within a
  // few points of the whole screen, so a flat 16px puts the step dots and
  // 「第 1 步，共 3 步」 underneath the status bar. Each edge takes whichever is
  // larger, the gutter or that edge's inset — and the card measures itself
  // against the padded box (`max-h-full`) rather than `100vh`, which on iOS is
  // the *largest* viewport and would push the bottom back under the home
  // indicator.
  return (
    <PresenceLayer presence={presence}>
      {presencePortal(
        <div className="motion-scrim fixed inset-0 z-(--layer-system) flex items-center justify-center bg-overlay pt-[max(1rem,var(--spacing-safe-top))] pr-[max(1rem,var(--spacing-safe-right))] pb-[max(1rem,var(--spacing-safe-bottom))] pl-[max(1rem,var(--spacing-safe-left))]">
          <div
            ref={dialogRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby={titleId}
            className="motion-dialog surface-dialog flex max-h-full w-[min(560px,100%)] flex-col overflow-hidden"
          >
            {!aidsOnly && (
            <div className="flex items-center justify-between gap-3 border-b border-border-light px-5 py-3">
              <div className="flex items-center gap-1.5">
                {dots.map((dot) => {
                  const done = step > dot;
                  const current = step === dot;
                  return (
                    <span
                      key={dot}
                      className={`flex size-5 items-center justify-center rounded-full text-micro font-semibold ${
                        done
                          ? "bg-success/15 text-success-text"
                          : current
                            ? "bg-accent-bg text-accent-text"
                            : "border border-border text-text-muted"
                      }`}
                    >
                      {done ? <Check size={11} /> : dot}
                    </span>
                  );
                })}
              </div>
              <p id={titleId} className="text-caption font-medium text-text-muted">{progressLabel}</p>
            </div>
            )}

            <div className="overflow-y-auto px-5 py-5">
              {aidsOnly ? (
                <ReadingAidsStep
                  titleId={titleId}
                  choices={aidChoices}
                  onChoose={chooseAid}
                  onDone={finishReadingAids}
                  onConfigureAi={configureAi}
                />
              ) : step === 1 ? (
                <StepLevel
                  settings={settings}
                  save={save}
                  onNext={() => setStep(2)}
                />
              ) : step === 2 ? (
                <StepImport
                  settings={settings}
                  importing={importing}
                  importSlow={importSlow}
                  importedBooks={importedBooks}
                  importedOnShelf={importedOnShelf}
                  importError={importError}
                  onImportStart={handleImportStart}
                  onImportDone={handleImportDone}
                  onImportError={handleImportError}
                  onNext={() => setStep(3)}
                  onSkip={() => setStep(3)}
                />
              ) : step === 3 ? (
                <StepAi
                  bookTitle={importedBooks[0]?.title ?? null}
                  onComplete={() => setStep(4)}
                  onSkip={() => setStep(4)}
                />
              ) : (
                <ReadingAidsStep
                  turnAllAutoJobsOn={shouldTurnAllAutoJobsOn(settings)}
                  choices={aidChoices}
                  onChoose={chooseAid}
                  onDone={finishReadingAids}
                  onConfigureAi={configureAi}
                />
              )}
            </div>
          </div>
        </div>,
        document.body,
      )}
    </PresenceLayer>
  );
}
