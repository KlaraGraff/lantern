import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import { logIgnoredError } from "../../utils/logIgnoredError";
import type { ReaderPageInfo } from "./foliate-types";
import {
  averageSecondsPerFraction,
  derivePaceStep,
  minutesLeft,
  pushPaceSample,
  type PacePosition,
  type PaceSample,
  type PaceSnapshot,
} from "./reading-pace";
import {
  nextProgressReadoutMode,
  defaultProgressReadoutMode,
  pagesLeftInSection,
  parseProgressReadoutMode,
  progressReadoutSettingKey,
  type ProgressReadoutMode,
} from "./progress-readout";

interface ProgressReadoutOptions {
  bookId: string | undefined;
  /** Paginated-EPUB only, the same boundary the scrubber draws. */
  supportsScrubber: boolean;
  bookReady: boolean;
  pageInfo: ReaderPageInfo | null;
  /** Unrounded position, set on every relocate — what the pace is measured in. */
  pacePosition: PacePosition | null;
  progress: number;
  readerSettings: {
    showChapterProgress: boolean;
    showBookProgress: boolean;
    showPageNumbers: boolean;
  };
}

/**
 * P1.5's click-cycle progress readout, and the local reading-pace window the
 * time-left modes are computed from.
 *
 * The pace window is fed one snapshot per relocate; `derivePaceStep` keeps
 * only ordinary forward moves — page turns and scrolls alike, across section
 * boundaries too — and drops jumps, backward moves and idle gaps (see
 * `reading-pace.ts`). The readout says "calculating…" only until the first
 * few moves have been timed.
 */
