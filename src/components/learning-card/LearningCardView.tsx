import { useEffect, useId, useRef, useState } from "react";
import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { WebviewWindow } from "@tauri-apps/api/webviewWindow";
import {
  AlertCircle,
  ChevronDown,
  ChevronRight,
  GripHorizontal,
  History,
  RotateCw,
  Settings,
  AiMark,
  X,
} from "../icons.ts";
import { useTranslation } from "react-i18next";
import { platform } from "../../services/platform";
import { usePanelTextSelection, type PanelSelectionSource } from "../../hooks/usePanelTextSelection";
import { isAiRetryableError, isAiSettingsError, type AiErrorCode } from "../../utils/aiError";
import {
  getLearningCardTargetWidth,
  getResponsiveLearningCardWidth,
} from "./config";
import LearningCardActions from "./LearningCardActions";
import LearningCardModules from "./LearningCardModules";
import LearningCardNotes from "./LearningCardNotes";
import PronounceButton from "../speech/PronounceButton";
import { receiptParts, type LearningCardReceipt } from "./receipt";
import type {
  CardDesignConfigV1,
  LearningCardActionId,
  LearningCardActionState,
  LearningCardNote,
  LearningCardResult,
  WordMemoryHint,
} from "./types";
import Spinner from "../ui/Spinner";

interface LearningCardViewProps {
  result: LearningCardResult;
  config: CardDesignConfigV1;
  availableWidth?: number;
  maxHeight?: string | number;
  loading?: boolean;
  /** The model is reasoning and has not started its answer yet. */
  thinking?: boolean;
  /** What the model has thought so far, streamed as it arrives. */
  reasoning?: string;
  error?: string | null;
  /**
   * The `error` arrived after modules had already streamed in. Those modules
   * are shown as usual and the failure becomes a strip under them — an answer
   * that broke in its last section is not a reason to blank the eight sections
   * before it.
   */
  partial?: boolean;
  /** Present when `error` came from the AI route, so the card can route out of it. */
  aiErrorCode?: AiErrorCode | null;
  presentationMode?: boolean;
  /**
   * Drawn inside `BottomSheet` on coarse pointer: the sheet already
   * supplies the rounded top corners, the border-less scrim and the shadow,
   * so the card fills it edge to edge instead of floating inside as a second
   * bordered box.
   */
  sheetPresentation?: boolean;
  notes?: LearningCardNote[];
  noteEditorOpen?: boolean;
  noteDraft?: string;
  noteSaving?: boolean;
  actionStates?: Partial<Record<LearningCardActionId, LearningCardActionState>>;
  onAction?: (action: LearningCardActionId) => void;
  onClose?: () => void;
  onDragPointerDown?: (event: ReactPointerEvent<HTMLElement>) => void;
  onDragPointerMove?: (event: ReactPointerEvent<HTMLElement>) => void;
  onDragPointerEnd?: (event: ReactPointerEvent<HTMLElement>) => void;
  onRetry?: () => void;
  onRefresh?: () => void;
  onLookupWord?: (event: ReactMouseEvent<HTMLElement>) => void;
  onSelectText?: (source: PanelSelectionSource) => void;
  onNoteDraftChange?: (value: string) => void;
  onNoteSave?: () => void;
  onNoteCancel?: () => void;
  onNoteEdit?: (note: LearningCardNote) => void;
  onNoteDelete?: (note: LearningCardNote) => void;
  onViewAllNotes?: () => void;
  noteScope?: "book" | "global";
  highlightedModuleId?: string | null;
  animateModuleChanges?: boolean;
  onNoteScopeChange?: (scope: "book" | "global") => void;
  /** The reader's own record for this word, when it shaped the answer below. */
  memoryHint?: WordMemoryHint | null;
  /** What this answer was made from (design §12's receipt line); the reader's card only. */
  receipt?: LearningCardReceipt | null;
  /**
   * The model behind this card has been losing cards lately
   * (`formatMisses.ts`). Said under the failure, with a way to choose another
   * model and, when discussions go to a different one, `tryModel` to send this
   * card there once.
   */
  formatHint?: { tryModel: string | null } | null;
  onTryModel?: () => void;
}

/**
 * The AI settings, opened in the main window. `open_settings_on_main` already
 * targets the window labelled "main" and shows/focuses it from the Rust side.
 * Where the OS hands out one window per book (D-005 `hasWindow`), that is a
 * separate window from this reader and needs bringing forward from here too.
 * Where it does not, this card's own window IS "main" — there is nowhere else
 * for focus to go, the same reasoning `notifyReaders.ts` uses for its second
 * half.
 */
