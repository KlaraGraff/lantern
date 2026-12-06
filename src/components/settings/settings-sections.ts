import {
  Globe,
  BookOpen,
  AiMark,
  GraduationCap,
  Highlighter,
  Library,
  Info,
  Terminal,
  SlidersHorizontal,
  Volume2,
  MessagesSquare,
  UserRound,
  Radar,
  ScanText,
  LayoutPanelTop,
  MousePointer2,
  Keyboard,
  Type,
  Lightbulb,
  type IconComponent,
} from "../icons.ts";
import type { SettingsSection, SettingsView } from "../settings-destination";
import { platform } from "../../services/platform.ts";

/**
 * What the reader sees when they open Settings: seven entries, the same on the
 * desktop sidebar and the phone's root list. The 11-27 audit counted ten
 * sections, two of them with four tabs each — every one a question put to every
 * reader. Now the five things people come to change (通用, 阅读, 学习, AI, 书库)
 * sit on top, the knobs few people touch wait behind 高级, and 关于 closes the
 * list. Nothing was removed: every page that existed is still one of the panes
 * below.
 *
 * Two layers, kept apart on purpose:
 *  - a *home* is a sidebar/root-list entry (`SETTINGS_HOMES`);
 *  - a *pane* is a page that renders (`SettingsSection` + an optional view).
 *    Deep links and the command palette still address panes, so the reader's
 *    生词辅助 link, the OCR nudge and the rest keep working unchanged.
 */

export type SettingsHomeId = "general" | "reading" | "learning" | "ai" | "library" | "advanced" | "about";

/** One page a home holds. `view` picks a view inside a section that has several. */
export interface SettingsPane {
  readonly section: SettingsSection;
  readonly view?: SettingsView;
  /** The pane's name inside its home (tab label, or 高级 row title). */
  readonly labelKey: string;
  readonly icon: IconComponent;
  /** 高级's list shows one line under each title. */
  readonly subtitleKey?: string;
}

export interface SettingsHome {
  readonly id: SettingsHomeId;
  readonly icon: IconComponent;
  /**
   * The colour of the rounded tile the icon sits on in the narrow root list
   * (white glyph on it). Muted earth tones so the list stays inside 纸灯's
   * palette while each row can still be found by colour alone.
   */
  readonly tile: string;
  readonly labelKey: string;
  readonly subtitleKey: string;
  /**
   * `single`: one pane, shown as is. `tabs`: two or three panes the reader
   * moves between in place. `list`: a page of rows that each open a pane —
   * 高级, whose panes are many and rarely visited.
   */
  readonly layout: "single" | "tabs" | "list";
  readonly panes: readonly SettingsPane[];
  /** Width of this row's loading bar, so the skeleton reads as a list of words. */
  readonly skeletonWidth: number;
}

