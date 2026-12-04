import type { CSSProperties } from "react";

/**
 * Carrying a colour-scheme scope across a portal.
 *
 * A subtree can wear its own sheet: the reader's shell sets `scheme-light` or
 * `scheme-dark` (index.css) and its paper's colours as inline custom
 * properties. A layer portaled to `<body>` from inside it would otherwise drop
 * back to the app's sheet — and, worse, a layer that copied the colours but
 * not the scheme would get the book's ink on the app's glass, which is how a
 * light theme in a dark app ended up dark-on-dark. This returns both halves
 * together: the scope's class, and the colours as the trigger sees them.
 *
 * Outside any scope the class is empty and the layer takes the app's sheet
 * like everything else at the body.
 */
export const SCHEME_SCOPE_SELECTOR = ".scheme-light, .scheme-dark";

/**
 * The colours a layer reads, carried at the trigger's computed value whether
 * or not a scope sets them: a class between the trigger and its scope (a
 * settings row's own field colour) still reaches the portaled layer.
 */
const CARRIED_COLOURS = [
  "--color-bg-page",
  "--color-bg-surface",
  "--color-bg-muted",
  "--color-bg-input",
  "--color-text-primary",
  "--color-text-body",
  "--color-text-secondary",
  "--color-text-muted",
  "--color-text-placeholder",
  "--color-border",
  "--color-border-light",
  "--color-accent",
  "--color-accent-text",
  "--color-accent-bg",
];

export interface SchemeScope {
  className: string;
  style: CSSProperties;
}

export function schemeScopeOf(element: Element | null | undefined): SchemeScope {
  if (!element) return { className: "", style: {} };
  const scope = element.closest<HTMLElement>(SCHEME_SCOPE_SELECTOR);
  const names = new Set(CARRIED_COLOURS);
  if (scope) {
    for (let i = 0; i < scope.style.length; i += 1) {
      const name = scope.style.item(i);
      if (name.startsWith("--")) names.add(name);
    }
  }
  const computed = getComputedStyle(element);
  const style: Record<string, string> = {};
  for (const name of names) {
    const value = computed.getPropertyValue(name).trim();
    if (value) style[name] = value;
  }
  const className = !scope ? "" : scope.classList.contains("scheme-dark") ? "scheme-dark" : "scheme-light";
  return { className, style: style as CSSProperties };
}
