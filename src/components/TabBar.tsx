import { useLayoutEffect } from "react";
import SlidingIndicator from "./ui/SlidingIndicator";
import { useTranslation } from "react-i18next";
import { Search } from "./icons.ts";
import { memoRowBadgeCount } from "./sidebar-badges";
import { openCommandPalette } from "./library-actions";
import { WORKSPACES } from "./workspaces";
import FitLabel from "./ui/FitLabel";

interface TabBarProps {
  activeFilter: string;
  onFilterChange: (filter: string) => void;
  dueForReviewCount: number;
}

/** The bar's height, and the round search button's diameter. */
const BAR_HEIGHT_PX = 62;
/** Clear air between the bar's top and the last row of a page scrolled to its end. */
const BAR_GAP_PX = 12;
/**
 * Where the bar's bottom edge sits. On a phone with a home indicator the bar
 * rides inside the indicator's band, the way the system's own floating tab bar
 * does, rather than stacking on top of it; on one without (or in a narrow
 * desktop window) it keeps a 12px margin from the edge. Android's three-button
 * navigation bar is not a band to ride in — its buttons take taps — so the
 * Android shell sets `--native-bottom-overlap` to 0 there and the bar sits
 * above it (`services/android-shell.ts`).
 */
const BAR_BOTTOM = "max(12px, calc(var(--spacing-safe-bottom) - var(--native-bottom-overlap, 12px)))";
const CLEARANCE = `calc(${BAR_BOTTOM} + ${BAR_HEIGHT_PX + BAR_GAP_PX}px)`;

/**
 * The phone's navigation: the desktop `NavRail`'s five workspaces as one
 * floating glass bar at the foot of the screen, and a round search button
 * beside it that opens the same command palette as ⌘K. Narrow layouts only;
 * `Home` decides.
 *
 * While it is on screen it publishes its footprint as `--tabbar-clearance` on
 * the root element, so every scrolling page (and anything else pinned to the
 * bottom) can leave room for it without knowing its numbers. Root rather than
 * the page's own element because toasts and menus render outside the page.
 */
export default function TabBar({ activeFilter, onFilterChange, dueForReviewCount }: TabBarProps) {
  const { t } = useTranslation();

  useLayoutEffect(() => {
    const root = document.documentElement;
    root.style.setProperty("--tabbar-clearance", CLEARANCE);
    return () => { root.style.removeProperty("--tabbar-clearance"); };
  }, []);

  return (
    <>
    {/* The page fades out behind the bar rather than running into it: the
        same edge fade as the status bar's (`.edge-fade-bottom`), ~130px with
        the home indicator. */}
    <div aria-hidden="true" className="edge-fade-bottom fixed inset-x-0 bottom-0 z-30 h-[calc(var(--spacing-safe-bottom)+96px)] [--edge-fade-solid:calc(var(--spacing-safe-bottom)+12px)]" />
    <div
      className="pointer-events-none fixed inset-x-0 z-30 flex items-end gap-2.5 pl-[max(16px,var(--spacing-safe-left))] pr-[max(16px,var(--spacing-safe-right))]"
      style={{ bottom: BAR_BOTTOM }}
    >
      <nav
        aria-label={t("nav.label")}
        className="glass-bar pointer-events-auto relative flex min-w-0 flex-1 items-stretch rounded-full p-1"
        style={{ height: BAR_HEIGHT_PX, viewTransitionName: "tab-bar" }}
      >
        <SlidingIndicator activeSelector='[aria-current="page"]' watch={activeFilter} className="rounded-full bg-text-primary/[0.07]" />
        {WORKSPACES.map(({ filter, labelKey, icon: Icon, owns }) => {
          const current = owns(activeFilter);
          const badge = filter === "vocab" ? memoRowBadgeCount("vocab", dueForReviewCount) : null;
          const label = t(labelKey);
          return (
            <button
              key={filter}
              type="button"
              data-haptic="select"
              aria-current={current ? "page" : undefined}
              aria-label={badge !== null ? `${label} · ${t("sidebar.dueForReviewBadge", { count: badge })}` : undefined}
              onClick={() => onFilterChange(filter)}
              className={`relative flex flex-1 cursor-pointer flex-col items-center justify-center gap-[2px] rounded-full text-micro font-semibold transition-colors duration-[var(--motion-instant)] ${
                current ? "text-accent-text" : "text-text-primary"
              }`}
            >
              <Icon size={22} strokeWidth={current ? 2.1 : 1.8} aria-hidden="true" />
              <FitLabel maxPx={11} className="px-0.5">{label}</FitLabel>
              {badge !== null && (
                <span aria-hidden="true" className="absolute right-[calc(50%-15px)] top-[7px] size-2 rounded-full bg-accent" />
              )}
            </button>
          );
        })}
      </nav>
      <button
        type="button"
        data-haptic="select"
        onClick={openCommandPalette}
        aria-label={t("nav.search")}
        className="glass-bar pointer-events-auto flex shrink-0 cursor-pointer items-center justify-center rounded-full text-text-primary"
        style={{ width: BAR_HEIGHT_PX, height: BAR_HEIGHT_PX }}
      >
        <Search size={22} strokeWidth={1.9} aria-hidden="true" />
      </button>
    </div>
    </>
  );
}
