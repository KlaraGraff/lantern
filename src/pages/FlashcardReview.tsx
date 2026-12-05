/**
 * 翻卡独立页：从 DictionaryContent 的弹窗复习会话拆出（拍板：弹窗退役，
 * 词表行「复习」、标题行「翻卡」入口与堆卡入口都改为跳转本页）。
 * 样张：docs/impls/archive/cijuan-merge-mockup.html §A3 — "只换容器，不换逻辑"：
 * 出处行、挖空句、发音、看句子中文、显示答案、四档评分、进度条、合并条目
 * 提示、完成态，全部照搬原弹窗实现，只是外层从 520px 弹层换成整页。
 *
 * 三种入口：
 * - 直接跳转（标题行「翻卡」按钮）：复习当前到期词。
 * - `?word=<mergeKey>`（词表行「复习」按钮）：该词排在队首，其余到期词
 *   跟在后面 —— 对应原 openReview(entry) 的排序。
 * - `?pile=<pileKey>`（回顾板堆卡，范围新增）：只翻这一堆的词，不看是否
 *   到期 —— 堆本身就是行为触发的理由，不是到期状态。页头标题带上堆名。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import { ArrowLeft, BookOpen, CheckCircle2, Eye, RotateCcw } from "../components/icons.ts";

import Button from "../components/ui/Button";
import PronounceButton from "../components/speech/PronounceButton";
import { useSettings } from "../hooks/useSettings";
import { useIsNarrow } from "../hooks/useIsNarrow";
import { useEdgeSwipeBack } from "../hooks/useEdgeSwipeBack";
import type { DictionaryWord } from "../hooks/useDictionary";
import { dueMergedEntries, hasQuizSource, mergeVocabWords, type MergedVocabEntry } from "../components/vocab/merge";
import {
  contextualReviewAnswer,
  contextualReviewCloze,
  contextualReviewProgress,
  contextualReviewSource,
  contextualSentenceMeaning,
} from "../components/vocab/contextual-review";
import { vocabSourceText } from "../components/vocab/source-label";
import { pileKey, type ReviewPile, type ReviewPileKind } from "../components/review/review-piles";
import { notifyReaders } from "../utils/notifyReaders";
import { reviewKeyAction } from "./flashcards/review-keyboard";
import { isCoarsePointer } from "../hooks/useCoarsePointer";
import { RAIL_LESS_TOP_ROW, TOP_INSET } from "../utils/top-inset";
import { platform } from "../services/platform";

type Rating = "again" | "hard" | "good" | "easy";

/**
 * The page moves focus onto 「显示答案」 and then the first rating so Space and
 * Enter work from the start. Left unstyled, that programmatic focus drew the
 * engine's default ring — a hard black outline round the button, on the Mac
 * too. Keyboard focus stays visible, just in the app's own soft amber ring.
 */
const REVIEW_FOCUS_RING = "outline-none focus-visible:ring-2 focus-visible:ring-accent/40 focus-visible:ring-offset-2 focus-visible:ring-offset-bg-page";

/** One key cap plus what it does, for the review card's shortcut footer. */
function ReviewShortcut({ cap, label }: { cap: string; label: string }) {
  return (
    <span className="flex items-center gap-1.5">
      <kbd className="grid h-[18px] min-w-[18px] place-items-center rounded border border-border border-b-2 bg-bg-muted px-1 font-sans text-micro leading-none text-text-secondary">{cap}</kbd>
      {label}
    </span>
  );
}

/**
 * A short label for the page header suffix ("翻卡复习 · 《书名》"). Deliberately
 * not `pileTitleKey` — that returns a full descriptive sentence, not a short
 * label. Kinds with nothing book/chapter-shaped to show (promoted, long unseen)
 * get no suffix at all rather than a repeated generic word.
 */
function pileShortLabel(kind: ReviewPileKind): string | null {
  switch (kind.kind) {
    case "repeat_lookups_in_book":
      return kind.book_title;
    case "recent_chapter_lookups":
      return kind.chapter;
    default:
      return null;
  }
}

