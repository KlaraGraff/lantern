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
 * together: the scope's class, and the custom properties it sets inline.
 *
 * Outside any scope it returns nothing, and the layer takes the app's sheet
 * like everything else at the body.
 */
export const SCHEME_SCOPE_SELECTOR = ".scheme-light, .scheme-dark";

export interface SchemeScope {
  className: string;
  style: CSSProperties;
}

export function schemeScopeOf(element: Element | null | undefined): SchemeScope {
  const scope = element?.closest<HTMLElement>(SCHEME_SCOPE_SELECTOR);
  if (!scope) return { className: "", style: {} };
  const className = scope.classList.contains("scheme-dark") ? "scheme-dark" : "scheme-light";
  const style: Record<string, string> = {};
  for (let i = 0; i < scope.style.length; i += 1) {
    const name = scope.style.item(i);
    if (name.startsWith("--")) style[name] = scope.style.getPropertyValue(name);
  }
  return { className, style: style as CSSProperties };
}
