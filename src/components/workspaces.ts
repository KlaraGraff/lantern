import {
  BarChart3,
  GraduationCap,
  House,
  MessageCircleQuestion,
  NotebookPen,
  type IconComponent,
} from "./icons.ts";
import { isShelfFilter } from "./library-actions";

export interface Workspace {
  /** The filter a click selects. */
  filter: string;
  labelKey: string;
  icon: IconComponent;
  /** Whether a filter belongs to this workspace — the library owns every shelf filter. */
  owns: (filter: string) => boolean;
}

/**
 * The library window's five workspaces, in order. One list for both ways of
 * getting around: the desktop's `NavRail` and the phone's `TabBar` read it, so
 * the two can never disagree about what there is or what it is called.
 */
export const WORKSPACES: readonly Workspace[] = [
  { filter: "all", labelKey: "nav.library", icon: House, owns: isShelfFilter },
  { filter: "vocab", labelKey: "nav.learn", icon: GraduationCap, owns: (f) => f === "vocab" },
  { filter: "notes", labelKey: "sidebar.notes", icon: NotebookPen, owns: (f) => f === "notes" },
  { filter: "qa", labelKey: "sidebar.qa", icon: MessageCircleQuestion, owns: (f) => f === "qa" },
  { filter: "stats", labelKey: "nav.stats", icon: BarChart3, owns: (f) => f === "stats" },
];
