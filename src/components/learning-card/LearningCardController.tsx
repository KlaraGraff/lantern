import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { useTranslation } from "react-i18next";
import { useCoarsePointer } from "../../hooks/useCoarsePointer";
import type { PanelSelectionSource } from "../../hooks/usePanelTextSelection";
import { COPIED_FEEDBACK_MS } from "../../utils/clipboard";
import { createUuid } from "../../utils/randomUuid";
import { aiFailureSentence, type AiFailure } from "../../utils/aiFailure";
import type { ReaderInteraction, SerializableRect } from "../reader-interaction";
import BottomSheet from "../ui/BottomSheet";
import { saveVocabWord } from "../vocab/collect";
import { serializeCardSnapshot } from "../vocab/cardSnapshot";
import {
  cachedLearningCardResult,
  learningCardCacheEnvelope,
  learningCardCacheSignature,
} from "./cache";
import { getResponsiveLearningCardWidth, learningCardFailure } from "./config";
import { useIsFrontMobileCard } from "./mobileCardStack";
import { cardPosition, clampCardPoint, type CardPoint } from "./placement";
import { NO_INSETS } from "../anchored-placement";
import { readWindowInsets } from "../viewport-bounds";
import { cardVocabFields, moduleText, projection } from "./projection.ts";
import type {
  CardDesignConfigV1,
  LearningCardActionId,
  LearningCardNote,
  LearningCardResult,
  WordMemoryHint,
} from "./types";
import LearningCardView from "./LearningCardView";
import { useRouteSwitch } from "../../hooks/useRouteSwitch";
import { LearningCardStreamParser, settleCard } from "./streaming";
import {
  anotherModelToTry,
  answeringModelOf,
  noteCardAnswer,
  type AnsweringModel,
} from "./formatMisses";
import type { AiProfile } from "../settings/ai-profile";
import { isProfileConfigComplete } from "../settings/ai-draft-profiles";
import { getSetting } from "../../hooks/useSettings";
import { getFocusableElements, trapTabKey } from "../focus-trap";

interface LearningCardResponse extends LearningCardResult {
  provenance?: {
    profileId?: string;
    provider?: string;
    model?: string;
  };
}

interface BackendNote {
  id: string;
  content: string;
  updated_at: number;
  scope: "book" | "global";
}

interface LearningCardControllerProps {
  interaction: ReaderInteraction;
  /**
   * Omitted when the card was opened somewhere that is not a book — the quiz
   * paper's grade view is the only such surface today. The AI call itself never
   * needed a book, so the card still works: what goes away is everything
   * addressed *by* book — the lookup cache, the context notes, the memory hint —
   * and a save filed under this book (see `docs/impls/archive/quiz-word-lookup.md` §一).
   */
  bookId?: string;
  bookTitle?: string;
  bookAuthor?: string;
  chapter?: string;
  config: CardDesignConfigV1;
  readerRect?: SerializableRect | DOMRect | null;
  /** The page area, in viewport coordinates — read once, when the card opens.
   *  Lets the card stand in a blank margin instead of over the text. */
  getTextRect?: () => SerializableRect | null;
  stackIndex?: number;
  elevated?: boolean;
  /**
   * Folded into the reader's bookmark ear because a page turn took its
   * sentence away. The card stays mounted, so an answer being written keeps
   * arriving, but it is hidden and out of reach until it is unfolded. A sheet
   * on a coarse pointer does not fold.
   */
  folded?: boolean;
  /** Told whenever the answer starts or finishes being written. */
  onLoadingChange?: (loading: boolean) => void;
  onClose: () => void;
  onFocus?: () => void;
  onLookupWord?: (event: ReactMouseEvent<HTMLElement>) => void;
  onSelectText?: (source: PanelSelectionSource) => void;
  /**
   * `source` is the card as it stands on screen, so the hand-off can be drawn
   * as the card moving into the right card. Absent on a bottom sheet, which
   * has no place of its own to move from.
   */
  onAskAi: (quote: string, location?: string, analysis?: string, source?: HTMLElement | null) => void;
  onViewAllNotes?: () => void;
  onLookupSuccess?: (interaction: ReaderInteraction) => void;
  /** Passed through to a save from this card: `"quiz"` for the quiz paper. */
  vocabSource?: string;
  /** Display-only provenance stored beside a bookless save. */
  vocabSourceLabel?: string;
}

