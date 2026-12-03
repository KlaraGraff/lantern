import type { ReactNode } from "react";
import { SETTINGS_ROW, SETTINGS_ROW_STACKED } from "./types";

interface SettingsRowProps {
  title: ReactNode;
  /**
   * One line under the title and the control, across the whole row. On the
   * desktop it never wraps: the budget is about 36 Chinese characters or 75
   * Latin ones, and the settings-hint check in `npm run smoke:ci` fails a hint
   * that overflows in any shipped language.
   */
  hint?: ReactNode;
  /** The one control, right-aligned. A stacked row puts it under the title, full width. */
  control?: ReactNode;
  stacked?: boolean;
  className?: string;
  id?: string;
  /**
   * Extra content after the hint, e.g. a progress bar. On the desktop grid give
   * it `settings-row-extra` so it spans the row under the hint.
   */
  children?: ReactNode;
}

/**
 * One settings row (docs/impls/settings-redesign.md S2–S3): title and control on
 * the first layer, the hint spanning under both. Every pane builds its rows from
 * this, so the row is one place to change.
 */
export default function SettingsRow({ title, hint, control, stacked = false, className = "", id, children }: SettingsRowProps) {
  if (stacked) {
    return (
      <div id={id} className={`${SETTINGS_ROW_STACKED} ${className}`}>
        <div className="flex min-w-0 flex-col">
          <p className="settings-title">{title}</p>
          {hint && <p className="settings-hint">{hint}</p>}
        </div>
        {control}
        {children}
      </div>
    );
  }
  return (
    <div id={id} className={`${SETTINGS_ROW} ${className}`}>
      <p className="settings-title max-md:flex-[1_1_12rem]">{title}</p>
      {control}
      {hint && <p className="settings-hint">{hint}</p>}
      {children}
    </div>
  );
}

/**
 * A group of rows: an optional small heading above the block, an optional
 * one-line footnote under it (S4). The rows inside still join into one block
 * by adjacency; the group only adds the words around it.
 */
export function SettingsGroup({
  label,
  action,
  footnote,
  children,
  className = "",
}: {
  label?: ReactNode;
  /** A small action at the right of the heading, e.g. 添加模型. */
  action?: ReactNode;
  footnote?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={`settings-group ${className}`}>
      {(label || action) && (
        <div className="settings-group-label">
          <h4>{label}</h4>
          {action}
        </div>
      )}
      {children}
      {footnote && <div className="settings-footnote">{footnote}</div>}
    </section>
  );
}

/**
 * A status line (S4): a dot, one sentence and at most one button, on a tinted
 * strip. Only for state and warnings — sync status, a usage figure, a safety
 * note — never for explaining a setting.
 */
export function SettingsNotice({
  tone = "accent",
  children,
  action,
  className = "",
}: {
  tone?: "accent" | "ok" | "warn" | "danger" | "neutral";
  children: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div role="status" className={`settings-notice ${className}`} data-tone={tone}>
      <span aria-hidden="true" className="settings-notice-dot" />
      <div className="min-w-0 flex-1">{children}</div>
      {action}
    </div>
  );
}
