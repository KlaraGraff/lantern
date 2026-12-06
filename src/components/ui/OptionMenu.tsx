import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from "react";
import { pushKeyLayer } from "../layer-stack";
import { presencePortal } from "../presence";
import { schemeScopeOf, type SchemeScope } from "../color-scheme-scope";
import { Check } from "../icons.ts";

export interface OptionMenuItem {
  value: string;
  label: string;
  /** Rendered as a heading above the first item carrying it. */
  group?: string;
  /** Second, muted line under the label. Makes the row taller — see OPTION_HEIGHT_DESCRIBED. */
  description?: string;
}

interface OptionMenuProps {
  /** Element the menu is measured and positioned against. */
  anchorRef: RefObject<HTMLElement | null>;
  items: OptionMenuItem[];
  value: string;
  onSelect: (value: string) => void;
  onClose: () => void;
  /**
   * The narrowest the menu may be. A menu wider than its trigger (options with
   * a one-line description under a 180px field) keeps the trigger's right edge.
   */
  minWidth?: number;
}

const MENU_GAP = 4;
const OPTION_HEIGHT = 32;
// A described row carries a second line, so it is measured — and rendered —
// taller. Both heights are fixed on the element itself, which keeps the
// pre-render placement math exact without a measuring pass.
const OPTION_HEIGHT_DESCRIBED = 48;
const GROUP_HEIGHT = 24;
// `.surface-menu` pads its items 6px on every side.
const MENU_PADDING = 6;
const VIEWPORT_MARGIN = 8;
/** The smallest menu worth confining to a dialog: three plain rows. */
const MIN_CONFINED_HEIGHT = OPTION_HEIGHT * 3 + MENU_PADDING * 2;

/**
 * The box a menu may occupy: the dialog its trigger sits in, inset by the
 * viewport margin, or the window when there is none (12-06: a long menu in
 * 添加模型 used to hang out past the dialog's bottom edge). A dialog too short
 * to hold even three rows either way of the trigger lends the window instead,
 * rather than a menu nobody can scroll.
 */
function menuBounds(anchor: HTMLElement, rect: DOMRect): { top: number; bottom: number; left: number; right: number } {
  const viewport = {
    top: VIEWPORT_MARGIN,
    bottom: window.innerHeight - VIEWPORT_MARGIN,
    left: VIEWPORT_MARGIN,
    right: window.innerWidth - VIEWPORT_MARGIN,
  };
  const dialog = anchor.closest("[data-dialog-size]");
  if (!dialog) return viewport;
  const box = dialog.getBoundingClientRect();
  const confined = {
    top: Math.max(viewport.top, box.top + VIEWPORT_MARGIN),
    bottom: Math.min(viewport.bottom, box.bottom - VIEWPORT_MARGIN),
    left: Math.max(viewport.left, box.left + VIEWPORT_MARGIN),
    right: Math.min(viewport.right, box.right - VIEWPORT_MARGIN),
  };
  const room = Math.max(confined.bottom - rect.bottom, rect.top - confined.top) - MENU_GAP;
  return room >= MIN_CONFINED_HEIGHT ? confined : viewport;
}

/**
 * The dropdown half of `Select` and `ComboField`, portaled to `<body>` so it
 * can't be clipped by an overflow container (settings modal scroll area,
 * accordion animations) and positioned by hand for the same reason.
 */