export function useProgressReadout({
  bookId,
  supportsScrubber,
  bookReady,
  pageInfo,
  pacePosition,
  progress,
  readerSettings,
}: ProgressReadoutOptions) {
  const { t } = useTranslation();
  const [progressReadoutMode, setProgressReadoutMode] = useState<ProgressReadoutMode>("bookProgress");
  // Whether this book has a readout mode of its own yet. Until it does, the
  // global "progress display" toggles decide the starting mode — see
  // `defaultProgressReadoutMode`.
  const [progressReadoutSaved, setProgressReadoutSaved] = useState(false);
  const paceSnapshotRef = useRef<PaceSnapshot | null>(null);
  // The window is collected on every forward turn but only the two time-left
  // modes read it. Keeping it in a ref and copying it into state only while
  // one of those modes is showing spares the whole reader a second render on
  // every page turn in the default modes.
  const paceWindowRef = useRef<PaceSample[]>([]);
  const [paceWindow, setPaceWindow] = useState<PaceSample[]>([]);

  /** Called when the reader switches books, before the new one's rows arrive. */
  const resetProgressReadout = useCallback(() => {
    setProgressReadoutMode("bookProgress");
    setProgressReadoutSaved(false);
    paceSnapshotRef.current = null;
    paceWindowRef.current = [];
    setPaceWindow([]);
  }, []);

  /** Called with this book's stored setting rows once they have loaded. */
  const restoreProgressReadout = useCallback((bookSettings: Record<string, string>) => {
    const saved = bookSettings[progressReadoutSettingKey];
    setProgressReadoutSaved(saved !== undefined);
    setProgressReadoutMode(parseProgressReadoutMode(saved));
  }, []);

  // Persisted per book — the same one-row-per-key store as the TOC's saved UI
  // state, written immediately since a single click (unlike TOC scroll/expand
  // state) needs no debounce.
  // Takes the mode being displayed rather than reading state, because until
  // this book has a saved preference the displayed mode is the toggle-derived
  // default, not `progressReadoutMode`.
  const cycleProgressReadoutMode = useCallback((current: ProgressReadoutMode) => {
    if (!bookId) return;
    const next = nextProgressReadoutMode(current);
    setProgressReadoutMode(next);
    setProgressReadoutSaved(true);
    invoke("set_book_settings_bulk", {
      bookId,
      settings: { [progressReadoutSettingKey]: next },
    }).catch((error: unknown) => {
      logIgnoredError("reader.progress-readout-mode-save", error);
    });
  }, [bookId]);

  // The global progress-display toggles keep authority over the click-cycle:
  // with all three off, a book that has never had its readout clicked starts
  // hidden instead of showing the page number.
  const effectiveProgressReadoutMode = progressReadoutSaved
    ? progressReadoutMode
    : defaultProgressReadoutMode(readerSettings);
  const showsPace = effectiveProgressReadoutMode === "chapterTime"
    || effectiveProgressReadoutMode === "bookTime";
  const showsPaceRef = useRef(showsPace);
  // Declared before the sampling effect so a commit that switches into a
  // time-left mode and turns a page sees the new mode first.
  useEffect(() => {
    showsPaceRef.current = showsPace;
    if (showsPace) setPaceWindow(paceWindowRef.current);
  }, [showsPace]);

  useEffect(() => {
    if (!supportsScrubber || !bookReady || !pacePosition) return;
    const next: PaceSnapshot = {
      fraction: pacePosition.fraction,
      screen: pacePosition.screen,
      timestampMs: Date.now(),
    };
    const step = derivePaceStep(paceSnapshotRef.current, next);
    if (step.kind === "wait") return;
    paceSnapshotRef.current = next;
    if (step.kind === "reset") return;
    paceWindowRef.current = pushPaceSample(paceWindowRef.current, step.sample);
    if (showsPaceRef.current) setPaceWindow(paceWindowRef.current);
  }, [supportsScrubber, bookReady, pacePosition]);

  // `null` means "render nothing" (hidden mode); every other mode always
  // renders *something* — a number once there are enough pace samples,
  // "calculating…" otherwise, never a wrong number. A plain computation (not
  // `useMemo`) — cheap enough not to need it, and it sidesteps the React
  // Compiler's manual-memoization check, which otherwise flags the
  // nested-conditional `pageInfo` property reads below as narrower than the
  // whole-object dependency a hand-written deps array would declare.
  const progressReadoutText = (() => {
    if (effectiveProgressReadoutMode === "hidden") return null;
    if (effectiveProgressReadoutMode === "bookProgress") {
      // The resting readout answers both questions a reader glances down for:
      // how far into the book, and how much of this chapter is left. On the
      // chapter's last page there is nothing left to count.
      const pagesLeft = pagesLeftInSection(pageInfo);
      return pagesLeft > 0
        ? t("reader.progressReadout.bookAndChapterLeft", { progress, count: pagesLeft })
        : t("reader.bookProgress", { progress });
    }
    if (effectiveProgressReadoutMode === "page") {
      if (!pageInfo) return t("reader.bookProgress", { progress });
      // `pageInfo` counts pages within a Foliate section, which need not match
      // the book's chapter boundaries.
      return pageInfo.visibleEnd && pageInfo.visibleEnd > pageInfo.current
        ? t("reader.chapterPageRangeOf", { current: pageInfo.current, end: pageInfo.visibleEnd, total: pageInfo.total })
        : t("reader.chapterPageOf", { current: pageInfo.current, total: pageInfo.total });
    }
    // Both time-left modes read the same pace: seconds per whole-book
    // fraction, applied to what is left of the section or of the book.
    const secondsPerFraction = averageSecondsPerFraction(paceWindow);
    if (effectiveProgressReadoutMode === "chapterTime") {
      const minutes = pacePosition
        ? minutesLeft(secondsPerFraction, pacePosition.sectionEnd - pacePosition.fraction)
        : null;
      return minutes === null
        ? t("reader.progressReadout.calculating")
        : t("reader.progressReadout.chapterMinutesLeft", { minutes });
    }
    // bookTime — whole-book percentage plus estimated time left.
    const minutes = minutesLeft(
      secondsPerFraction,
      1 - (pacePosition?.fraction ?? progress / 100),
    );
    const percentText = t("reader.bookProgress", { progress });
    return minutes === null
      ? `${percentText} · ${t("reader.progressReadout.calculating")}`
      : `${percentText} · ${t("reader.progressReadout.minutesLeft", { minutes })}`;
  })();

  return {
    effectiveProgressReadoutMode,
    progressReadoutText,
    cycleProgressReadoutMode,
    resetProgressReadout,
    restoreProgressReadout,
  };
}
