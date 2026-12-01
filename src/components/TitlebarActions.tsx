import type { ReactNode } from "react";
import { platform } from "../services/platform";

/**
 * A page's top-right buttons. On macOS they move up into the window's top row,
 * level with the traffic lights, with no bar or line of their own — the row is
 * the window's, the way Finder or Music put their toolbar items next to the
 * lights. Everywhere else (Windows draws its own title bar; a phone has a
 * status bar) they stay where the page put them.
 *
 * The page's content area must be the positioning context (`relative`) and the
 * scroller between them must not be, so the buttons hold still while the page
 * scrolls underneath. The row height is `--spacing-titlebar`
 * (services/window-chrome.ts), so they line up with the lights at every zoom.
 */
export default function TitlebarActions({ children, className = "" }: { children: ReactNode; className?: string }) {
  if (!platform.hasTitleBarInset) return <div className={className}>{children}</div>;
  return (
    <div className={`absolute right-page top-0 z-20 flex h-titlebar items-center ${className}`}>{children}</div>
  );
}
