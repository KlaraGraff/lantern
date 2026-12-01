import type { ReactNode } from "react";
import { Search } from "lucide-react";
import { platform } from "../services/platform";
import TitlebarActions from "./TitlebarActions";

export interface PageHeaderSearch {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
}

interface PageHeaderProps {
  title: ReactNode;
  /** Small grey text on the title's baseline: a count, a summary. */
  meta?: ReactNode;
  subtitle?: ReactNode;
  /** The page's search field, drawn as the capsule at the head of the top row. */
  search?: PageHeaderSearch;
  /** The page's other tools (dropdowns, `.toolbar-group`s), after the search. */
  actions?: ReactNode;
  /** A second row under the title: a view switch, filter chips. */
  children?: ReactNode;
}

/**
 * The one header every desktop library page wears: no line under it and no
 * fill of its own, the tools in the window's top row, a large title beneath.
 * The scroller under it takes `.scroll-edge` so content fades out at the header
 * instead of being cut by a rule.
 *
 * On macOS the tools ride the top row level with the traffic lights
 * (`TitlebarActions`). Windows draws its own title bar, so the tools stay on
 * the title's row and the header leaves 16px under the system bar.
 *
 * Desktop only. A phone keeps each page's own header (title, tools beside it,
 * search on the next row); pages pick between the two with `useIsNarrow`.
 */
export default function PageHeader({ title, meta, subtitle, search, actions, children }: PageHeaderProps) {
  const tools = (search || actions) && (
    <TitlebarActions className="flex shrink-0 items-center gap-2">
      {search && (
        <label className="toolbar-search w-[240px] text-text-muted">
          <Search size={14} className="shrink-0" aria-hidden="true" />
          <input
            type="search"
            value={search.value}
            onChange={(event) => search.onChange(event.target.value)}
            placeholder={search.placeholder}
            aria-label={search.placeholder}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            className="min-w-0 flex-1 bg-transparent text-[13px] text-text-primary outline-none placeholder:text-text-placeholder [&::-webkit-search-cancel-button]:hidden"
          />
        </label>
      )}
      {actions}
    </TitlebarActions>
  );

  return (
    <header className={`relative shrink-0 select-none px-page pb-3 ${platform.hasTitleBarInset ? "pt-titlebar" : "pt-4"}`}>
      {platform.hasTitleBarInset && <div data-tauri-drag-region className="absolute inset-x-0 top-0 h-titlebar" />}
      <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-2 pt-1.5">
        <div className="min-w-0">
          <div className="flex min-w-0 items-baseline gap-3">
            <h1 className="shrink-0 text-[26px] font-semibold leading-[1.2] tracking-[-0.01em] text-text-primary">{title}</h1>
            {meta && <span className="truncate text-[12.5px] text-text-muted">{meta}</span>}
          </div>
          {subtitle && <p className="mt-1 text-[13px] text-text-muted">{subtitle}</p>}
        </div>
        {tools}
      </div>
      {children && <div className="mt-3.5">{children}</div>}
    </header>
  );
}