async function openAiSettings(view?: "models") {
  await invoke("open_settings_on_main", view ? { section: "services", view } : { section: "services" });
  if (!platform.hasWindow) return;
  const main = await WebviewWindow.getByLabel("main");
  await main?.setFocus();
}

/**
 * One line, or nothing. Only states the card can actually back up: the prompt
 * carries the record's mastery and its earlier definition, so those are what
 * the reader is told about — never a bare visit count with nothing behind it.
 */
function memoryHintKey(hint: WordMemoryHint | null | undefined) {
  if (!hint) return null;
  if (hint.mastery === "mastered") {
    return hint.mastery_book_title
      ? { key: "learningCard.memory.masteredIn", values: { book: hint.mastery_book_title } }
      : { key: "learningCard.memory.mastered", values: {} };
  }
  if (hint.looked_up_times >= 2) {
    return { key: "learningCard.memory.repeat", values: { count: hint.looked_up_times } };
  }
  return null;
}

export default function LearningCardView({
  result,
  config,
  availableWidth,
  maxHeight = "75dvh",
  loading = false,
  thinking = false,
  reasoning = "",
  error = null,
  partial = false,
  aiErrorCode = null,
  presentationMode = false,
  sheetPresentation = false,
  notes,
  noteEditorOpen,
  noteDraft,
  noteSaving,
  actionStates,
  onAction,
  onClose,
  onDragPointerDown,
  onDragPointerMove,
  onDragPointerEnd,
  onRetry,
  onRefresh,
  onLookupWord,
  onSelectText,
  onNoteDraftChange,
  onNoteSave,
  onNoteCancel,
  onNoteEdit,
  onNoteDelete,
  onViewAllNotes,
  noteScope,
  highlightedModuleId,
  animateModuleChanges = false,
  onNoteScopeChange,
  memoryHint = null,
  receipt = null,
  formatHint = null,
  onTryModel,
}: LearningCardViewProps) {
  const { t } = useTranslation();
  const titleId = useId();
  const reasoningRef = useRef<HTMLDivElement>(null);
  const reasoningWasInProgress = useRef(false);
  const { rootRef: bodyRef, selectionProps } = usePanelTextSelection<HTMLDivElement>(onSelectText);
  const [reasoningExpanded, setReasoningExpanded] = useState<boolean | null>(null);
  const reasoningOpen = reasoningExpanded ?? thinking;
  const hasReasoning = Boolean(reasoning.trim());
  const showReasoning = thinking || hasReasoning;

  // The answer taking over is an explicit transition, so it wins over any
  // temporary expansion choice made while reasoning was still streaming.
  useEffect(() => {
    if (!reasoningWasInProgress.current && thinking) {
      setReasoningExpanded(null);
    } else if (reasoningWasInProgress.current && !thinking) {
      setReasoningExpanded(false);
    }
    reasoningWasInProgress.current = thinking;
  }, [thinking]);

  // Thinking is worth watching only at the end where it is still being written.
  useEffect(() => {
    if (!thinking || !reasoningOpen) return;
    const element = reasoningRef.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [reasoning, reasoningOpen, thinking]);

  const card = config.cards[result.kind];
  const width = availableWidth === undefined
    ? getLearningCardTargetWidth(result.kind, card)
    : getResponsiveLearningCardWidth(result.kind, card, availableWidth);
  const title = result.kind === "word"
    ? result.sourceText
    : t(`learningCard.title.${result.kind}`);
  const memoryLine = memoryHintKey(memoryHint);
  const receiptLineParts = receipt && !(error && !partial) ? receiptParts(receipt, result.kind) : null;
  const receiptLine = receiptLineParts
    ? [receiptLineParts.model, receiptLineParts.keys.map((key) => t(key)).join("")].filter(Boolean).join(" · ")
    : null;

  return (
    <div
      role={presentationMode ? "region" : "dialog"}
      aria-modal={presentationMode ? undefined : true}
      aria-labelledby={titleId}
      className={`flex min-h-0 max-w-full flex-col overflow-hidden bg-bg-surface ${
        sheetPresentation ? "w-full" : "rounded-[var(--radius-card)] border border-border/80 shadow-context"
      }`}
      style={sheetPresentation ? { maxHeight } : { width: `${width}px`, maxHeight }}
    >
      <header
        onPointerDown={(event) => {
          if ((event.target as Element).closest("button,input,textarea,select,a")) return;
          onDragPointerDown?.(event);
        }}
        onPointerMove={onDragPointerMove}
        onPointerUp={onDragPointerEnd}
        onPointerCancel={onDragPointerEnd}
        className={`flex min-h-11 shrink-0 items-center gap-2 border-b border-border/60 bg-accent-bg px-4 py-2.5 ${
          onDragPointerDown ? "touch-none cursor-grab select-none active:cursor-grabbing" : ""
        }`}
      >
        <AiMark size={15} className="shrink-0 text-accent-text" aria-hidden="true" />
        <h2 id={titleId} className="min-w-0 flex-1 break-words text-body font-semibold leading-5 text-accent-text">
          {title}
        </h2>
        <PronounceButton text={result.sourceText} kind={result.kind} />
        {loading && <Spinner size="md" className="text-accent-text" />}
        {onRefresh && !loading && !error && (
          <button
            type="button"
            onClick={onRefresh}
            title={t("learningCard.cachedRefresh")}
            aria-label={t("learningCard.cachedRefresh")}
            className="flex size-7 touch:size-11 shrink-0 items-center justify-center rounded-full text-text-muted hover:bg-bg-surface/70"
          >
            <RotateCw size={13} />
          </button>
        )}
        {onDragPointerDown && (
          <GripHorizontal size={15} className="shrink-0 text-text-muted" aria-hidden="true" />
        )}
        {onClose && (
          <button
            type="button"
            onClick={onClose}
            title={t("common.close")}
            aria-label={t("common.close")}
            className="flex size-7 touch:size-11 shrink-0 items-center justify-center rounded-full text-text-muted hover:bg-bg-surface/70"
          >
            <X size={14} />
          </button>
        )}
      </header>

      {receiptLine && (
        <p
          aria-label={t("learningCard.receipt.label")}
          className="flex shrink-0 items-start gap-1.5 border-b border-border/60 bg-bg-surface px-4 py-1.5 text-caption leading-4 text-text-muted"
        >
          <span aria-hidden="true" className="mt-[5px] size-1.5 shrink-0 rounded-full bg-accent" />
          <span className="min-w-0 break-words">{receiptLine}</span>
        </p>
      )}

      {memoryLine && !error && (
        <p className="flex shrink-0 items-center gap-1.5 border-b border-border/60 bg-bg-muted px-4 py-1.5 text-caption leading-4 text-text-muted">
          <History size={11} className="shrink-0" aria-hidden="true" />
          <span className="min-w-0 break-words">{t(memoryLine.key, memoryLine.values)}</span>
        </p>
      )}

      <div
        ref={bodyRef}
        className="min-h-0 flex-1 overflow-y-auto"
        data-card-scroll
        onDoubleClick={onLookupWord}
        {...selectionProps}
      >
        {error && !partial ? (
          <div className="flex min-h-32 flex-col items-center justify-center gap-2 px-5 py-6 text-center" role="alert">
            <AlertCircle size={18} className="text-danger-text" />
            <p className="max-w-full break-words text-caption text-text-secondary">{error}</p>
            {isAiSettingsError(aiErrorCode) && (
              <button
                type="button"
                onClick={() => void openAiSettings()}
                className="mt-1 flex h-8 cursor-pointer items-center gap-1.5 rounded-full border border-border px-3 text-caption font-medium text-accent-text hover:bg-bg-input"
              >
                <Settings size={13} />
                {t("ai.openSettings")}
              </button>
            )}
            {onRetry && (aiErrorCode === null || isAiRetryableError(aiErrorCode)) && (
              <button
                type="button"
                onClick={onRetry}
                className="mt-1 flex h-8 items-center gap-1.5 rounded-full border border-border px-3 text-caption font-medium text-text-primary hover:bg-bg-input"
              >
                <RotateCw size={13} />
                {t("common.retry")}
              </button>
            )}
            {formatHint && (
              <>
                <p role="status" className="mt-2 max-w-full break-words text-caption text-text-secondary">
                  {t("learningCard.modelMissesFormat")}
                </p>
                <div className="flex flex-wrap items-center justify-center gap-2">
                  {formatHint.tryModel && onTryModel && (
                    <button
                      type="button"
                      onClick={onTryModel}
                      className="flex h-8 cursor-pointer items-center gap-1.5 rounded-full border border-border px-3 text-caption font-medium text-text-primary hover:bg-bg-input"
                    >
                      <RotateCw size={13} />
                      {t("learningCard.retryWithModel", { model: formatHint.tryModel })}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => void openAiSettings("models")}
                    className="flex h-8 cursor-pointer items-center gap-1.5 rounded-full border border-border px-3 text-caption font-medium text-accent-text hover:bg-bg-input"
                  >
                    <Settings size={13} />
                    {t("learningCard.changeModel")}
                  </button>
                </div>
              </>
            )}
          </div>
        ) : (
          <>
            {showReasoning && (
              <div className="border-b border-border/60 px-4 py-2">
                <button
                  type="button"
                  aria-expanded={reasoningOpen}
                  onClick={() => setReasoningExpanded(!reasoningOpen)}
                  className="flex w-full cursor-pointer items-center gap-1.5 text-left text-caption font-medium text-text-muted hover:text-text-primary"
                >
                  {reasoningOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                  {thinking && <Spinner size="sm" />}
                  <span>{t("ai.reasoning")}</span>
                </button>
                {reasoningOpen && (
                  <div
                    ref={reasoningRef}
                    aria-busy={thinking}
                    className="mt-1.5 max-h-28 overflow-y-auto whitespace-pre-wrap text-caption leading-[17px] text-text-muted"
                  >
                    {hasReasoning ? reasoning : (
                      <div role="status" aria-label={t("ai.thinking")} className="space-y-2 py-0.5">
                        <span className="sr-only">{t("ai.thinking")}</span>
                        <div aria-hidden="true" className="h-2.5 w-4/5 animate-pulse rounded bg-border/70" />
                        <div aria-hidden="true" className="h-2.5 w-3/5 animate-pulse rounded bg-border/50" />
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
            <LearningCardModules
              card={card}
              kind={result.kind}
              content={result.modules}
              loading={loading}
              highlightedModuleId={highlightedModuleId}
              animateChanges={animateModuleChanges}
            />
            {/* Preserve readable modules while reporting the specific failure below them. */}
            {partial && (
              <div
                role="alert"
                className="flex items-center gap-2 border-t border-border/60 bg-bg-muted px-4 py-2.5"
              >
                <AlertCircle size={13} className="shrink-0 text-danger-text" aria-hidden="true" />
                <p className="min-w-0 flex-1 break-words text-caption leading-4 text-text-muted">
                  {error || t("learningCard.partialAnswer")}
                </p>
                {onRetry && (
                  <button
                    type="button"
                    onClick={onRetry}
                    className="flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-full border border-border px-2.5 text-caption font-medium text-text-primary hover:bg-bg-input"
                  >
                    <RotateCw size={12} />
                    {t("common.retry")}
                  </button>
                )}
              </div>
            )}
            {partial && formatHint && (
              <div className="bg-bg-muted px-4 pb-2.5 pl-9">
                <p role="status" className="break-words text-caption leading-4 text-text-muted">
                  {t("learningCard.modelMissesFormat")}
                </p>
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  {formatHint.tryModel && onTryModel && (
                    <button
                      type="button"
                      onClick={onTryModel}
                      className="flex h-7 cursor-pointer items-center gap-1 rounded-full border border-border px-2.5 text-caption font-medium text-text-primary hover:bg-bg-input"
                    >
                      <RotateCw size={12} />
                      {t("learningCard.retryWithModel", { model: formatHint.tryModel })}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => void openAiSettings("models")}
                    className="flex h-7 cursor-pointer items-center gap-1 rounded-full border border-border px-2.5 text-caption font-medium text-accent-text hover:bg-bg-input"
                  >
                    <Settings size={12} />
                    {t("learningCard.changeModel")}
                  </button>
                </div>
              </div>
            )}
            <LearningCardNotes
              notes={notes}
              editorOpen={noteEditorOpen}
              draft={noteDraft}
              saving={noteSaving}
              onDraftChange={onNoteDraftChange}
              onSave={onNoteSave}
              onCancel={onNoteCancel}
              onEdit={onNoteEdit}
              onDelete={onNoteDelete}
              onViewAll={onViewAllNotes}
              showScope={result.kind === "word" && noteEditorOpen}
              scope={noteScope}
              onScopeChange={onNoteScopeChange}
            />
          </>
        )}
      </div>

      <LearningCardActions states={actionStates} onAction={onAction} />
    </div>
  );
}