interface LearningCardStreamChunk {
  delta: string;
  reasoning_delta?: string;
  done: boolean;
  error?: string;
}


export default function LearningCardController({
  interaction,
  bookId,
  bookTitle,
  bookAuthor,
  chapter,
  config,
  readerRect,
  getTextRect,
  stackIndex = 0,
  elevated = false,
  folded = false,
  onLoadingChange,
  onClose,
  onFocus,
  onLookupWord,
  onSelectText,
  onAskAi,
  onViewAllNotes,
  onLookupSuccess,
  vocabSource,
  vocabSourceLabel,
}: LearningCardControllerProps) {
  const wrapperRef = useRef<HTMLDivElement>(null);
  const { t } = useTranslation();
  // Mirrors `index.css`'s `touch:` variant: which presentation to render, not
  // just which classes to apply, so it is read once here rather than sniffed
  // from viewport width. See `mobileCardStack.ts` for what "front" means once
  // more than one card is open under a finger.
  const coarsePointer = useCoarsePointer();
  const isFrontMobileCard = useIsFrontMobileCard(stackIndex, coarsePointer);
  const [retry, setRetry] = useState(0);
  // What the card was opened with. The reader turns pages, crosses into the
  // next chapter and saves settings while a card is open; none of that changes
  // the question this card asked, and asking it again would throw away the
  // answer being written (and pay for it twice). Only a new design — a value,
  // not a new object — or a retry asks again.
  const [opened] = useState(() => ({ bookTitle, bookAuthor, chapter }));
  const configJson = useMemo(() => JSON.stringify(config), [config]);
  // Told when the answer lands; a new callback from the reader is not a new
  // question either.
  const onLookupSuccessRef = useRef(onLookupSuccess);
  useEffect(() => {
    onLookupSuccessRef.current = onLookupSuccess;
  }, [onLookupSuccess]);
  /**
   * The model this card was sent to by its "look up again with <model>"
   * button. Later retries of the same card stay with it.
   */
  const [pinnedProfileId, setPinnedProfileId] = useState<string | null>(null);
  /**
   * Set on a card that lost something when its model has been losing cards
   * lately (`formatMisses.ts`): one sentence saying so, with another model to
   * try once when there is one.
   */
  const [formatHint, setFormatHint] = useState<{ tryModel: AnsweringModel | null } | null>(null);
  const [result, setResult] = useState<LearningCardResponse>({
    version: 1,
    kind: interaction.kind,
    sourceText: interaction.text,
    modules: {},
  });
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    onLoadingChange?.(loading);
  }, [loading, onLoadingChange]);
  const [thinking, setThinking] = useState(false);
  const [reasoning, setReasoning] = useState("");
  const [error, setError] = useState<string | null>(null);
  /**
   * Set when the failure was the AI route itself rather than the card protocol.
   * The view needs the failure, not just the message, to offer the one thing
   * the reader can do about it: top up, open Settings, or retry.
   */
  const [aiFailure, setAiFailure] = useState<AiFailure | null>(null);
  /**
   * The card failed, but modules had already finished streaming into it. Those
   * modules are complete and correct — the answer only came apart afterwards —
   * so they stay on screen and the failure is reported as a strip beneath them
   * instead of replacing them.
   */
  const [partial, setPartial] = useState(false);
  const [fromCache, setFromCache] = useState(false);
  const [model, setModel] = useState<string | null>(null);
  /** The running card's stream, for the line when another model wrote it. */
  const [streamEvent, setStreamEvent] = useState<string | null>(null);
  const routeSwitch = useRouteSwitch(streamEvent);
  const [notes, setNotes] = useState<LearningCardNote[]>([]);
  const [noteEditorOpen, setNoteEditorOpen] = useState(false);
  const [noteDraft, setNoteDraft] = useState("");
  const [noteId, setNoteId] = useState<string | null>(null);
  const [noteSaving, setNoteSaving] = useState(false);
  const [noteScope, setNoteScope] = useState<"book" | "global">("book");
  const [collected, setCollected] = useState(false);
  const [memoryHint, setMemoryHint] = useState<WordMemoryHint | null>(null);
  const [copied, setCopied] = useState(false);

  const refreshNotes = useCallback(async () => {
    // Notes are anchored in a book. Without one there is nothing to list and
    // nothing to write, so the whole notes affordance stands down (see the
    // `note` action state below).
    if (!bookId) {
      setNotes([]);
      return;
    }
    const values = await invoke<BackendNote[]>("list_context_notes", {
      bookId,
      word: interaction.kind === "word" ? interaction.text : null,
      location: interaction.kind === "word" ? null : interaction.location,
    });
    setNotes(values.map((note) => ({
      id: note.id,
      content: note.content,
      updatedAt: note.updated_at,
      scope: note.scope,
    })));
  }, [bookId, interaction.kind, interaction.location, interaction.text]);

  useEffect(() => {
    setResult({ version: 1, kind: interaction.kind, sourceText: interaction.text, modules: {} });
    setLoading(true);
    setThinking(false);
    setReasoning("");
    setError(null);
    setAiFailure(null);
    setPartial(false);
    setFromCache(false);
    setModel(null);
    setFormatHint(null);
    const requestId = createUuid();
    setStreamEvent(`ai-learning-card-chunk-${requestId}`);
    const card = (JSON.parse(configJson) as CardDesignConfigV1).cards[interaction.kind];
    const cacheSignature = learningCardCacheSignature(card);
    const allowedModuleIds = new Set(
      card.modules
        .filter((module) => module.enabled)
        .map((module) => module.id),
    );
    const parser = new LearningCardStreamParser(allowedModuleIds);
    let active = true;
    // The modules that finished streaming. A card that failed after showing
    // eight modules is not a blank card, and clearing the eight to print one
    // error is the reader losing work that arrived; nor may the finished card
    // take back a module the reader already watched arrive.
    const shown: LearningCardResult["modules"] = {};
    let unlisten: UnlistenFn | undefined;
    // Reasoning arrives token by token. Coalescing a frame's worth of it into
    // one update keeps a model that thinks for a minute from re-rendering the
    // card thousands of times, exactly as the chat stream does.
    let pendingReasoning = "";
    let reasoningFrame: number | null = null;
    const flushReasoning = () => {
      reasoningFrame = null;
      if (!active || !pendingReasoning) return;
      const delta = pendingReasoning;
      pendingReasoning = "";
      setReasoning((current) => current + delta);
    };

    // A model that keeps missing the card's format is worth one sentence on
    // the card it just got wrong — and, when discussions go to a different
    // model, an offer to try that one instead.
    const countAnswer = async (by: AnsweringModel, lost: boolean) => {
      if (!noteCardAnswer(by, lost)) return;
      const [profiles, discussionProfileId] = await Promise.all([
        invoke<AiProfile[]>("ai_list_profiles"),
        getSetting("ai_reading_profile_id"),
      ]).catch((): [AiProfile[], null] => [[], null]);
      if (!active) return;
      const other = anotherModelToTry(profiles, discussionProfileId, by, isProfileConfigComplete);
      setFormatHint({ tryModel: other ? { profileId: other.id, model: other.model } : null });
    };

    const run = async () => {
      try {
        // The lookup cache is keyed by book, so a bookless card asks the model
        // every time rather than reading somebody else's cached answer.
        if (retry === 0 && bookId) {
          const cached = await invoke<{ result_json?: string | null } | null>("get_cached_lookup", {
            bookId,
            lookupText: interaction.text,
            cfi: interaction.location || null,
            contextSentence: interaction.context || null,
          }).catch(() => null);
          const reusable = cachedLearningCardResult(
            cached?.result_json,
            interaction.kind,
            cacheSignature,
          );
          if (!active) return;
          if (reusable) {
            setResult(reusable);
            setLoading(false);
            setFromCache(true);
            if (interaction.kind === "word") onLookupSuccessRef.current?.(interaction);
            return;
          }
        }

        // A cache miss is the point where an AI request actually begins. Show
        // the reasoning region immediately, even when this provider has not
        // emitted its first reasoning token yet.
        setThinking(true);
        unlisten = await listen<LearningCardStreamChunk>(
          `ai-learning-card-chunk-${requestId}`,
          (event) => {
            if (!active || event.payload.done) return;
            if (!event.payload.delta) {
              // A model that reasons before it answers sends nothing but
              // reasoning for as long as it thinks — up to a minute on some.
              // Showing that beats a spinner indistinguishable from a hang.
              if (event.payload.reasoning_delta) {
                setThinking(true);
                pendingReasoning += event.payload.reasoning_delta;
                if (reasoningFrame === null) {
                  reasoningFrame = requestAnimationFrame(flushReasoning);
                }
              }
              return;
            }
            flushReasoning();
            setThinking(false);
            const streamedModules = parser.push(event.payload.delta);
            if (Object.keys(streamedModules).length === 0) return;
            Object.assign(shown, streamedModules);
            setResult((current) => ({
              ...current,
              modules: { ...current.modules, ...streamedModules },
            }));
          },
        );
        if (!active) {
          unlisten();
          unlisten = undefined;
          return;
        }

        const response = await invoke<LearningCardResponse>("ai_learning_card", {
          text: interaction.text,
          context: interaction.context,
          kind: interaction.kind,
          bookTitle: opened.bookTitle || null,
          bookAuthor: opened.bookAuthor || null,
          chapter: opened.chapter || null,
          cardConfig: configJson,
          requestId,
          // A hand-pressed retry means "try anyway": the route stops treating
          // a resting model as out of play for this one request.
          retry: retry > 0,
          profileId: pinnedProfileId,
        });
        if (!active) return;
        const finished = settleCard(response, shown);
        setResult(finished);
        setModel(response.provenance?.model || null);
        if (response.provenance?.profileId) {
          void countAnswer(
            { profileId: response.provenance.profileId, model: response.provenance.model ?? "" },
            response.complete === false,
          );
        }
        setLoading(false);
        setThinking(false);
        if (interaction.kind === "word") onLookupSuccessRef.current?.(interaction);
        // Part of the card never reached the reader. What did is worth
        // showing, but it must not become the cached answer for the next lookup.
        if (response.complete === false) {
          setError(t("learningCard.sectionsMissing"));
          setPartial(true);
          return;
        }
        // Same reason as the read above: a lookup record belongs to a book.
        if (!bookId) return;
        const projected = projection(finished);
        invoke("save_lookup_record", {
          bookId,
          lookupText: interaction.text,
          contextSentence: interaction.context || null,
          chapter: opened.chapter || null,
          cfi: interaction.location || null,
          definition: projected.definition,
          contextExplanation: projected.contextExplanation,
          resultJson: learningCardCacheEnvelope(finished, cacheSignature),
          providerProfileId: response.provenance?.profileId || null,
          model: response.provenance?.model || null,
        }).then(() => {
          window.dispatchEvent(new CustomEvent("lookup-record-changed", { detail: { bookId, cfi: interaction.location, word: interaction.text } }));
        }).catch(() => {});
      } catch (reason) {
        if (!active) return;
        const message = reason instanceof Error ? reason.message : String(reason);
        const { key, aiFailure: failure } = learningCardFailure(message);
        setAiFailure(failure);
        setError(failure ? aiFailureSentence(failure, t) : key ? t(key) : message);
        // A card the model wrote but nothing of which could be read.
        const missedBy = answeringModelOf(message);
        if (missedBy) void countAnswer(missedBy, true);
        // Nothing is written to the lookup cache on this path — `save_lookup_record`
        // only ever runs on the success branch above — so a salvaged card is
        // shown once and never reused as if it were whole.
        setPartial(Object.keys(shown).length > 0);
        setLoading(false);
        setThinking(false);
      } finally {
        unlisten?.();
        unlisten = undefined;
      }
    };

    run();
    return () => {
      active = false;
      if (reasoningFrame !== null) cancelAnimationFrame(reasoningFrame);
      unlisten?.();
      unlisten = undefined;
      invoke("ai_cancel", { requestId }).catch(() => {});
    };
  }, [bookId, configJson, interaction, opened, pinnedProfileId, retry, t]);

  useEffect(() => {
    refreshNotes().catch(() => {});
    if (interaction.kind === "word") {
      // Without a book the question changes from "is this word saved out of
      // this book" to "is it in the vocabulary list at all" — which is also the
      // rule a bookless save deduplicates by.
      const exists = bookId
        ? invoke<string | null>("check_vocab_exists", { bookId, word: interaction.text })
        : invoke<boolean>("check_vocab_exists_global", { word: interaction.text });
      exists.then((found) => setCollected(Boolean(found))).catch(() => {});
      // Read on mount, before this lookup's own record is written, so the
      // counts here are the ones the prompt was built from. The hint is built
      // from reading history, so a card opened outside a book has none.
      if (bookId) {
        invoke<WordMemoryHint | null>("word_memory_hint", { word: interaction.text })
          .then(setMemoryHint)
          .catch(() => {});
      }
    }
  }, [bookId, interaction.kind, interaction.text, refreshNotes]);

  // `mounted` is in the dependency list, not decoration: on a coarse pointer a
  // card that is not the front one renders `null`, so `wrapperRef.current` is
  // still null the first time this runs. It is null even for the front card —
  // `mobileCardStack` registers in a layout effect, which is after the render
  // that reads the registry, so the first render of every card answers "not
  // front". Without a dependency that changes when the wrapper appears, this
  // effect would arm nothing and never run again: no focus, no Escape, no Tab
  // trap, for as long as the sheet is open.
  const mounted = !coarsePointer || isFrontMobileCard;
  useEffect(() => {
    const wrapper = wrapperRef.current;
    if (!wrapper) return;
    // The card itself takes focus, not its first control.
    //
    // Focusing the first control (the pronounce button, as it happens) drew a
    // focus ring around it the moment any card opened — a highlight on a button
    // the reader never pointed at, on every lookup and every cached card. The
    // card is a `tabIndex={-1}` container, so focus can rest on it: Escape and
    // the Tab trap work from the first keystroke, and the first Tab moves to the
    // first control, which is where a ring belongs.
    wrapper.focus({ preventScroll: true });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key !== "Tab") return;
      // The wrapper is part of the ring so Shift+Tab off the first control
      // lands back on the card rather than escaping to the page behind it.
      trapTabKey(event, wrapper, { elements: [wrapper, ...getFocusableElements(wrapper)] });
    };
    wrapper.addEventListener("keydown", onKeyDown);
    return () => wrapper.removeEventListener("keydown", onKeyDown);
  }, [onClose, mounted]);

  const bounds = readerRect ?? null;
  const availableWidth = bounds?.width ?? window.innerWidth;
  const width = getResponsiveLearningCardWidth(
    interaction.kind,
    config.cards[interaction.kind],
    availableWidth,
  );
  // Measured once, on the frame the card opens. Where the card stands is a
  // decision, not a live binding: re-reading it every render would have the
  // card jump sides when a panel opens under it, and it can be dragged anyway.
  //
  // Coarse pointer skips this pixel geometry entirely. `BottomSheet` pins
  // itself to the viewport with plain CSS, not `cardPosition`'s desktop
  // cascade math, so there is nothing here for a touch session to read —
  // `textRect` is never measured and `cardPosition` is never called.
  const [textRect] = useState(() => (coarsePointer ? null : (getTextRect?.() ?? null)));
  // The window's own chrome (macOS traffic lights, a phone's status bar): the
  // reader pane runs underneath it, so the card has to be told to stay off it.
  const [insets] = useState(() => (coarsePointer ? NO_INSETS : readWindowInsets()));
  const initialPosition = coarsePointer
    ? { left: 0, top: 0, maxHeight: 0 }
    : cardPosition(interaction, bounds, width, stackIndex, textRect, insets);
  const [position, setPosition] = useState<CardPoint>(() => ({
    left: initialPosition.left,
    top: initialPosition.top,
  }));
  const positionRef = useRef(position);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    origin: CardPoint;
  } | null>(null);

  const updatePosition = useCallback((next: CardPoint) => {
    const cardRect = wrapperRef.current?.getBoundingClientRect();
    const clamped = clampCardPoint(
      next,
      bounds,
      cardRect?.width ?? width,
      cardRect?.height ?? initialPosition.maxHeight,
      readWindowInsets(),
    );
    positionRef.current = clamped;
    setPosition((current) => (
      current.left === clamped.left && current.top === clamped.top ? current : clamped
    ));
  }, [bounds, initialPosition.maxHeight, width]);

  useEffect(() => {
    // Same reason as `initialPosition` above: on coarse pointer the sheet
    // owns its own position, so there is no pixel clamp to re-run when the
    // card resizes.
    if (coarsePointer) return;
    const wrapper = wrapperRef.current;
    if (!wrapper) return;
    const clampCurrent = () => updatePosition(positionRef.current);
    const observer = new ResizeObserver(clampCurrent);
    observer.observe(wrapper);
    window.addEventListener("resize", clampCurrent);
    clampCurrent();
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", clampCurrent);
    };
  }, [coarsePointer, updatePosition]);

  const onDragPointerDown = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      origin: positionRef.current,
    };
  }, []);

  const onDragPointerMove = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    event.preventDefault();
    updatePosition({
      left: drag.origin.left + event.clientX - drag.startX,
      top: drag.origin.top + event.clientY - drag.startY,
    });
  }, [updatePosition]);

  const onDragPointerEnd = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    if (dragRef.current?.pointerId !== event.pointerId) return;
    dragRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  }, []);

  // A salvaged card has real modules in it, so its actions stay usable: the
  // reader can collect or copy the part that arrived. Only a card with nothing
  // in it disables them.
  const unusable = loading || (Boolean(error) && !partial);
  const actionStates = useMemo(() => ({
    collect: { collected, disabled: unusable },
    ask_ai: { disabled: unusable },
    // A note is anchored in a book; there is nowhere to hang one without it.
    note: { disabled: !bookId },
    copy: { copied, disabled: unusable },
  }), [bookId, collected, copied, unusable]);

  const onAction = useCallback(async (action: LearningCardActionId) => {
    if (action === "ask_ai") {
      onAskAi(
        interaction.text,
        interaction.location,
        JSON.stringify(result),
        coarsePointer ? null : wrapperRef.current,
      );
      return;
    }
    if (action === "note") {
      setNoteId(null);
      setNoteDraft("");
      setNoteScope("book");
      setNoteEditorOpen(true);
      return;
    }
    if (action === "copy") {
      const content = [interaction.text, ...Object.values(result.modules).map(moduleText)].filter(Boolean).join("\n\n");
      await navigator.clipboard.writeText(content);
      setCopied(true);
      window.setTimeout(() => setCopied(false), COPIED_FEEDBACK_MS);
      return;
    }
    if (action === "collect") {
      // `definition` is one short line above the word; the card's own text is
      // the long form and belongs in `context_explanation`. Storing the card
      // in `definition` (as this did) put a module heading over every saved
      // word and corrupted the vocabulary list, review cards and export with
      // it. The card's summary is offered as the gloss and used only if it is
      // already short enough. `cardVocabFields` is shared with the vocabulary
      // panel's regenerate, which has to land on the same two values.
      const fields = cardVocabFields(result);
      await saveVocabWord({
        bookId: bookId ?? null,
        word: interaction.text,
        gloss: fields.gloss,
        contextSentence: interaction.context || null,
        contextExplanation: fields.contextExplanation,
        cfi: interaction.location || null,
        cardSnapshot: serializeCardSnapshot(result),
        source: vocabSource,
        sourceLabel: vocabSourceLabel,
      });
      setCollected(true);
      window.dispatchEvent(new CustomEvent("vocab-changed", { detail: { bookId, cfi: interaction.location, word: interaction.text } }));
    }
  }, [bookId, coarsePointer, interaction, onAskAi, result, vocabSource, vocabSourceLabel]);

  const saveNote = useCallback(async () => {
    if (!noteDraft.trim() || !bookId) return;
    setNoteSaving(true);
    try {
      await invoke("save_note", {
        id: noteId,
        bookId,
        anchorKind: interaction.kind === "word" ? "word" : "selection",
        word: interaction.kind === "word" ? interaction.text : null,
        scope: interaction.kind === "word" ? noteScope : "book",
        location: interaction.location || null,
        selectedText: interaction.text,
        content: noteDraft.trim(),
      });
      setNoteEditorOpen(false);
      setNoteDraft("");
      setNoteId(null);
      await refreshNotes();
    } finally {
      setNoteSaving(false);
    }
  }, [bookId, interaction, noteDraft, noteId, noteScope, refreshNotes]);

  // A note typed and not saved when the card closes is saved as it closes:
  // dismissing the card is not throwing the note away. 取消 and 保存 both
  // empty the editor first, so neither ends up here.
  const pendingNoteRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    pendingNoteRef.current = noteEditorOpen && noteDraft.trim() && bookId
      ? () => {
        void invoke("save_note", {
          id: noteId,
          bookId,
          anchorKind: interaction.kind === "word" ? "word" : "selection",
          word: interaction.kind === "word" ? interaction.text : null,
          scope: interaction.kind === "word" ? noteScope : "book",
          location: interaction.location || null,
          selectedText: interaction.text,
          content: noteDraft.trim(),
        }).catch((error) => console.error("Failed to save the note on close:", error));
      }
      : null;
  });
  useEffect(() => () => {
    const saveOnClose = pendingNoteRef.current;
    saveOnClose?.();
  }, []);

  const view = (
    <LearningCardView
      result={result}
      config={config}
      availableWidth={availableWidth}
      maxHeight={coarsePointer ? undefined : initialPosition.maxHeight}
      loading={loading}
      thinking={thinking}
      reasoning={reasoning}
      error={error}
      partial={partial}
      aiFailure={aiFailure}
      notes={notes}
      noteEditorOpen={noteEditorOpen}
      noteDraft={noteDraft}
      noteSaving={noteSaving}
      noteScope={noteScope}
      onNoteScopeChange={setNoteScope}
      actionStates={actionStates}
      onAction={onAction}
      onClose={onClose}
      // A bottom sheet does not free-drag: there is nowhere else for it to go
      // and no pixel position for a drag to write back to (see `coarsePointer`
      // above). Leaving these undefined also drops `LearningCardView`'s own
      // drag handle from the header on touch.
      onDragPointerDown={coarsePointer ? undefined : onDragPointerDown}
      onDragPointerMove={coarsePointer ? undefined : onDragPointerMove}
      onDragPointerEnd={coarsePointer ? undefined : onDragPointerEnd}
      onRetry={() => setRetry((value) => value + 1)}
      onRefresh={fromCache ? () => setRetry((value) => value + 1) : undefined}
      formatHint={formatHint ? { tryModel: formatHint.tryModel?.model ?? null } : null}
      onTryModel={formatHint?.tryModel ? () => {
        setPinnedProfileId(formatHint.tryModel?.profileId ?? null);
        setRetry((value) => value + 1);
      } : undefined}
      // A cached card was written before this record was read, so claiming
      // the record shaped it would be a guess. Only a fresh answer earns it.
      memoryHint={fromCache ? null : memoryHint}
      receipt={{ model, cached: fromCache, withBook: Boolean(bookTitle) }}
      routeSwitch={fromCache ? null : routeSwitch}
      onLookupWord={onLookupWord}
      onSelectText={onSelectText}
      onNoteDraftChange={setNoteDraft}
      onNoteSave={saveNote}
      onNoteCancel={() => { setNoteEditorOpen(false); setNoteDraft(""); setNoteId(null); }}
      onNoteEdit={(note) => { setNoteId(note.id); setNoteDraft(note.content); setNoteScope(note.scope ?? "book"); setNoteEditorOpen(true); }}
      onNoteDelete={(note) => {
        invoke("delete_note", { id: note.id }).then(refreshNotes).catch(() => {});
      }}
      onViewAllNotes={onViewAllNotes}
      sheetPresentation={coarsePointer}
    />
  );

  if (coarsePointer) {
    // Cards stay resident once opened — the desktop cascade keeps every one of
    // them on screen — but a phone only has room for one sheet. `isFrontMobileCard`
    // picks the most recently opened card still open; everything behind it stays
    // mounted (still streaming, if it was) but renders nothing.
    //
    // Closing the front card does not blank the screen: `onClose` only removes
    // this one card from `useLearningCards`' array, so the next render hands
    // "front" to whichever card was open before it. That is a deliberate choice
    // over discarding every older card the moment a new one opens — an in-flight
    // AI answer the reader has not finished reading is not something an
    // accidental second tap should throw away, and the five-card cap already in
    // `useLearningCards` exists for exactly this kind of accumulation.
    if (!isFrontMobileCard) return null;
    return (
      <BottomSheet open onClose={onClose} manageFocus={false} scroll={false}>
        <div
          ref={wrapperRef}
          tabIndex={-1}
          className="flex min-h-0 flex-1 flex-col outline-none"
          onPointerDown={onFocus}
        >
          {view}
        </div>
      </BottomSheet>
    );
  }

  return (
    <div
      ref={wrapperRef}
      tabIndex={-1}
      // Folding goes toward the ear on the right edge: a short fade and a few
      // pixels' drift, and the same way back.
      className={[
        "motion-pop fixed outline-none transition-[opacity,translate,visibility] duration-[var(--motion-fast)] ease-[var(--ease-out-soft)] motion-reduce:transition-none",
        // The card last touched sits one above its siblings on the float layer.
        elevated ? "z-[calc(var(--layer-float)+1)]" : "z-(--layer-float)",
        folded ? "invisible pointer-events-none translate-x-3 opacity-0" : "",
      ].join(" ")}
      style={{ left: position.left, top: position.top }}
      onPointerDown={onFocus}
      inert={folded}
      aria-hidden={folded || undefined}
    >
      {view}
    </div>
  );
}
