import { useCallback, useEffect, useRef, useState } from "react";
import { getAllSettings } from "../../hooks/useSettings";
import {
  PASSIVE_VOCAB_DEFAULT_LIMIT,
  parsePassiveVocabSettings,
  type PassiveVocabSettings,
} from "../../components/passive-vocab";
import { parseTripleClickScope, type TripleClickScope } from "../../components/reader-interaction";
import {
  MARKER_STYLE_SETTING_KEY,
  createDefaultMarkerStyleConfig,
  parseMarkerStyleConfig,
  type MarkerStyleConfig,
} from "../../components/marker-style";
import {
  parseReaderBindings,
  SHOW_MENU_SHORTCUTS_SETTING_KEY,
  menuShortcutsVisible,
  type ReaderActionBinding,
} from "../../components/reader-bindings";
import {
  DEFAULT_CARD_DESIGN_CONFIG,
  nextCardDesign,
  type CardDesignConfigV1,
} from "../../components/learning-card";
import {
  listenForReadingAssistanceSettingsChanged,
  readingAssistanceSettingsChanged,
  PREGLOSS_ENABLED_SETTING_KEY,
  WEAVE_ENABLED_SETTING_KEY,
  WEAVE_MAX_PERCENT_SETTING_KEY,
  readingAidEnabled,
} from "../../components/reading-assistance-events";
import { WEAVE_DEFAULT_PERCENT, parseWeavePercent } from "../../components/weave";
import { SENTENCE_GLOSS_ENABLED_SETTING_KEY } from "../../components/sentence-gloss";

/**
 * Every global reading-assistance preference the reader reads, kept in step
 * with the settings window.
 *
 * Each value is exposed twice on purpose. The refs are for the interaction
 * handlers, which live outside React (inside foliate's chapter iframes) and
 * want the newest value without being torn down and re-installed every time a
 * preference changes; the state copies are for the things that render them.
 *
 * Two subscriptions, because neither alone covers both cases: the event fires
 * when settings change while the reader is open, and the focus check catches a
 * change made in a window that never emitted one.
 */