export default function FlashcardReview() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const pileParam = searchParams.get("pile");
  const wordParam = searchParams.get("word");

  const [now] = useState(() => Date.now());
  const [words, setWords] = useState<DictionaryWord[] | null>(null);
  const [piles, setPiles] = useState<ReviewPile[] | null>(null);
  // A failed load must not read as an empty queue, which is the "done" screen.
  const [loadFailed, setLoadFailed] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const { settings, loading: settingsLoading } = useSettings();

  useEffect(() => {
    let cancelled = false;
    invoke<DictionaryWord[]>("list_all_vocab_words")
      .then((result) => {
        if (!cancelled) setWords(result.filter((word) => word.list_status === "confirmed"));
      })
      .catch((err) => {
        console.error("Failed to load vocab words:", err);
        if (!cancelled) setLoadFailed(true);
      });
    return () => { cancelled = true; };
  }, [loadAttempt]);

  useEffect(() => {
    if (!pileParam) {
      setPiles([]);
      return;
    }
    let cancelled = false;
    invoke<ReviewPile[]>("list_review_piles")
      .then((result) => { if (!cancelled) setPiles(result); })
      .catch((err) => {
        console.error("Failed to load review piles:", err);
        if (!cancelled) setLoadFailed(true);
      });
    return () => { cancelled = true; };
  }, [pileParam, loadAttempt]);

  const primaryOverrides = useMemo<Record<string, string>>(() => {
    const raw = settings.vocab_primary_definition;
    if (!raw) return {};
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
      return Object.fromEntries(
        Object.entries(parsed as Record<string, unknown>)
          .filter(([, value]) => typeof value === "string") as Array<[string, string]>,
      );
    } catch {
      return {};
    }
  }, [settings.vocab_primary_definition]);

  const dataReady = words !== null && piles !== null && !settingsLoading;
  const allEntries = useMemo(() => (words ? mergeVocabWords(words, primaryOverrides) : []), [words, primaryOverrides]);
  const dueEntries = useMemo(() => dueMergedEntries(allEntries, now), [allEntries, now]);
  const matchedPile = useMemo(() => {
    if (!pileParam || !piles) return null;
    return piles.find((pile) => pileKey(pile) === pileParam) ?? null;
  }, [pileParam, piles]);
  const pileSuffix = matchedPile ? pileShortLabel(matchedPile.kind) : null;

  // Built once, from whichever source the URL named, and frozen from then on:
  // rating a card changes its schedule, which must not reshuffle or shrink the
  // round already in progress. Re-fires harmlessly if deps change before the
  // guard trips, but never again after.
  const [queue, setQueue] = useState<MergedVocabEntry[] | null>(null);
  const initializedRef = useRef(false);
  useEffect(() => {
    if (initializedRef.current || !dataReady) return;
    initializedRef.current = true;

    if (pileParam) {
      if (!matchedPile) {
        setQueue([]);
        return;
      }
      const byRowId = new Map<string, MergedVocabEntry>();
      for (const entry of allEntries) {
        for (const row of entry.rows) byRowId.set(row.id, entry);
      }
      const seen = new Set<string>();
      const built: MergedVocabEntry[] = [];
      for (const id of matchedPile.word_ids) {
        const entry = byRowId.get(id);
        if (entry && !seen.has(entry.key)) {
          seen.add(entry.key);
          built.push(entry);
        }
      }
      setQueue(built);
      return;
    }

    if (wordParam) {
      const target = allEntries.find((entry) => entry.key === wordParam);
      if (target) {
        setQueue([target, ...dueEntries.filter((entry) => entry.key !== target.key)]);
        return;
      }
    }

    setQueue(dueEntries);
  }, [dataReady, pileParam, wordParam, matchedPile, allEntries, dueEntries]);

  const [reviewIndex, setReviewIndex] = useState(0);
  const [reviewAnswerVisible, setReviewAnswerVisible] = useState(false);
  const [reviewMeaningVisible, setReviewMeaningVisible] = useState(false);
  const [reviewComplete, setReviewComplete] = useState(false);
  const [reviewSubmitting, setReviewSubmitting] = useState(false);
  const [reviewError, setReviewError] = useState(false);
  const [reviewContextIndex, setReviewContextIndex] = useState(0);
  const [reviewContextPickerOpen, setReviewContextPickerOpen] = useState(false);

  const mainRef = useRef<HTMLElement | null>(null);
  const reviewRevealRef = useRef<HTMLButtonElement | null>(null);
  const reviewPronounceRef = useRef<HTMLSpanElement | null>(null);
  const reviewSubmittingRef = useRef(false);

  // An immediately-empty queue (stale pile link, or nothing due) reads as the
  // same "done" screen a finished round does — no separate empty state to
  // design or word for.
  const done = reviewComplete || queue?.length === 0;
  const reviewing = queue && !done ? (queue[reviewIndex] ?? null) : null;

  const reviewContexts = useMemo(
    () => (reviewing ? reviewing.rows.filter((row) => (row.context_sentence?.trim() ?? "") !== "") : []),
    [reviewing],
  );
  const reviewRow = reviewContexts[reviewContextIndex] ?? reviewing?.representative ?? null;
  const reviewCloze = useMemo(() => (reviewRow ? contextualReviewCloze(reviewRow.context_sentence, reviewRow.word) : null), [reviewRow]);
  const reviewAnswer = useMemo(() => (reviewRow ? contextualReviewAnswer(reviewRow.context_sentence, reviewRow.word) : null), [reviewRow]);
  const reviewMeaning = useMemo(() => (reviewRow ? contextualSentenceMeaning(reviewRow.context_explanation) : null), [reviewRow]);
  const reviewProgress = useMemo(() => contextualReviewProgress(reviewIndex, queue?.length ?? 0), [reviewIndex, queue]);
  const reviewSource = useMemo(
    // 词卷收藏的词没有书名，出处印「词卷 · 卷名」而不是「未知书籍」。
    () => (reviewRow ? contextualReviewSource(vocabSourceText(reviewRow, t), reviewRow.chapter, t("common.unknownBook")) : null),
    [reviewRow, t],
  );

  const goBack = useCallback(() => {
    if (reviewSubmittingRef.current) return;
    navigate(-1);
  }, [navigate]);

  // 左滑返回 = 页头返回按钮的触屏拼法；goBack 自带「评分提交中不退出」的闸。
  const isNarrow = useIsNarrow();
  const { ref: swipeBackRef, pointerHandlers: swipeBackHandlers } = useEdgeSwipeBack<HTMLElement>({
    enabled: isNarrow,
    onBack: goBack,
  });

  const recordReview = useCallback(async (id: string, rating: Rating) => {
    const reviewed = await invoke<DictionaryWord>("record_vocab_review", { id, rating });
    notifyReaders("vocab-changed", { bookId: reviewed.book_id, cfi: reviewed.cfi, word: reviewed.word });
    return reviewed;
  }, []);

  const completeReview = useCallback(async (rating: Rating) => {
    if (!reviewing || !queue || reviewSubmittingRef.current) return;
    reviewSubmittingRef.current = true;
    setReviewSubmitting(true);
    setReviewError(false);
    try {
      // One rating for the word. The backend writes the resulting schedule
      // through to the word's other records.
      await recordReview(reviewing.representative.id, rating);
      const nextIndex = reviewIndex + 1;
      if (nextIndex < queue.length) setReviewIndex(nextIndex);
      else setReviewComplete(true);
    } catch {
      setReviewError(true);
    } finally {
      reviewSubmittingRef.current = false;
      setReviewSubmitting(false);
    }
  }, [reviewing, queue, reviewIndex, recordReview]);

  // "只看，不测": the genuine exit from being quizzed. It reveals the
  // definition (if not already visible) and moves on — never recordReview,
  // never an FSRS rating, not even a disguised "again". Available the whole
  // time the card is up, same as the rating buttons.
  const justLook = useCallback(() => {
    if (!reviewing || !queue) return;
    if (!reviewAnswerVisible) {
      setReviewAnswerVisible(true);
      return;
    }
    const nextIndex = reviewIndex + 1;
    if (nextIndex < queue.length) setReviewIndex(nextIndex);
    else setReviewComplete(true);
  }, [reviewing, queue, reviewAnswerVisible, reviewIndex]);

  // "获取提示" is one action with two possible carriers: the saved sentence
  // meaning when the row has one, otherwise the pronunciation, which every
  // card can offer. Keeping the fallback means the advertised shortcut always
  // does something. Clicking the rendered pronounce button (rather than
  // calling the speech hook here) keeps the button's own playback state and
  // the keyboard path identical.
  const revealReviewHint = useCallback(() => {
    // The meaning box only exists on the contextual card, so a word-first
    // fallback row with a saved explanation still gets the audio hint rather
    // than a toggle nothing renders.
    if (reviewCloze && reviewMeaning) {
      setReviewMeaningVisible((visible) => !visible);
      return;
    }
    reviewPronounceRef.current?.querySelector("button")?.click();
  }, [reviewCloze, reviewMeaning]);

  useEffect(() => {
    setReviewAnswerVisible(false);
    setReviewMeaningVisible(false);
    setReviewError(false);
    setReviewContextIndex(0);
    setReviewContextPickerOpen(false);
    // No keyboard under a finger, so nothing to pre-focus for.
    if (isCoarsePointer()) return;
    const frame = window.requestAnimationFrame(() => (reviewing ? reviewRevealRef.current?.focus() : mainRef.current?.focus()));
    return () => window.cancelAnimationFrame(frame);
  }, [reviewComplete, reviewing]);

  useEffect(() => {
    if (!reviewing && !done) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      // A dialog over the page (Settings via ⌘,) owns its own keys.
      if (target?.closest('[aria-modal="true"]')) return;
      // The advertised shortcuts are decided in `reviewKeyAction`, which puts
      // the keys that do nothing native on a button ahead of the
      // "focus is on a control" guard: the reveal button and the rating
      // buttons hold focus by default, so anything deferred behind that guard
      // would be dead exactly where the reader starts.
      const action = reviewKeyAction(event, {
        reviewing: reviewing !== null,
        answerVisible: reviewAnswerVisible,
        submitting: reviewSubmitting,
        onControl: Boolean(target?.closest("button, input, select, textarea, [contenteditable='true']")),
        onTextEntry: Boolean(target?.closest("input, select, textarea, [contenteditable='true']")),
      });
      if (!action) return;
      event.preventDefault();
      if (action.kind === "back") goBack();
      else if (action.kind === "hint") revealReviewHint();
      else if (action.kind === "reveal") setReviewAnswerVisible(true);
      else void completeReview(action.rating);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [reviewing, done, reviewAnswerVisible, reviewSubmitting, goBack, completeReview, revealReviewHint]);

  useEffect(() => {
    if (!reviewing || !reviewAnswerVisible || isCoarsePointer()) return;
    const frame = window.requestAnimationFrame(() => mainRef.current?.querySelector<HTMLButtonElement>("[data-review-rating]")?.focus());
    return () => window.cancelAnimationFrame(frame);
  }, [reviewAnswerVisible, reviewing]);

  return (
    <main
      ref={(node) => {
        mainRef.current = node;
        swipeBackRef(node);
      }}
      tabIndex={-1}
      className="flex h-screen flex-col bg-bg-page text-text-primary outline-none"
      {...swipeBackHandlers}
    >
      {isNarrow ? (
        <header className={`sticky top-0 z-10 flex min-h-[52px] shrink-0 items-center gap-3 border-b border-border bg-bg-surface/95 px-4 backdrop-blur ${TOP_INSET}`}>
          <button
            type="button"
            onClick={goBack}
            className="flex h-9 shrink-0 items-center gap-1.5 rounded-full px-2 text-body text-text-secondary hover:bg-bg-input hover:text-text-primary cursor-pointer"
          >
            <ArrowLeft size={16} aria-hidden="true" />
            {t("common.back")}
          </button>
          <h1 className="flex-1 min-w-0 truncate text-center text-subhead font-semibold text-text-primary">
            {t("flashcards.title")}
            {pileSuffix && <span className="font-normal text-text-muted"> · {pileSuffix}</span>}
          </h1>
          <span className="w-12 shrink-0 text-right text-caption tabular-nums text-text-muted">
            {!done && queue ? `${reviewProgress.position} / ${reviewProgress.total}` : ""}
          </span>
        </header>
      ) : (
        <header className={`relative z-10 flex shrink-0 items-center gap-3 ${RAIL_LESS_TOP_ROW}`}>
          {platform.hasTitleBarInset && <div data-tauri-drag-region className="absolute inset-x-0 top-0 h-titlebar" />}
          <div className="toolbar-group relative">
            <Button variant="ghost" size="toolbar" className="text-text-secondary" onClick={goBack}>
              <ArrowLeft size={15} aria-hidden="true" />
              {t("common.back")}
            </Button>
          </div>
          <h1 className="flex-1 min-w-0 truncate text-center text-subhead font-semibold text-text-primary">
            {t("flashcards.title")}
            {pileSuffix && <span className="font-normal text-text-muted"> · {pileSuffix}</span>}
          </h1>
          <span className="w-12 shrink-0 text-right text-caption tabular-nums text-text-muted">
            {!done && queue ? `${reviewProgress.position} / ${reviewProgress.total}` : ""}
          </span>
        </header>
      )}
      <div
        // design-exempt: a value (the card's place in the review), not a wait
        role="progressbar"
        aria-hidden={done || !reviewing}
        aria-valuemin={1}
        aria-valuemax={reviewProgress.total}
        aria-valuenow={reviewProgress.position}
        aria-valuetext={t("vocab.reviewProgressLabel", { position: reviewProgress.position, total: reviewProgress.total })}
        className="h-[2px] w-full shrink-0 overflow-hidden bg-bg-muted"
      >
        <div className="h-full bg-accent transition-[width] duration-200 motion-reduce:transition-none" style={{ width: `${reviewProgress.ratio * 100}%` }} />
      </div>

      {/* pb carries the home indicator's inset — the last card's controls
          would otherwise end up underneath it. */}
      <div className="flex-1 overflow-y-auto px-4 pt-8 pb-[calc(var(--spacing-safe-bottom)+2rem)]">
        {loadFailed ? (
          <div role="alert" className="mx-auto max-w-[520px] py-10 text-center">
            <p className="text-body text-text-secondary">{t("vocab.reviewLoadFailed")}</p>
            <Button
              className="mt-6"
              variant="primary"
              size="md"
              onClick={() => { setLoadFailed(false); setLoadAttempt((attempt) => attempt + 1); }}
            >
              {t("common.retry")}
            </Button>
          </div>
        ) : queue === null ? null : done ? (
          <div className="mx-auto max-w-[520px] py-10 text-center">
            <CheckCircle2 size={34} className="mx-auto text-accent-text" />
            <h2 className="mt-3 text-subhead font-semibold text-text-primary">{t("vocab.reviewComplete")}</h2>
            <p className="mt-2 text-body text-text-secondary">{t("vocab.reviewCompleteSub")}</p>
            <Button className="mt-6" variant="primary" size="md" onClick={goBack}>{t("common.back")}</Button>
          </div>
        ) : reviewing && (
          // On a phone the card fills the screen and its main action sits at
          // the bottom, where the thumb already is.
          <div className="mx-auto w-full max-w-[520px] touch:flex touch:min-h-full touch:flex-col">
            {reviewing.books.length > 1 && (
              <p className="mb-3 flex items-start gap-1.5 rounded-md bg-accent-bg px-3 py-2 text-caption leading-4 text-accent-text">
                <RotateCcw size={12} className="mt-px shrink-0" />
                {t(hasQuizSource(reviewing.books) ? "vocab.review.mergedBannerMixed" : "vocab.review.mergedBanner", { count: reviewing.books.length })}
              </p>
            )}
            {!reviewAnswerVisible ? (
              <div className="flex min-h-[300px] flex-col text-center touch:flex-1">
                <p className="flex items-center justify-center gap-1.5 text-caption text-text-muted">
                  <BookOpen size={12} className="shrink-0" />
                  {reviewContexts.length > 1 && <span className="shrink-0">{t("vocab.review.contextFrom")}</span>}
                  <span className="max-w-[220px] truncate">{reviewSource?.bookTitle}</span>
                  {reviewSource?.chapter && <>
                    <span aria-hidden="true" className="text-text-muted/60">·</span>
                    <span className="max-w-[180px] truncate">{reviewSource.chapter}</span>
                  </>}
                  {reviewContexts.length > 1 && (
                    <button
                      type="button"
                      aria-expanded={reviewContextPickerOpen}
                      onClick={() => setReviewContextPickerOpen((open) => !open)}
                      className="flex h-6 shrink-0 items-center gap-1 rounded-md border border-border px-1.5 text-caption text-text-secondary hover:border-accent hover:bg-accent-bg hover:text-accent-text cursor-pointer"
                    >
                      <RotateCcw size={11} />
                      {t("vocab.review.swapContext")}
                    </button>
                  )}
                </p>
                {reviewContextPickerOpen && reviewContexts.length > 1 && (
                  <div className="mx-auto mt-3 flex w-full max-w-md flex-col gap-1.5 rounded-md border border-border-light bg-bg-muted p-2 text-left">
                    <p className="text-micro font-semibold uppercase tracking-[0.4px] text-text-muted">
                      {t("vocab.review.otherContexts", { count: reviewContexts.length - 1 })}
                    </p>
                    {reviewContexts.map((row, index) => (
                      <button
                        key={row.id}
                        type="button"
                        aria-pressed={index === reviewContextIndex}
                        onClick={() => { setReviewContextIndex(index); setReviewContextPickerOpen(false); }}
                        className={`rounded-md border px-2 py-1.5 text-left cursor-pointer ${
                          index === reviewContextIndex
                            ? "border-accent bg-accent-bg"
                            : "border-border bg-bg-surface hover:border-accent"
                        }`}
                      >
                        <span className="block text-caption text-text-muted">
                          {vocabSourceText(row, t)}
                          {row.chapter ? ` · ${row.chapter}` : ""}
                        </span>
                        <span className="mt-0.5 block font-serif text-caption leading-[1.6] text-text-secondary line-clamp-2">
                          {row.context_sentence}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
                {reviewCloze ? <>
                  <p className="mt-4 text-caption text-text-muted">{t("vocab.contextReviewPrompt")}</p>
                  <p className="mt-3 font-serif text-headline leading-9 text-text-primary">
                    {reviewCloze.segments.map((segment, index) => segment.hidden
                      ? <span key={index} aria-label={t("vocab.hiddenWord")} className="mx-1 inline-block w-28 border-b-2 border-accent align-baseline" />
                      : <span key={index}>{segment.text}</span>)}
                  </p>
                  <div className="mt-5 flex justify-center gap-2">
                    <span ref={reviewPronounceRef} className="inline-flex"><PronounceButton text={reviewing.word} size="md" /></span>
                    {reviewMeaning && <button type="button" data-haptic="light" onClick={() => setReviewMeaningVisible((visible) => !visible)} className="h-7 touch:h-11 touch:px-3 rounded-full border border-border px-2 text-caption text-text-secondary hover:border-accent hover:bg-accent-bg hover:text-accent-text">{t(reviewMeaningVisible ? "vocab.hideSentenceMeaning" : "vocab.showSentenceMeaning")}</button>}
                  </div>
                  {reviewMeaningVisible && <p className="mx-auto mt-3 max-w-md rounded-md bg-accent-bg px-3 py-2 text-body leading-5 text-text-secondary">{reviewMeaning}</p>}
                </> : <>
                  <div className="mt-12 flex items-center justify-center gap-2">
                    <p className="text-display font-semibold text-text-primary">{reviewing.word}</p>
                    <span ref={reviewPronounceRef} className="inline-flex"><PronounceButton text={reviewing.word} size="md" /></span>
                  </div>
                  <p className="mt-3 text-caption text-text-muted">{t("vocab.reviewNoContext")}</p>
                </>}
                <Button ref={reviewRevealRef} data-haptic="medium" className={`mt-auto w-full justify-center ${REVIEW_FOCUS_RING}`} variant="primary" size="lg" onClick={() => setReviewAnswerVisible(true)}>{t("vocab.showAnswer")}</Button>
              </div>
            ) : (
              <div className="touch:flex touch:flex-1 touch:flex-col">
                <div className="flex items-center justify-center gap-2">
                  <p className="text-headline font-semibold text-text-primary">{reviewing.word}</p>
                  <PronounceButton text={reviewing.word} size="md" />
                </div>
                {!reviewCloze && <p className="mt-3 rounded-md bg-bg-muted px-3 py-2 text-center text-caption text-text-muted">{t("vocab.reviewNoContext")}</p>}
                {reviewAnswer && <p className="mt-4 text-center font-serif text-subhead leading-7 text-text-secondary">{reviewAnswer.before}<mark className="rounded bg-accent-bg px-0.5 font-semibold text-accent-text">{reviewAnswer.answer}</mark>{reviewAnswer.after}</p>}
                <div className="mt-4 rounded-md bg-bg-muted p-3">
                  <p className="text-callout leading-6 text-text-secondary whitespace-pre-line">{reviewing.primary.definition}</p>
                  {reviewMeaning && <p className="mt-3 border-t border-border pt-3 text-body leading-5 text-text-muted">{reviewMeaning}</p>}
                </div>
                {reviewError && <p role="alert" className="mt-4 text-center text-caption text-danger-text">{t("vocab.reviewSaveFailed")}</p>}
                <div className="mt-5 grid grid-cols-4 gap-2 touch:mt-auto touch:pt-6" aria-busy={reviewSubmitting}>
                  {(["again", "hard", "good", "easy"] as const).map((rating, index) => (
                    <button key={rating} data-review-rating data-haptic="medium" type="button" disabled={reviewSubmitting} onClick={() => void completeReview(rating)} className={`h-10 touch:h-12 touch:text-body rounded-full ${REVIEW_FOCUS_RING} border border-border bg-bg-surface text-caption font-medium text-text-secondary hover:border-accent hover:bg-accent-bg hover:text-accent-text disabled:cursor-wait disabled:opacity-50 cursor-pointer`}>
                      {t(`vocab.rating.${rating}`)} <span className="text-text-muted touch:hidden">{index + 1}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
            <div className="mt-4 flex items-center gap-2 border-t border-border-light pt-3.5">
              <button
                type="button"
                data-haptic="light"
                onClick={justLook}
                className="inline-flex h-9 touch:h-11 items-center gap-1.5 rounded-full px-1 text-body font-medium text-text-muted hover:text-accent-text cursor-pointer"
              >
                <Eye size={14} />
                {t("vocab.reviewJustLook")}
              </button>
            </div>
            {/* Key caps mean nothing without a keyboard. */}
            <div role="group" aria-label={t("vocab.reviewShortcuts")} className="mt-5 touch:hidden flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t border-border pt-3 text-caption text-text-muted">
              <span className="flex flex-wrap items-center gap-x-3 gap-y-2">
                {!reviewAnswerVisible ? <>
                  <ReviewShortcut cap="Space" label={t("vocab.showAnswer")} />
                  <ReviewShortcut cap="H" label={t("vocab.reviewHint")} />
                </> : (["again", "hard", "good", "easy"] as const).map((rating, index) => (
                  <ReviewShortcut key={rating} cap={String(index + 1)} label={t(`vocab.rating.${rating}`)} />
                ))}
              </span>
              <ReviewShortcut cap="Esc" label={t("common.back")} />
            </div>
          </div>
        )}
      </div>
    </main>
  );
}