export const SETTINGS_HOMES: readonly SettingsHome[] = [
  {
    id: "general",
    icon: Globe,
    tile: "#7A7067",
    labelKey: "settings.general.title",
    subtitleKey: "settings.general.subtitle",
    layout: "single",
    panes: [{ section: "general", labelKey: "settings.general.title", icon: Globe }],
    skeletonWidth: 52,
  },
  {
    id: "reading",
    icon: BookOpen,
    tile: "#B4572A",
    labelKey: "settings.reading.title",
    subtitleKey: "settings.reading.subtitle",
    layout: "tabs",
    // Split in three on 12-03 (S5: one page was 31 rows, three and a half screens).
    panes: [
      { section: "reading", view: "typography", labelKey: "settings.reading.tabs.typography", icon: Type },
      { section: "reading", view: "paging", labelKey: "settings.reading.tabs.paging", icon: BookOpen },
      { section: "reading", view: "aids", labelKey: "settings.reading.tabs.aids", icon: Lightbulb },
    ],
    skeletonWidth: 40,
  },
  {
    id: "learning",
    icon: GraduationCap,
    tile: "#4E7A55",
    labelKey: "settings.learning.title",
    subtitleKey: "settings.learning.subtitle",
    layout: "tabs",
    panes: [
      { section: "learning", labelKey: "settings.learning.levelTab", icon: GraduationCap },
      // 单击查词, 离线词典, 双击 and 三击: what happens when you touch a word.
      { section: "tools", view: "interaction", labelKey: "settings.tools.views.interaction", icon: Highlighter },
    ],
    skeletonWidth: 40,
  },
  {
    id: "ai",
    icon: AiMark,
    tile: "#8A6A1F",
    labelKey: "settings.services.shortTitle",
    subtitleKey: "settings.services.shortSubtitle",
    layout: "tabs",
    panes: [
      { section: "services", view: "models", labelKey: "settings.services.views.models", icon: AiMark },
      // How the assistant answers while you read; the models page is only
      // about which models there are and what each one does.
      { section: "services", view: "discussion", labelKey: "settings.services.views.discussion", icon: MessagesSquare },
      { section: "services", view: "speech", labelKey: "settings.services.views.speech", icon: Volume2 },
      // AI reads it before every answer, so it lives with the AI settings.
      { section: "personal", labelKey: "settings.personal.title", icon: UserRound },
    ],
    skeletonWidth: 24,
  },
  {
    id: "library",
    icon: Library,
    tile: "#3E5468",
    labelKey: platform.syncMethod !== "none" ? "settings.library.title" : "settings.library.titleNoSync",
    subtitleKey: platform.syncMethod !== "none" ? "settings.library.subtitle" : "settings.library.subtitleNoSync",
    layout: "single",
    panes: [{
      section: "library",
      labelKey: platform.syncMethod !== "none" ? "settings.library.title" : "settings.library.titleNoSync",
      icon: Library,
    }],
    skeletonWidth: 66,
  },
  {
    id: "advanced",
    icon: SlidersHorizontal,
    tile: "#4A4744",
    labelKey: "settings.advanced.title",
    subtitleKey: "settings.advanced.subtitle",
    layout: "list",
    panes: [
      {
        section: "autoAnalysis",
        labelKey: "settings.autoAnalysis.title",
        subtitleKey: "settings.autoAnalysis.subtitle",
        icon: AiMark,
      },
      {
        section: "tools",
        view: "menu",
        labelKey: "settings.tools.views.menu",
        subtitleKey: "settings.advanced.menuSubtitle",
        icon: MousePointer2,
      },
      {
        section: "tools",
        view: "cards",
        labelKey: "settings.tools.views.cards",
        subtitleKey: "settings.advanced.cardsSubtitle",
        icon: LayoutPanelTop,
      },
      {
        section: "tools",
        view: "bindings",
        labelKey: "settings.tools.views.bindings",
        subtitleKey: "settings.advanced.bindingsSubtitle",
        icon: Keyboard,
      },
      {
        section: "tools",
        view: "markers",
        labelKey: "settings.tools.views.markers",
        subtitleKey: "settings.advanced.markersSubtitle",
        icon: Highlighter,
      },
      {
        section: "services",
        view: "embedding",
        labelKey: "settings.services.views.embedding",
        subtitleKey: "settings.advanced.embeddingSubtitle",
        icon: Radar,
      },
      {
        section: "services",
        view: "ocr",
        labelKey: "settings.services.views.ocr",
        subtitleKey: "settings.advanced.ocrSubtitle",
        icon: ScanText,
      },
      { section: "mcp", labelKey: "settings.mcp.title", subtitleKey: "settings.mcp.subtitle", icon: Terminal },
    ],
    skeletonWidth: 40,
  },
  {
    id: "about",
    icon: Info,
    tile: "#8C8279",
    labelKey: "settings.about.title",
    subtitleKey: "settings.about.subtitle",
    layout: "single",
    panes: [{ section: "about", labelKey: "settings.about.title", icon: Info }],
    skeletonWidth: 38,
  },
];

/** The first two groups of the phone's root list: the five everyday homes, then 高级 and 关于. */
export const SETTINGS_HOME_GROUPS: readonly (readonly SettingsHomeId[])[] = [
  ["general", "reading", "learning", "ai", "library"],
  ["advanced", "about"],
];

/** The view a section opens on when a link names the section alone. */
const DEFAULT_VIEW: Partial<Record<SettingsSection, SettingsView>> = {
  reading: "typography",
  tools: "interaction",
  services: "models",
};

export function defaultViewOf(section: SettingsSection): SettingsView | undefined {
  return DEFAULT_VIEW[section];
}

/**
 * A sub-page shows under the tab it opens from: 生词辅助's page is reached from
 * 阅读辅助, so that tab stays lit while it is open.
 */
