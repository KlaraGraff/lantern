import { useState, useEffect, useLayoutEffect, useRef, useCallback, type ReactNode } from "react";
import { motionEasing, prefersReducedMotion } from "./motion";
import SlidingIndicator from "./ui/SlidingIndicator";
import Segmented from "./ui/Segmented";
import { PresenceLayer, usePresence } from "./presence";
import { Presence } from "./presence";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import { X, ChevronLeft, ChevronRight } from "./icons.ts";
import GeneralSettings from "./settings/GeneralSettings";
import ProfileContent from "./ProfileContent";
import ReadingSettings from "./settings/ReadingSettings";
import LearningSettings from "./settings/LearningSettings";
import ServicesSettings from "./settings/ServicesSettings";
import AutoAnalysisSettings from "./settings/AutoAnalysisSettings";
import ToolsSettings, { type ToolsPreviewState } from "./settings/ToolsSettings";
import CardPreview from "./settings/CardPreview";
import PassiveVocabPreview, { type PassiveVocabPreviewState } from "./settings/PassiveVocabPreview";
import LibrarySettings from "./settings/LibrarySettings";
import McpSettings from "./settings/McpSettings";
import AboutSettings from "./settings/AboutSettings";
import Toast from "./ui/Toast";
import ErrorBoundary from "./ErrorBoundary";
import { LANGUAGE_OPTIONS } from "./settings/languageOptions";
import {
  availableHomes,
  defaultViewOf,
  homeEntry,
  homeOf,
  paneOf,
  SETTINGS_HOME_GROUPS,
  type SettingsHome,
  type SettingsPane,
} from "./settings/settings-sections";
import { isServicesViewAvailable, type ServicesView } from "./settings/services-views";
import type { ToolsView } from "./settings/ToolsSettings";
import { useSettings } from "../hooks/useSettings";
import { isNarrowNow, useIsNarrow } from "../hooks/useIsNarrow";
import { useEdgeSwipeBack } from "../hooks/useEdgeSwipeBack";
import { platform } from "../services/platform";
import { focusFirstElement, trapTabKey } from "./focus-trap";
import ConfirmDialog from "./settings/ConfirmDialog";
import { UnsavedFormsContext, waitingForm, type UnsavedForm } from "./settings/unsaved-forms";
import type { SettingsSection, SettingsView } from "./settings-destination";

export type { SettingsSection } from "./settings-destination";

const XL_PREVIEW_QUERY = "(min-width: 1280px)";

interface SettingsModalProps {
  open: boolean;
  onClose: () => void;
  /** Undefined is `"root"` — no section was asked for. See `SettingsRoot`. */
  initialSection?: SettingsSection;
  initialView?: SettingsView;
}

/**
 * Whether this platform has the thing a section configures. Consulted in three
 * places — the nav list, the initial section, and the reopen effect — so that a
 * section the platform lacks cannot be reached by a deep link either.
 */
function isSectionAvailable(id: SettingsSection): boolean {
  if (id === "mcp") return platform.hasMcpIntegration;
  return true;
}

/** A pane is there when its section is, and — for AI's engines — when the platform runs that engine. */
function isPaneAvailable(pane: SettingsPane): boolean {
  if (!isSectionAvailable(pane.section)) return false;
  if (pane.section === "services" && pane.view) return isServicesViewAvailable(pane.view as ServicesView);
  return true;
}

function availableSection(id: SettingsSection): SettingsSection {
  return isSectionAvailable(id) ? id : "general";
}

/**
 * Which level the modal opens on. `null` is the root list, which only the
 * narrow layout has: asked for no section in particular, a desktop window opens
 * 通用 exactly as it always has, and a phone opens the list of sections.
 *
 * Read once, off `isNarrowNow()` rather than the subscribed hook, so that
 * dragging a window across 768px does not throw away the level the reader is on.
 */
function initialLevel(section: SettingsSection | undefined): SettingsSection | null {
  if (section) return availableSection(section);
  return isNarrowNow() ? null : "general";
}

/**
 * The root row, and the button it is. Height follows the input device and not
 * the width — 56px under a finger, 40px under a mouse — because the row *is*
 * the hot zone. That is deliberately the opposite of the leaf rows below it,
 * whose 73px is a density choice and stays put.
 */
const ROOT_ROW_CLASS =
  "flex w-full items-center gap-2.5 border-b border-border-light px-3 text-left text-callout font-medium tracking-[-0.15px] text-text-primary last:border-b-0 h-10 touch:h-14 touch:gap-3 touch:px-3.5 touch:text-subhead";