export default function OptionMenu({ anchorRef, items, value, onSelect, onClose, minWidth = 0 }: OptionMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [menuStyle, setMenuStyle] = useState<CSSProperties>();
  // The trigger's colour scheme, class and colours together (see color-scheme-scope.ts).
  const [scope, setScope] = useState<SchemeScope>({ className: "", style: {} });
  const groupCount = new Set(items.map((item) => item.group).filter(Boolean)).size;
  // Summed per item rather than multiplied by one constant: rows are not all the
  // same height once any of them carries a description.
  const itemsHeight = useMemo(
    () =>
      items.reduce(
        (total, item) => total + (item.description ? OPTION_HEIGHT_DESCRIBED : OPTION_HEIGHT),
        0,
      ),
    [items],
  );

  const handleClickOutside = useCallback(
    (event: PointerEvent) => {
      const target = event.target as Node;
      if (anchorRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      onClose();
    },
    [anchorRef, onClose],
  );

  useEffect(() => {
    const handleScroll = (event: Event) => {
      if (menuRef.current?.contains(event.target as Node)) return;
      onClose();
    };
    // The menu is a layer of its own (layer-stack.ts): Escape closes it and
    // goes no further, so the same keypress cannot also dismiss the popover or
    // dialog it was opened from.
    const popKeyLayer = pushKeyLayer({ onEscape: onClose });
    document.addEventListener("pointerdown", handleClickOutside);
    window.addEventListener("scroll", handleScroll, true);
    window.addEventListener("resize", onClose);
    return () => {
      document.removeEventListener("pointerdown", handleClickOutside);
      popKeyLayer();
      window.removeEventListener("scroll", handleScroll, true);
      window.removeEventListener("resize", onClose);
    };
  }, [handleClickOutside, onClose]);

  useLayoutEffect(() => {
    const anchor = anchorRef.current;
    if (!anchor) return;
    const rect = anchor.getBoundingClientRect();
    const menuHeight = itemsHeight + groupCount * GROUP_HEIGHT + MENU_PADDING * 2;
    const bounds = menuBounds(anchor, rect);
    const spaceBelow = bounds.bottom - rect.bottom - MENU_GAP;
    const spaceAbove = rect.top - MENU_GAP - bounds.top;
    const openUp = menuHeight > spaceBelow && spaceAbove > spaceBelow;
    const width = Math.min(Math.max(rect.width, minWidth), bounds.right - bounds.left);
    const left = width > rect.width
      ? Math.max(bounds.left, Math.min(rect.right - width, bounds.right - width))
      : rect.left;
    const anchorScope = schemeScopeOf(anchor);
    setScope(anchorScope);
    setMenuStyle({
      ...anchorScope.style,
      left,
      width,
      maxHeight: Math.min(menuHeight, openUp ? spaceAbove : spaceBelow),
      // Unfolds from the edge nearest the trigger, so a menu that opened
      // upward grows up out of the field rather than down into it.
      transformOrigin: `${width > rect.width ? "right" : "left"} ${openUp ? "bottom" : "top"}`,
      ...(openUp
        ? { bottom: window.innerHeight - rect.top + MENU_GAP }
        : { top: rect.bottom + MENU_GAP }),
    });
  }, [anchorRef, groupCount, itemsHeight, minWidth]);

  if (!menuStyle) return null;

  return presencePortal(
    <div
      ref={menuRef}
      style={menuStyle}
      data-option-menu=""
      // The menu lives under document.body, so without this, pressing an option
      // registers as an outside click for ancestor popovers (e.g.
      // ReaderSettings) and closes them before the option's onClick fires.
      // Pointer, not mouse — the ancestors this guards against now listen for
      // `pointerdown`, which fires ahead of the synthetic `mousedown` WKWebView
      // sends after it. Stopping only the later event would leave the ancestor's
      // listener seeing the pointerdown first and closing before this fires.
      onPointerDown={(event) => event.stopPropagation()}
      className={`motion-pop fixed z-(--layer-popover) surface-menu overflow-y-auto ${scope.className}`}
    >
      {items.map((item, index) => {
        const isActive = item.value === value;
        const showGroup = item.group && item.group !== items[index - 1]?.group;
        return (
          <div key={`${item.group ?? ""}:${item.value}`}>
            {showGroup && (
              <div className="flex h-6 items-end px-2.5 pb-1 text-micro font-medium text-text-muted">
                {item.group}
              </div>
            )}
            <button
              type="button"
              onClick={() => {
                onSelect(item.value);
                onClose();
              }}
              style={{ height: item.description ? OPTION_HEIGHT_DESCRIBED : OPTION_HEIGHT }}
              className={`flex w-full cursor-pointer items-center justify-between gap-3 rounded-[var(--radius-item)] px-2.5 text-body transition-colors ${
                isActive ? "bg-accent-bg text-accent-text" : "text-text-primary hover:bg-bg-input"
              }`}
            >
              <span className="min-w-0 flex-1 text-left">
                <span className="block truncate">{item.label}</span>
                {item.description && (
                  <span
                    className={`mt-0.5 block truncate text-caption leading-4 ${
                      isActive ? "text-accent-text opacity-75" : "text-text-muted"
                    }`}
                  >
                    {item.description}
                  </span>
                )}
              </span>
              {isActive && <Check size={16} className="shrink-0 text-accent-text" />}
            </button>
          </div>
        );
      })}
    </div>,
    document.body,
  );
}