const PARENT_VIEW: Partial<Record<SettingsView, SettingsView>> = {
  passiveVocab: "aids",
};

function samePane(pane: SettingsPane, section: SettingsSection, view: SettingsView | undefined): boolean {
  const shown = view ? PARENT_VIEW[view] ?? view : defaultViewOf(section);
  return pane.section === section && (pane.view ?? undefined) === shown;
}

/**
 * Which home a pane belongs to. A view no pane names exactly (阅读's 生词辅助
 * sub-page) belongs wherever its section does. 高级's own list is `advanced`.
 */
export function homeOf(section: SettingsSection, view?: SettingsView): SettingsHome {
  if (section === "advanced") return SETTINGS_HOMES.find((home) => home.id === "advanced")!;
  return SETTINGS_HOMES.find((home) => home.panes.some((pane) => samePane(pane, section, view)))
    ?? SETTINGS_HOMES.find((home) => home.panes.some((pane) => pane.section === section))
    ?? SETTINGS_HOMES[0];
}

/** The pane on screen, if it is one of its home's named panes. */
export function paneOf(section: SettingsSection, view?: SettingsView): SettingsPane | undefined {
  return homeOf(section, view).panes.find((pane) => samePane(pane, section, view));
}

/** Where a home opens: its only or first pane, or 高级's list. */
export function homeEntry(home: SettingsHome): { section: SettingsSection; view?: SettingsView } {
  if (home.layout === "list") return { section: "advanced" };
  const first = home.panes[0];
  return { section: first.section, view: first.view };
}

/**
 * The homes and panes this platform can show. A pane whose section or view is
 * missing here drops out; a home left with no panes drops out with it.
 */
export function availableHomes(
  isAvailable: (pane: SettingsPane) => boolean,
): SettingsHome[] {
  return SETTINGS_HOMES
    .map((home) => ({ ...home, panes: home.panes.filter(isAvailable) }))
    .filter((home) => home.panes.length > 0);
}

/**
 * Per-pane name, icon and subtitle, read by the command palette (which still
 * lists every pane, so typing 「MCP」 or 「OCR」 goes straight there) and by
 * the desktop pane header.
 */
export interface SettingsSectionMeta {
  readonly icon: IconComponent;
  readonly labelKey: string;
  readonly subtitleKey: string;
}

export const SETTINGS_SECTION_ORDER: readonly SettingsSection[] = [
  "general",
  "reading",
  "learning",
  "tools",
  "services",
  "personal",
  "library",
  "advanced",
  "autoAnalysis",
  "mcp",
  "about",
];

export const SETTINGS_SECTIONS: Record<SettingsSection, SettingsSectionMeta> = {
  general: { icon: Globe, labelKey: "settings.general.title", subtitleKey: "settings.general.subtitle" },
  personal: { icon: UserRound, labelKey: "settings.personal.title", subtitleKey: "settings.personal.subtitle" },
  reading: { icon: BookOpen, labelKey: "settings.reading.title", subtitleKey: "settings.reading.subtitle" },
  learning: { icon: GraduationCap, labelKey: "settings.learning.title", subtitleKey: "settings.learning.subtitle" },
  tools: { icon: Highlighter, labelKey: "settings.tools.title", subtitleKey: "settings.tools.subtitle" },
  services: { icon: AiMark, labelKey: "settings.services.shortTitle", subtitleKey: "settings.services.shortSubtitle" },
  autoAnalysis: { icon: AiMark, labelKey: "settings.autoAnalysis.title", subtitleKey: "settings.autoAnalysis.subtitle" },
  library: {
    icon: Library,
    labelKey: platform.syncMethod !== "none" ? "settings.library.title" : "settings.library.titleNoSync",
    subtitleKey: platform.syncMethod !== "none" ? "settings.library.subtitle" : "settings.library.subtitleNoSync",
  },
  advanced: { icon: SlidersHorizontal, labelKey: "settings.advanced.title", subtitleKey: "settings.advanced.subtitle" },
  mcp: { icon: Terminal, labelKey: "settings.mcp.title", subtitleKey: "settings.mcp.subtitle" },
  about: { icon: Info, labelKey: "settings.about.title", subtitleKey: "settings.about.subtitle" },
};