const ROOT_CARD_CLASS =
  "mb-4 overflow-hidden rounded-[var(--radius-field)] border border-border bg-bg-surface touch:mb-[22px] touch:rounded-[14px]";

/** 44px under a finger, and the 28px the same button is on a narrow window. */
const NAV_BUTTON_CLASS =
  "size-7 shrink-0 items-center justify-center rounded-[7px] text-text-secondary hover:bg-bg-input cursor-pointer touch:size-11 touch:rounded-[11px]";

export default function SettingsModal({ open, onClose, initialSection, initialView }: SettingsModalProps) {
  const { t, i18n } = useTranslation();
  const isNarrow = useIsNarrow();
  const [activeSection, setActiveSection] = useState<SettingsSection | null>(() => initialLevel(initialSection));
  const [activeView, setActiveView] = useState<SettingsView | undefined>(initialView);
  const [toolsPreview, setToolsPreview] = useState<ToolsPreviewState | null>(null);
  const [passiveVocabPreview, setPassiveVocabPreview] = useState<PassiveVocabPreviewState | null>(null);
  const { settings, loading, refresh, save, saveBulk } = useSettings();
  const modalRef = useRef<HTMLDivElement>(null);
  const paneRef = useRef<HTMLDivElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const previewRef = useRef<HTMLElement>(null);
  const previewCloseRef = useRef<HTMLButtonElement>(null);
  const previewPreviousFocusRef = useRef<HTMLElement | null>(null);
  const previewDismissRef = useRef<(() => void) | null>(null);
  const overlayPreviewRef = useRef(false);
  const subPageBackRef = useRef<(() => void) | null>(null);
  const levelBackRef = useRef<(() => void) | null>(null);
  const toolsNavigationGuardRef = useRef<((action: () => void) => void) | null>(null);
  const onCloseRef = useRef(onClose);
  const [isXlViewport, setIsXlViewport] = useState(() => window.matchMedia(XL_PREVIEW_QUERY).matches);
  // One docked pane, whichever section raised it: a third column at xl, an
  // overlay below that.
  const previewOpen = toolsPreview !== null || passiveVocabPreview !== null;
  const dismissPreview = toolsPreview?.onDismiss ?? passiveVocabPreview?.onDismiss ?? null;
  const overlayPreviewOpen = previewOpen && !isXlViewport;
  // Which preview, if any, Escape belongs to. Below xl the pane covers the page
  // and is a genuine overlay, so it always goes first. Docked at xl it is page
  // content: the card designer's preview is opt-in and still claims Escape, but
  // a preview a sub-page opened by itself must not swallow the way out.
  const escapePreviewDismiss = overlayPreviewOpen ? dismissPreview : toolsPreview?.onDismiss ?? null;
  const setSubPageBack = useCallback((back: (() => void) | null) => {
    subPageBackRef.current = back;
  }, []);
  const setToolsNavigationGuard = useCallback((guard: ((action: () => void) => void) | null) => {
    toolsNavigationGuardRef.current = guard;
  }, []);
  // A form that only counts once saved, holding something half filled in
  // (`settings/unsaved-forms.ts`): leaving asks first.
  const unsavedFormsRef = useRef(new Map<string, UnsavedForm>());
  const [formGuard, setFormGuard] = useState<{ form: UnsavedForm; action: () => void } | null>(null);
  const guarded = useCallback((action: () => void) => {
    if (toolsNavigationGuardRef.current) {
      toolsNavigationGuardRef.current(action);
      return;
    }
    const form = waitingForm(unsavedFormsRef);
    if (form) setFormGuard({ form, action });
    else action();
  }, []);
  const requestClose = useCallback(() => {
    guarded(() => onCloseRef.current());
  }, [guarded]);
  // Left-edge swipe on the narrow modal — the touch spelling of the nav bar's
  // ⟨, walking the same layers Escape does below: a settings sub-page first,
  // then a pushed section, then the modal itself. Off while an overlay
  // preview covers the modal: the preview owns the screen, and its own
  // dismissal is a button, not an edge.
  const { ref: modalSwipeRef, pointerHandlers: modalSwipeHandlers } = useEdgeSwipeBack<HTMLDivElement>({
    enabled: open && isNarrow && !overlayPreviewOpen,
    onBack: () => {
      const dismiss = previewDismissRef.current;
      const back = subPageBackRef.current;
      const popLevel = levelBackRef.current;
      if (dismiss) {
        dismiss();
      } else if (back) {
        back();
      } else if (popLevel) {
        popLevel();
      } else {
        requestClose();
      }
    },
  });
  /** Open a pane — a home's entry, a tab, a row of 高级. Guarded like any other navigation. */
  const requestPane = (target: { section: SettingsSection; view?: SettingsView }) => {
    if (target.section === activeSection && (target.view ?? defaultViewOf(target.section)) === (activeView ?? defaultViewOf(target.section))) return;
    guarded(() => {
      setActiveSection(target.section);
      setActiveView(target.view);
    });
  };
  /** Pop back to the root list — the same guard the close button goes through. */
  const requestRoot = useCallback(() => {
    guarded(() => {
      setActiveSection(null);
      setActiveView(undefined);
    });
  }, [guarded]);

  /** Back to 高级's list from one of its panes. */
  const requestAdvanced = useCallback(() => {
    guarded(() => {
      setActiveSection("advanced");
      setActiveView(undefined);
    });
  }, [guarded]);

  // Toast state
  const [showToast, setShowToast] = useState(false);
  const [toastMessage, setToastMessage] = useState("");
  const toastTimeout = useRef<ReturnType<typeof setTimeout>>(undefined);
  const showSavedToast = (msg = t("settings.saved")) => {
    if (toastTimeout.current) clearTimeout(toastTimeout.current);
    setToastMessage(msg);
    setShowToast(true);
    toastTimeout.current = setTimeout(() => setShowToast(false), 1500);
  };

  useEffect(() => {
    if (open) setActiveSection(initialLevel(initialSection));
  }, [open, initialSection]);

  useEffect(() => {
    if (open) setActiveView(initialView);
  }, [open, initialView]);

  useEffect(() => {
    if (!open || activeSection !== "tools") setToolsPreview(null);
  }, [activeSection, open]);

  useEffect(() => {
    if (!open || activeSection !== "reading") setPassiveVocabPreview(null);
  }, [activeSection, open]);

  useEffect(() => {
    const query = window.matchMedia(XL_PREVIEW_QUERY);
    const handleChange = (event: MediaQueryListEvent) => setIsXlViewport(event.matches);
    setIsXlViewport(query.matches);
    query.addEventListener("change", handleChange);
    return () => query.removeEventListener("change", handleChange);
  }, []);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    previewDismissRef.current = escapePreviewDismiss;
    overlayPreviewRef.current = overlayPreviewOpen;
  }, [escapePreviewDismiss, overlayPreviewOpen]);

  useEffect(() => {
    // A pane opened from 高级's list steps back to that list first, on either
    // layout; after that the narrow layout pops to the root list.
    const inAdvancedPane = activeSection !== null
      && activeSection !== "advanced"
      && homeOf(activeSection, activeView).layout === "list";
    levelBackRef.current = inAdvancedPane
      ? requestAdvanced
      : isNarrow && activeSection !== null ? requestRoot : null;
  }, [isNarrow, activeSection, activeView, requestRoot, requestAdvanced]);

  useEffect(() => {
    if (!open) return;
    previousFocusRef.current = document.activeElement as HTMLElement | null;
    const modal = modalRef.current;
    window.requestAnimationFrame(() => {
      focusFirstElement(modal);
    });
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        // Layered, outermost first: an overlay preview, then a settings
        // sub-page, then a pushed section on the narrow layout, then the
        // modal itself. Every step past the first goes through the
        // unsaved-changes guard, which is why none of them call setState here.
        const dismiss = previewDismissRef.current;
        const back = subPageBackRef.current;
        const popLevel = levelBackRef.current;
        if (dismiss) {
          dismiss();
        } else if (back) {
          back();
        } else if (popLevel) {
          popLevel();
        } else {
          requestClose();
        }
        return;
      }
      if (e.key !== "Tab" || !modal) return;
      // An overlay preview is a layer on top of the modal, so the ring narrows
      // to it while it is up.
      trapTabKey(e, overlayPreviewRef.current ? previewRef.current : modal, { parkWhenEmpty: true });
    };
    document.addEventListener("keydown", handler);
    return () => {
      document.removeEventListener("keydown", handler);
      previousFocusRef.current?.focus();
      previousFocusRef.current = null;
    };
  }, [open, requestClose]);

  useEffect(() => {
    if (!overlayPreviewOpen) return;
    previewPreviousFocusRef.current = document.activeElement as HTMLElement | null;
    const animationFrame = window.requestAnimationFrame(() => previewCloseRef.current?.focus());
    return () => {
      window.cancelAnimationFrame(animationFrame);
      const previousFocus = previewPreviousFocusRef.current;
      previewPreviousFocusRef.current = null;
      if (previousFocus?.isConnected) previousFocus.focus();
    };
  }, [overlayPreviewOpen]);

  // AI save state (must be before early return)
  const [aiDirty, setAiDirty] = useState(false);
  const aiSaveRef = useRef<(() => void) | null>(null);

  // The two root-list values that are not in `settings`: whether a model is
  // set up, and whether iCloud sync is on. Asked each time the list shows, so
  // coming back from 对话模型 after adding one shows it at once.
  const atNarrowRoot = open && isNarrow && activeSection === null;
  const [modelsReady, setModelsReady] = useState<boolean | null>(null);
  const [syncOn, setSyncOn] = useState<boolean | null>(null);
  useEffect(() => {
    if (!atNarrowRoot) return;
    let live = true;
    invoke<{ enabled: boolean }[]>("ai_list_profiles")
      .then((profiles) => { if (live) setModelsReady(profiles.some((profile) => profile.enabled)); })
      .catch(() => {});
    if (platform.syncMethod !== "none") {
      invoke<{ sync_enabled: boolean }>("sync_status")
        .then((status) => { if (live) setSyncOn(status.sync_enabled); })
        .catch(() => {});
    }
    return () => { live = false; };
  }, [atNarrowRoot]);

  // Switching section: the new pane rises (or drops) 10px into place, by
  // whether its entry sits below or above the last one in the sidebar.
  const paneIndex = availableHomes(isPaneAvailable).findIndex((home) => home.id === (activeSection ? homeOf(activeSection, activeView).id : "general"));
  const lastPaneIndex = useRef(paneIndex);
  useLayoutEffect(() => {
    const previous = lastPaneIndex.current;
    lastPaneIndex.current = paneIndex;
    const pane = paneRef.current;
    if (!pane || previous === paneIndex || previous < 0 || paneIndex < 0 || prefersReducedMotion()) return;
    const offset = paneIndex > previous ? 10 : -10;
    pane.animate(
      [{ opacity: 0, transform: `translateY(${offset}px)` }, { opacity: 1, transform: "none" }],
      { duration: 240, easing: motionEasing("spring-smooth") },
    );
  }, [paneIndex]);

  const presence = usePresence(open);
  if (!presence.mounted) return null;

  // One list of homes for both surfaces — the desktop sidebar and the phone's
  // root list — read off `settings-sections`, so an entry cannot exist on one
  // and be missing from the other. What stays here is the translation and the
  // platform question.
  const homes = availableHomes(isPaneAvailable);
  // Above `md:` there is always a pane; the root list is the narrow layout's
  // alone, so the desktop dialog keeps opening on 通用 with nothing asked for.
  const desktopSection: SettingsSection = activeSection ?? "general";
  const currentSection = isNarrow ? activeSection : desktopSection;
  const currentHome: SettingsHome | null = currentSection
    ? homes.find((home) => home.id === homeOf(currentSection, activeView).id) ?? null
    : null;
  const currentPane = currentSection ? paneOf(currentSection, activeView) : undefined;
  /** Inside 高级, on one of its rows (not the list itself). */
  const inListPane = currentHome?.layout === "list" && currentSection !== "advanced";

  // A home's panes are tabs, and tabs are a segmented control (S1/S5): tone
  // alone marks the one on screen, the same as every other single choice.
  const paneKey = (pane: SettingsPane) => `${pane.section}:${pane.view ?? ""}`;
  const paneTabs = currentHome?.layout === "tabs" && currentHome.panes.length > 1 ? (
    <Segmented
      label={t(currentHome.labelKey)}
      fill={isNarrow}
      className={isNarrow ? "mb-1" : "mb-4"}
      value={currentPane ? paneKey(currentPane) : ""}
      onChange={(key) => {
        const pane = currentHome.panes.find((candidate) => paneKey(candidate) === key);
        if (pane) requestPane(pane);
      }}
      options={currentHome.panes.map((pane) => ({ value: paneKey(pane), label: t(pane.labelKey) }))}
    />
  ) : null;

  const advancedHome = homes.find((home) => home.id === "advanced");
  const advancedList = advancedHome ? (
    // A group block like every other pane's rows (S4), not a white outlined card.
    <div className="mt-3 overflow-hidden rounded-xl bg-bg-muted px-1">
      {advancedHome.panes.map((pane) => {
        const Icon = pane.icon;
        return (
          <button
            key={`${pane.section}:${pane.view ?? ""}`}
            type="button"
            onClick={() => requestPane(pane)}
            data-haptic="light"
            data-press="none"
            className="flex w-full cursor-pointer items-center gap-3 rounded-lg border-b border-border-light px-3 py-2.5 text-left last:border-b-0 hover:bg-bg-input active:bg-bg-input touch:py-3"
          >
            <Icon className="size-4 shrink-0 text-text-muted touch:size-[18px]" />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-callout font-medium text-text-primary touch:text-subhead">{t(pane.labelKey)}</span>
              {pane.subtitleKey && (
                <span className="block truncate text-caption text-text-muted touch:text-body">{t(pane.subtitleKey)}</span>
              )}
            </span>
            <ChevronRight className="size-3.5 shrink-0 text-text-muted/55 touch:size-4" />
          </button>
        );
      })}
    </div>
  ) : null;

  const settingsProps = { settings, loading, refresh, save, saveBulk, showSavedToast };

  /**
   * Wrapped per section rather than once around the modal: the sidebar, the
   * close button and the whole app behind them stay usable when one panel
   * dies, and the section id as the reset key means picking another section
   * clears the failure without the user pressing anything.
   */
  const renderContent = (section: SettingsSection): ReactNode => (
    <ErrorBoundary
      scope="region"
      resetKey={section}
      onDismiss={requestClose}
      dismissLabel={t("errorBoundary.closeSettings")}
    >
      <UnsavedFormsContext.Provider value={unsavedFormsRef}>
        {renderSection(section)}
      </UnsavedFormsContext.Provider>
    </ErrorBoundary>
  );

  const finishFormGuard = (action: () => void) => {
    setFormGuard(null);
    action();
  };
  const formGuardDialog = (
    <Presence>{formGuard && (
      <ConfirmDialog
        title={t("settings.unsaved.title", { name: formGuard.form.name })}
        description={t("settings.unsaved.description")}
        primaryLabel={formGuard.form.saveLabel ?? t("common.save")}
        primaryDisabled={!formGuard.form.canSave}
        onPrimary={() => {
          void Promise.resolve(formGuard.form.save()).then((saved) => {
            if (saved) finishFormGuard(formGuard.action);
            else setFormGuard(null);
          });
        }}
        secondaryLabel={t("settings.unsaved.discard")}
        onSecondary={() => {
          formGuard.form.discard();
          finishFormGuard(formGuard.action);
        }}
        tertiaryLabel={t("settings.unsaved.keepEditing")}
        onTertiary={() => setFormGuard(null)}
      />
    )}</Presence>
  );

  const renderSection = (section: SettingsSection): ReactNode => {
    switch (section) {
      case "general": return <GeneralSettings {...settingsProps} />;
      // 用户画像, a tab of AI. Renders the same full-page component it always
      // has (docs/impls/archive/home-ia-consolidation.md step 2), header included.
      case "personal": return <ProfileContent embedded />;
      case "reading": return (
        <ReadingSettings
          {...settingsProps}
          initialView={activeView}
          onConfigureAi={() => requestPane({ section: "services", view: "models" })}
          onPassiveVocabPreviewChange={setPassiveVocabPreview}
          onSubPageChange={setSubPageBack}
        />
      );
      case "learning": return <LearningSettings {...settingsProps} />;
      case "services": return (
        <ServicesSettings
          {...settingsProps}
          onDirtyChange={setAiDirty}
          onSaveRef={(fn) => { aiSaveRef.current = fn; }}
          initialView={activeView}
          onSubPageChange={setSubPageBack}
        />
      );
      case "autoAnalysis": return <AutoAnalysisSettings />;
      case "tools": return (
        <ToolsSettings
          {...settingsProps}
          view={(activeView ?? defaultViewOf("tools")) as ToolsView}
          onPreviewChange={setToolsPreview}
          onNavigationGuardChange={setToolsNavigationGuard}
        />
      );
      case "library": return <LibrarySettings {...settingsProps} />;
      case "mcp": return <McpSettings {...settingsProps} />;
      case "about": return <AboutSettings />;
      case "advanced": return advancedList;
    }
  };

  const saveAction = (
    <button
      onClick={() => aiSaveRef.current?.()}
      disabled={!aiDirty}
      className={`text-body font-medium px-3 py-1 rounded-lg cursor-pointer transition-colors ${
        aiDirty
          ? "text-accent-text hover:bg-accent-bg"
          : "text-text-muted/40 cursor-default"
      }`}
    >
      {t("common.save")}
    </button>
  );

  if (isNarrow) {
    const rootGroups = SETTINGS_HOME_GROUPS
      .map((ids) => homes.filter((home) => ids.includes(home.id)))
      .filter((group) => group.length > 0);
    // Only the summaries already sitting in `settings` — the asynchronous ones
    // (last sync, source count, provider status) arrive with their own stages.
    const rowValue = (home: SettingsHome): string | undefined => {
      if (home.id === "general") {
        const language = settings.language || i18n.language;
        return LANGUAGE_OPTIONS.find((option) => option.value === language)?.label;
      }
      if (home.id === "ai" && modelsReady !== null) {
        return t(modelsReady ? "settings.rootValue.modelsConnected" : "settings.rootValue.modelsNone");
      }
      if (home.id === "library" && syncOn !== null) {
        return t(syncOn ? "settings.rootValue.syncOn" : "settings.rootValue.syncOff");
      }
      return undefined;
    };

    const atRoot = activeSection === null;
    // A row of 高级 is titled with its own name; everything else with its home's.
    const title = atRoot || !currentHome
      ? t("settings.title")
      : inListPane && currentPane
        ? t(currentPane.labelKey)
        : t(currentHome.labelKey);

    return (
      <PresenceLayer presence={presence}>
        <div
          ref={modalRef}
          role="dialog"
          aria-modal="true"
          aria-label={t("settings.title")}
          tabIndex={-1}
          className={`motion-scrim fixed inset-0 z-(--layer-screen) flex flex-col pl-safe-left pr-safe-right ${
            atRoot ? "bg-bg-page" : "bg-bg-surface"
          }`}
        >
          {/* The swipe slides this wrapper, not the fixed root: the root keeps
              painting the modal's background behind the drag, so a level pop
              reveals settings surface rather than the page under the modal. */}
          <div className="flex min-h-0 flex-1 flex-col" ref={modalSwipeRef} {...modalSwipeHandlers}>
            {/* Nav bar. The root list carries its own grey page colour up to the
                top edge under a finger; a narrow window keeps the ruled bar it
                shares with every other level. */}
            <div
              className={`shrink-0 pt-safe-top ${
                atRoot
                  ? "border-b border-border bg-bg-surface touch:border-b-0 touch:bg-transparent"
                  : "border-b border-border bg-bg-surface"
              }`}
            >
              <div className="flex items-center gap-1 px-3 pb-2.5">
                <button
                  type="button"
                  onClick={atRoot ? requestClose : inListPane ? requestAdvanced : requestRoot}
                  aria-label={atRoot ? t("common.close") : t("common.back")}
                  title={atRoot ? t("common.close") : t("common.back")}
                  className={`${NAV_BUTTON_CLASS} ${atRoot ? "hidden touch:flex" : "flex"}`}
                >
                  <ChevronLeft className="size-4 touch:size-[22px]" />
                </button>
                <h2 className="min-w-0 flex-1 truncate pl-1 text-title font-semibold tracking-[-0.3px] text-text-primary touch:text-headline">
                  {title}
                </h2>
                {activeSection === "services" && saveAction}
                <button
                  type="button"
                  onClick={requestClose}
                  aria-label={t("common.close")}
                  title={t("common.close")}
                  className={`${NAV_BUTTON_CLASS} flex touch:hidden`}
                >
                  <X className="size-4" />
                </button>
              </div>
            </div>

            {/* `overflow-x-hidden` is not decoration: a scroller that only asks
                for vertical scrolling still computes `overflow-x: auto`, so any
                panel that misjudges the shell's padding by a few pixels turns
                the whole settings page into a sideways-scrolling web page. */}
            {/* The inset alone leaves the last row of every page ending exactly
                on the home-indicator strip — legible, but it reads as a page that
                got cut off rather than one that finished. A gutter past the inset
                is what makes "this is the end" visible. */}
            <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden pb-[calc(var(--spacing-safe-bottom)+1.5rem)]">
              {activeSection === null ? (
                <div className="px-4 pt-3.5">
                  {rootGroups.map((group) => (
                    <div key={group[0].id}>
                      <div className={ROOT_CARD_CLASS}>
                        {group.map((home) => {
                          // The skeleton is the finished layout with the words
                          // taken out, so nothing moves when SQLite answers.
                          if (loading) {
                            return (
                              <div key={home.id} className={ROOT_ROW_CLASS} aria-hidden="true">
                                <span
                                  className="h-3 rounded-md bg-bg-input"
                                  style={{ width: home.skeletonWidth }}
                                />
                              </div>
                            );
                          }
                          const Icon = home.icon;
                          const value = rowValue(home);
                          return (
                            <button
                              key={home.id}
                              type="button"
                              onClick={() => requestPane(homeEntry(home))}
                              data-haptic="light"
                              data-press="none"
                              className={`${ROOT_ROW_CLASS} cursor-pointer hover:bg-bg-input active:bg-bg-input`}
                            >
                              {/* Exception to the shape scale: a coloured icon tile, cornered like
                                  the app-icon squares in System Settings, not like a control. */}
                              <span
                                aria-hidden="true"
                                className="flex size-6 shrink-0 items-center justify-center rounded-[6px] text-white touch:size-[30px] touch:rounded-[8px]"
                                style={{ backgroundColor: home.tile }}
                              >
                                <Icon className="size-3.5 touch:size-[18px]" strokeWidth={2.1} />
                              </span>
                              <span className="truncate">{t(home.labelKey)}</span>
                              <span className="ml-auto max-w-[150px] truncate pl-2 text-body font-normal text-text-muted touch:text-callout">
                                {value}
                              </span>
                              <ChevronRight className="size-3.5 shrink-0 text-text-muted/55 touch:size-4" />
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="px-4">
                  {paneTabs && <div className="pt-3">{paneTabs}</div>}
                  {renderContent(activeSection)}
                </div>
              )}
            </div>
          </div>

          <Presence>{showToast && <Toast>{toastMessage}</Toast>}</Presence>
          {formGuardDialog}
        </div>
      </PresenceLayer>
    );
  }

  return (
    <PresenceLayer presence={presence}>
      <div
        className="motion-scrim fixed inset-0 z-(--layer-screen) flex items-center justify-center bg-overlay"
        onClick={(e) => {
          if (e.target === e.currentTarget) requestClose();
        }}
      >
        <div
          ref={modalRef}
          role="dialog"
          aria-modal="true"
          aria-label={t("settings.title")}
          tabIndex={-1}
          className={`motion-dialog surface-dialog relative flex max-h-[760px] overflow-hidden ${
            previewOpen
              ? "w-[min(780px,calc(100vw_-_32px))] xl:w-[min(1400px,calc(100vw_-_32px))]"
              : "w-[min(780px,calc(100vw_-_32px))]"
          }`}
          style={{
            height: "min(80dvh, 760px)",
            minHeight: "min(480px, calc(100dvh - 32px))",
          }}
        >
          <div
            inert={overlayPreviewOpen ? true : undefined}
            aria-hidden={overlayPreviewOpen ? true : undefined}
            className="flex shrink-0 flex-col overflow-hidden sm:flex-row"
            style={{ width: "min(780px, calc(100vw - 32px))" }}
          >
            {/* Sidebar */}
            <div className="max-h-[148px] shrink-0 overflow-y-auto bg-bg-muted sm:m-2 sm:max-h-none sm:w-[224px] sm:rounded-[var(--radius-card)]">
              <p className="text-body font-semibold text-text-primary px-4 pt-4 pb-2">
                {t("settings.title")}
              </p>
              <nav className="relative grid grid-cols-2 gap-0.5 px-2 pb-2 sm:flex sm:flex-col sm:pb-0">
                <SlidingIndicator
                  activeSelector='[aria-current="page"]'
                  watch={currentHome?.id}
                  className="rounded-[var(--radius-item)] bg-accent-bg"
                />
                {homes.map((home) => {
                  const Icon = home.icon;
                  const isActive = currentHome?.id === home.id;
                  // Same two groups as the phone's root list: a rule above 高级.
                  const startsGroup = SETTINGS_HOME_GROUPS.some((ids, index) => index > 0 && ids[0] === home.id);
                  return (
                    <div key={home.id} className="contents">
                      {startsGroup && (
                        <div aria-hidden="true" className="col-span-2 mx-2 my-2 h-px bg-border sm:mx-3" />
                      )}
                      <button
                        onClick={() => requestPane(homeEntry(home))}
                        aria-current={isActive ? "page" : undefined}
                        className={`relative flex h-[44px] w-full cursor-pointer items-center gap-2 rounded-[var(--radius-item)] px-2 text-left transition-colors sm:h-[56px] sm:gap-3 sm:px-3 ${
                          isActive ? "" : "hover:bg-bg-input"
                        }`}
                      >
                        <Icon
                          size={16}
                          className={`shrink-0 ${isActive ? "text-accent-text" : "text-text-muted"}`}
                        />
                        <div className="flex-1 min-w-0">
                          <p className={`text-callout font-medium leading-[20px] tracking-[-0.15px] ${
                            isActive ? "text-accent-text" : "text-text-secondary"
                          }`}>
                            {t(home.labelKey)}
                          </p>
                          <p className={`hidden text-caption font-medium leading-[16px] tracking-[0.06px] truncate sm:block ${
                            isActive ? "text-accent-text/60" : "text-text-muted"
                          }`}>
                            {t(home.subtitleKey)}
                          </p>
                        </div>
                        <ChevronRight
                          size={14}
                          className={`shrink-0 ${isActive ? "text-accent-text" : "text-text-muted/40"}`}
                        />
                      </button>
                    </div>
                  );
                })}
              </nav>
            </div>

            {/* Content */}
            <div className="flex min-w-0 flex-1 flex-col">
              {/* Header actions */}
              <div className="flex items-center justify-end gap-2 pr-3 pt-3">
                {desktopSection === "services" && saveAction}
                <button
                  onClick={requestClose}
                  aria-label={t("common.close")}
                  title={t("common.close")}
                  className="size-7 flex items-center justify-center rounded-full bg-bg-input hover:bg-border cursor-pointer"
                >
                  <X size={16} className="text-text-muted" />
                </button>
              </div>

              {/* Scrollable content */}
              <div
                ref={paneRef}
                className="settings-pane flex-1 overflow-y-scroll px-6 pb-4"
                style={{ scrollbarGutter: "stable" }}
              >
                {/* Pane header — the title and a little room, no rule:
                    the grouped rows below set themselves apart. Suppressed for
                    About, which leads with its centered identity card. A row of
                    高级 is titled with its own name and a way back to the list;
                    a home with tabs carries them under the title. */}
                {desktopSection !== "about" && currentHome && (
                  <div className="flex flex-col gap-1">
                    {inListPane && (
                      <button
                        type="button"
                        onClick={requestAdvanced}
                        className="-ml-1 mb-1 flex w-fit cursor-pointer items-center gap-0.5 rounded-md px-1 py-0.5 text-caption font-medium text-text-muted hover:bg-bg-input hover:text-text-primary"
                      >
                        <ChevronLeft size={14} />
                        {t(currentHome.labelKey)}
                      </button>
                    )}
                    {/* No subtitle: the sidebar already says it (S5). */}
                    <h3 className="text-title font-semibold text-text-primary">
                      {inListPane && currentPane ? t(currentPane.labelKey) : t(currentHome.labelKey)}
                    </h3>
                    <div className={paneTabs ? "mt-2" : "mt-1"} />
                  </div>
                )}
                {paneTabs}

                {renderContent(desktopSection)}
              </div>
            </div>
          </div>

          {previewOpen && (
            <aside
              ref={previewRef}
              role={overlayPreviewOpen ? "dialog" : undefined}
              aria-modal={overlayPreviewOpen ? true : undefined}
              aria-label={toolsPreview ? t("settings.tools.preview") : t("settings.passiveVocab.preview")}
              tabIndex={overlayPreviewOpen ? -1 : undefined}
              className="absolute inset-y-0 left-0 right-0 z-20 flex min-h-0 flex-col overflow-hidden border-l border-border bg-bg-surface p-4 shadow-[-12px_0_30px_rgba(60,45,20,0.12)] md:left-auto md:w-[min(680px,calc(100vw_-_260px))] xl:static xl:z-auto xl:min-w-[420px] xl:flex-1 xl:shadow-none"
              style={{ scrollbarGutter: "stable" }}
            >
              <div className="mb-2 flex shrink-0 justify-end">
                <button
                  ref={previewCloseRef}
                  type="button"
                  onClick={() => dismissPreview?.()}
                  aria-label={t("common.close")}
                  title={t("common.close")}
                  className="flex size-7 items-center justify-center rounded-full text-text-muted hover:bg-bg-input"
                >
                  <X size={16} />
                </button>
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto">
                {toolsPreview ? (
                  <CardPreview
                    kind={toolsPreview.kind}
                    config={toolsPreview.config}
                    explanationLanguage={toolsPreview.explanationLanguage}
                    targetLanguage={toolsPreview.targetLanguage}
                    learnerLevel={toolsPreview.learnerLevel}
                    explanationMode={toolsPreview.explanationMode}
                    showMenu={toolsPreview.showMenu}
                    lastTouched={toolsPreview.lastTouched}
                    testText={toolsPreview.testText}
                    testNonce={toolsPreview.testNonce}
                    customActionTest={toolsPreview.customActionTest}
                  />
                ) : passiveVocabPreview ? (
                  <PassiveVocabPreview style={passiveVocabPreview.style} limit={passiveVocabPreview.limit} />
                ) : null}
              </div>
            </aside>
          )}
        </div>

        {/* Toast */}
        <Presence>{showToast && (
          <Toast>{toastMessage}</Toast>
        )}</Presence>
        {formGuardDialog}
      </div>
    </PresenceLayer>
  );
}
