import type { ReactNode } from "react";
import { platform } from "../services/platform";
import { TOP_INSET } from "../utils/top-inset";
import TitlebarActions from "./TitlebarActions";

interface PageHeaderProps {
  title: ReactNode;
  /** Small grey text on the title's baseline: a count, a date. */
  meta?: ReactNode;
  subtitle?: ReactNode;
  /** The page's tools. On macOS they ride the window's top row, level with the traffic lights. */
  actions?: ReactNode;
  /** A second row under the title: tabs, filter chips. */
  children?: ReactNode;
}

/**
 * The one header every library page wears: no line under it and no fill of its
 * own, tools in the window's top row, a large title beneath. The scroller under
 * it takes `.scroll-edge` so content fades out at the header instead of being
 * cut by a rule.
 */
export default function PageHeader({ title, meta, subtitle, actions, children }: PageHeaderProps) {
  return (
    <header className={`relative shrink-0 select-none px-page pb-3 ${TOP_INSET}`}>
      {platform.hasTitleBarInset && <div data-tauri-drag-region className="absolute inset-x-0 top-0 h-titlebar" />}
      <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-2 pt-1.5">
        <div className="min-w-0">
          <div className="flex min-w-0 items-baseline gap-3">
            <h1 className="text-[26px] font-semibold leading-[1.2] tracking-[-0.01em] text-text-primary">{title}</h1>
            {meta && <span className="truncate text-[12.5px] text-text-muted">{meta}</span>}
          </div>
          {subtitle && <p className="mt-1 text-[13px] text-text-muted">{subtitle}</p>}
        </div>
        {actions && <TitlebarActions className="flex shrink-0 items-center gap-2">{actions}</TitlebarActions>}
      </div>
      {children && <div className="mt-3.5">{children}</div>}
    </header>
  );
}