export function useReadingAssistanceSettings() {
  const autoHighlightLookupsRef = useRef(true);
  const [markerStyle, setMarkerStyle] = useState<MarkerStyleConfig>(createDefaultMarkerStyleConfig);
  const markerStyleRef = useRef(markerStyle);
  const markMatchingWordsRef = useRef(markerStyle.wordMatchScope !== "current");
  const doubleClickQuickLookupRef = useRef(true);
  const [doubleClickQuickLookup, setDoubleClickQuickLookup] = useState(true);
  const tripleClickQuickSelectRef = useRef(true);
  const tripleClickScopeRef = useRef<TripleClickScope>("sentence");
  const readerBindingsRef = useRef<ReaderActionBinding[]>([]);
  // The ref is for the interaction handlers, which live outside React and want
  // the newest value without re-subscribing. The menu prints them while
  // rendering, which a ref cannot drive — so the same list is also state.
  const [readerBindings, setReaderBindings] = useState<ReaderActionBinding[]>([]);
  const [showMenuShortcuts, setShowMenuShortcuts] = useState(true);
  const [learningCardConfig, setLearningCardConfig] = useState<CardDesignConfigV1>(DEFAULT_CARD_DESIGN_CONFIG);
  const [passiveVocab, setPassiveVocab] = useState<PassiveVocabSettings>({
    enabled: false,
    style: "ruby",
    limit: PASSIVE_VOCAB_DEFAULT_LIMIT,
  });

  const [preglossEnabled, setPreglossEnabled] = useState(false);
  const [sentenceGlossEnabled, setSentenceGlossEnabled] = useState(false);
  const [weaveEnabled, setWeaveEnabled] = useState(false);
  const [weavePercent, setWeavePercent] = useState(WEAVE_DEFAULT_PERCENT);

  const applyReadingAssistanceSettings = useCallback((settings: Record<string, string>) => {
    setPreglossEnabled(readingAidEnabled(settings[PREGLOSS_ENABLED_SETTING_KEY]));
    setSentenceGlossEnabled(readingAidEnabled(settings[SENTENCE_GLOSS_ENABLED_SETTING_KEY]));
    setWeaveEnabled(readingAidEnabled(settings[WEAVE_ENABLED_SETTING_KEY]));
    setWeavePercent(parseWeavePercent(settings[WEAVE_MAX_PERCENT_SETTING_KEY]));
    const doubleClick = settings.double_click_quick_lookup !== "false";
    const nextMarkerStyle = parseMarkerStyleConfig(settings[MARKER_STYLE_SETTING_KEY]);
    doubleClickQuickLookupRef.current = doubleClick;
    tripleClickQuickSelectRef.current = settings.triple_click_quick_select !== "false";
    tripleClickScopeRef.current = parseTripleClickScope(settings.triple_click_scope);
    autoHighlightLookupsRef.current = settings.auto_highlight_lookup_words !== "false";
    markerStyleRef.current = nextMarkerStyle;
    markMatchingWordsRef.current = nextMarkerStyle.wordMatchScope !== "current";
    setDoubleClickQuickLookup(doubleClick);
    const nextBindings = parseReaderBindings(settings.reader_bindings).bindings;
    readerBindingsRef.current = nextBindings;
    setReaderBindings(nextBindings);
    setShowMenuShortcuts(menuShortcutsVisible(settings[SHOW_MENU_SHORTCUTS_SETTING_KEY]));
    setMarkerStyle(nextMarkerStyle);
    // Every reading-assistance change lands here, whichever switch it was. An
    // open card asks again when its design changes, so the design is handed on
    // only when it is a different design, not on every event.
    setLearningCardConfig((current) => nextCardDesign(current, settings.learning_card_config));
    setPassiveVocab(parsePassiveVocabSettings(settings));
  }, []);

  const readingAssistanceSettingsRef = useRef<Record<string, string>>({});

  /** For the book load, which has already fetched the whole settings blob. */
  const adoptReadingAssistanceSettings = useCallback((settings: Record<string, string>) => {
    readingAssistanceSettingsRef.current = settings;
    applyReadingAssistanceSettings(settings);
  }, [applyReadingAssistanceSettings]);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    const refresh = async () => {
      const settings = await getAllSettings().catch(() => null);
      if (!disposed && settings) {
        readingAssistanceSettingsRef.current = settings;
        applyReadingAssistanceSettings(settings);
      }
    };
    listenForReadingAssistanceSettingsChanged(refresh).then((stop) => {
      if (disposed) stop();
      else unlisten = stop;
    }).catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [applyReadingAssistanceSettings]);

  useEffect(() => {
    const refreshOnFocus = async () => {
      const settings = await getAllSettings().catch(() => null);
      if (!settings || !readingAssistanceSettingsChanged(
        settings,
        readingAssistanceSettingsRef.current,
      )) return;
      readingAssistanceSettingsRef.current = settings;
      applyReadingAssistanceSettings(settings);
    };
    window.addEventListener("focus", refreshOnFocus);
    return () => window.removeEventListener("focus", refreshOnFocus);
  }, [applyReadingAssistanceSettings]);

  useEffect(() => {
    markerStyleRef.current = markerStyle;
    markMatchingWordsRef.current = markerStyle.wordMatchScope !== "current";
  }, [markerStyle]);

  return {
    adoptReadingAssistanceSettings,
    autoHighlightLookupsRef,
    doubleClickQuickLookup,
    doubleClickQuickLookupRef,
    learningCardConfig,
    markMatchingWordsRef,
    markerStyle,
    markerStyleRef,
    passiveVocab,
    preglossEnabled,
    readerBindings,
    sentenceGlossEnabled,
    readerBindingsRef,
    setMarkerStyle,
    setPassiveVocab,
    showMenuShortcuts,
    tripleClickQuickSelectRef,
    tripleClickScopeRef,
    weaveEnabled,
    weavePercent,
  };
}
