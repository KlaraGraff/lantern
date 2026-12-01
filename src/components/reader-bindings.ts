import type { InteractionKind } from "./reader-interaction.ts";
import { platform } from "../services/platform.ts";
import { isCoarsePointer } from "../hooks/useCoarsePointer.ts";

export const DEFAULT_PREVIOUS_PAGE_BINDING = "key:ArrowLeft";
export const DEFAULT_NEXT_PAGE_BINDING = "key:ArrowRight";
export const READER_BINDINGS_SETTING_KEY = "reader_bindings";
export const SHOW_MENU_SHORTCUTS_SETTING_KEY = "show_menu_shortcuts";

/**
 * Whether the selection menu prints each row's shortcut on its right edge.
 *
 * Unset means "whatever suits the thing you are touching it with". Under a
 * finger there are no keys to press and no ⌘ to press them with, so every hint
 * is a dead label in the narrowest column the app has — and the reserved ⌘C on
 * Copy is printed whether or not a key is bound, so the menu advertises a
 * chord the device cannot produce. Under a mouse they are the fastest way to
 * learn the bindings, so they stay on.
 *
 * A default, not a gate, and deliberately so: an iPad with a Magic Keyboard
 * reports a coarse pointer and can still press ⌘C, so the toggle in
 * 设置 · 工具 wins in both directions the moment it is touched. Same reasoning
 * as the "not a capability" note in `services/platform.ts` — keyboard-
 * dependence is not platform-dependence.
 */
export function menuShortcutsVisible(stored: string | undefined): boolean {
  if (stored === "true") return true;
  if (stored === "false") return false;
  return !isCoarsePointer();
}

export type BuiltInReaderActionId = "lookup" | "speak" | "translate" | "collect" | "highlight" | "copy" | "ask_ai" | "explain";
export type ReaderActionId = BuiltInReaderActionId | `custom_${string}`;

/**
 * How the selection menu names its rows.
 *
 * Deliberately not the same names as `ReaderActionId`: the menu names a row by
 * the place it occupies — "primary" is whatever the top row does for this kind
 * of selection — while a binding names what it runs. Both vocabularies are
 * real, so they get a translation rather than one being bent into the other.
 */
export type ReaderMenuAction =
  | "primary" | "speak" | "ask-ai" | "save" | "highlight" | "translate" | "copy"
  | `custom_${string}`;
export interface ReaderActionBinding { actionId: ReaderActionId; trigger: string }
export interface ReaderBindingsConfig { version: 1; bindings: ReaderActionBinding[] }

const MODIFIER_KEYS = new Set(["Alt", "Control", "Meta", "Shift"]);
const RESERVED_BINDINGS = new Set([
  "key:Meta+C", "key:Meta+V", "key:Meta+X", "key:Meta+A", "key:Meta+W", "key:Meta+Q",
  "key:Control+C", "key:Control+V", "key:Control+X", "key:Control+A",
  // Zoom, answered app-wide before a binding gets to see the key. `+` and `_`
  // are the shifted faces of `=` and `-` on most layouts, and the zoom rule
  // accepts them, so a binding must not be able to claim those either.
  "key:Meta+=", "key:Meta+-", "key:Meta+0",
  "key:Meta+Shift++", "key:Meta+Shift+_",
  "key:Control+=", "key:Control+-", "key:Control+0",
  "key:Control+Shift++", "key:Control+Shift+_",
]);

function normalizedKey(key: string): string {
  if (key === " ") return "Space";
  return key.length === 1 ? key.toUpperCase() : key;
}

export function bindingFromKeyboardEvent(event: KeyboardEvent): string | null {
  if (MODIFIER_KEYS.has(event.key)) return null;
  const modifiers = [
    event.metaKey ? "Meta" : null,
    event.ctrlKey ? "Control" : null,
    event.altKey ? "Alt" : null,
    event.shiftKey ? "Shift" : null,
  ].filter(Boolean);
  return `key:${[...modifiers, normalizedKey(event.key)].join("+")}`;
}

export function bindingFromMouseEvent(event: MouseEvent): string | null {
  if (event.button === 0) return null;
  return `mouse:${event.button}`;
}

export function keyboardEventMatchesBinding(event: KeyboardEvent, binding: string): boolean {
  return bindingFromKeyboardEvent(event) === binding;
}

export function mouseEventMatchesBinding(event: MouseEvent, binding: string): boolean {
  return bindingFromMouseEvent(event) === binding;
}

export function isReservedReaderBinding(binding: string) {
  return RESERVED_BINDINGS.has(binding);
}

/**
 * Whether to print ⌘⇧S rather than Ctrl+Shift+S.
 *
 * Split out so it can be forced in a test. Which glyphs to print is not a
 * capability, so it reads the platform identity rather than a flag — but it
 * reads it from the same place everything else does, instead of sniffing the
 * deprecated `navigator.platform`.
 */
export function isApplePlatform(): boolean {
  return platform.id === "macos" || platform.id === "ios";
}

// ⌃⌥⇧⌘ is the order macOS prints them in, and Ctrl+Alt+Shift the order
// everywhere else. Not the order `bindingFromKeyboardEvent` records them in,
// which only has to be stable.
const MODIFIER_SYMBOLS: Record<string, { apple: string; other: string }> = {
  Control: { apple: "⌃", other: "Ctrl" },
  Alt: { apple: "⌥", other: "Alt" },
  Shift: { apple: "⇧", other: "Shift" },
  Meta: { apple: "⌘", other: "Win" },
};
const APPLE_MODIFIER_ORDER = ["Control", "Alt", "Shift", "Meta"];
const OTHER_MODIFIER_ORDER = ["Meta", "Control", "Alt", "Shift"];

// Arrows read the same on every keyboard. The rest are Apple's glyphs, so
// elsewhere they stay words — ⎋ on a PC keyboard is a symbol nobody was taught.
const UNIVERSAL_KEY_SYMBOLS: Record<string, string> = {
  ArrowLeft: "←", ArrowRight: "→", ArrowUp: "↑", ArrowDown: "↓",
};
const APPLE_KEY_SYMBOLS: Record<string, string> = {
  Enter: "↩", Escape: "⎋", Tab: "⇥", Backspace: "⌫", Delete: "⌦",
  PageUp: "⇞", PageDown: "⇟", Home: "↖", End: "↘",
};

function formatKeyName(key: string, locale: string, apple: boolean): string {
  if (key === "Space") return locale.startsWith("zh") ? "空格" : "Space";
  return UNIVERSAL_KEY_SYMBOLS[key]
    ?? (apple ? APPLE_KEY_SYMBOLS[key] : undefined)
    ?? (key === "Escape" ? "Esc" : key);
}

/**
 * How a trigger is printed anywhere it is shown to a reader.
 *
 * One rendering, not one per surface: a binding recorded in settings and the
 * same binding printed in the selection menu have to be recognisable as the same
 * thing, and a reader should not have to translate "Option+空格" into "⌥空格".
 *
 * Gestures stay words. There is no symbol for a triple click, and the places a
 * gesture is shown have room for the phrase.
 */
export function formatReaderBinding(
  binding: string,
  locale = "en",
  apple = isApplePlatform(),
): string {
  if (binding === "mouse:double") return locale.startsWith("zh") ? "双击" : "Double click";
  if (binding === "mouse:triple") return locale.startsWith("zh") ? "三击" : "Triple click";
  if (binding.startsWith("mouse:")) {
    const button = Number(binding.slice("mouse:".length));
    const labels: Record<number, string> = locale.startsWith("zh")
      ? { 1: "鼠标中键", 2: "鼠标右键", 3: "鼠标后退键", 4: "鼠标前进键" }
      : { 1: "Middle click", 2: "Right click", 3: "Mouse back", 4: "Mouse forward" };
    return labels[button] ?? (locale.startsWith("zh") ? `鼠标键 ${button + 1}` : `Mouse ${button + 1}`);
  }
  const value = binding.startsWith("key:") ? binding.slice("key:".length) : binding;
  // `+` is both the separator and a key of its own: "Shift++" is Shift held
  // with the "+" key, and a bare "+" binding is that key alone. Splitting as if
  // the last piece were always the key printed a dangling "Shift+".
  const keyIsPlus = value.endsWith("+");
  const parts = (keyIsPlus ? value.slice(0, -1) : value).split("+");
  const key = keyIsPlus ? "+" : parts[parts.length - 1];
  const held = new Set(keyIsPlus ? parts : parts.slice(0, -1));
  const order = apple ? APPLE_MODIFIER_ORDER : OTHER_MODIFIER_ORDER;
  const modifiers = order
    .filter((name) => held.has(name))
    .map((name) => MODIFIER_SYMBOLS[name][apple ? "apple" : "other"]);
  const printed = [...modifiers, formatKeyName(key, locale, apple)];
  // Apple runs them together; a "+" between glyphs would be the widest thing on
  // the row, which is the whole reason the glyphs are there.
  return printed.join(apple ? "" : "+");
}

/**
 * What the copy row prints when nothing is bound to it.
 *
 * Copy is the one action the reader never had to bind — the platform gave it
 * one, and `RESERVED_BINDINGS` keeps it from being claimed by anything else.
 */
export function reservedCopyShortcut(locale = "en", apple = isApplePlatform()): string {
  return formatReaderBinding(apple ? "key:Meta+C" : "key:Control+C", locale, apple);
}

export const formatPageTurnBinding = formatReaderBinding;

export function parseReaderBindings(value: unknown): ReaderBindingsConfig {
  let source = value;
  if (typeof source === "string") {
    try { source = JSON.parse(source); } catch { source = null; }
  }
  const record = source && typeof source === "object" ? source as Partial<ReaderBindingsConfig> : {};
  const seenActions = new Set<string>();
  const seenTriggers = new Set<string>();
  const bindings = Array.isArray(record.bindings) ? record.bindings.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const actionId = (item as ReaderActionBinding).actionId;
    const trigger = (item as ReaderActionBinding).trigger;
    if (typeof actionId !== "string" || typeof trigger !== "string"
      || (!trigger.startsWith("key:") && trigger !== "mouse:double" && trigger !== "mouse:triple")
      || seenActions.has(actionId) || seenTriggers.has(trigger)) return [];
    seenActions.add(actionId);
    seenTriggers.add(trigger);
    return [{ actionId, trigger } as ReaderActionBinding];
  }) : [];
  return { version: 1, bindings };
}

/**
 * The actions a menu row could be running, best match first.
 *
 * Only "primary" has more than one. It is the top row, and what it says there
 * depends on the selection — 查词 on a word, 解读 on a passage — but both run
 * the same card, so a binding on either one is that row's shortcut. Order puts
 * the reading that matches this selection first, so binding both separately
 * still prints the right one.
 */
export function bindingActionsForMenuAction(
  action: ReaderMenuAction,
  kind: InteractionKind,
): ReaderActionId[] {
  switch (action) {
    case "primary": return kind === "passage" ? ["explain", "lookup"] : ["lookup", "explain"];
    case "ask-ai": return ["ask_ai"];
    case "save": return ["collect"];
    case "speak": return ["speak"];
    case "highlight": return ["highlight"];
    case "translate": return ["translate"];
    case "copy": return ["copy"];
    default: return action.startsWith("custom_") ? [action] : [];
  }
}

const BUILT_IN_MENU_ROWS = new Set<string>([
  "primary", "speak", "ask-ai", "save", "highlight", "translate", "copy",
]);

export interface ReaderMenuRowOptions {
  showTranslate?: boolean;
  /** Mirrors the menu's `onToggleMark`: without it, no highlight row is drawn. */
  canToggleMark?: boolean;
  /** Custom ids that have a name and a prompt. Anything else draws nothing. */
  customActionIds?: readonly string[];
}

/**
 * The rows the selection menu would actually draw for a configured order.
 *
 * The order alone does not answer it: translate gets injected, highlight gets
 * dropped where marking is unavailable, and a custom id with no definition
 * renders nothing. Anyone deciding whether opening the menu is worth it has to
 * count what lands on screen, so the rule lives here once and the menu reads it
 * too rather than keeping a second copy that can drift.
 */
export function readerMenuRows(
  order: ReaderMenuAction[],
  options: ReaderMenuRowOptions = {},
): ReaderMenuAction[] {
  const { showTranslate = false, canToggleMark = true, customActionIds = [] } = options;
  const values = [...order];
  if (showTranslate && !values.includes("translate")) values.splice(1, 0, "translate");
  const custom = new Set(customActionIds);
  return values.filter((action) => {
    if (action === "highlight") return canToggleMark;
    return BUILT_IN_MENU_ROWS.has(action) || custom.has(action);
  });
}

/**
 * What to print at the right edge of a menu row, or nothing.
 *
 * Keyboard triggers only. A gesture binding is just as real, but printing
 * "三击" beside a row of a menu the reader already has open would be advice
 * they cannot take: the gesture is how you skip the menu, not something you
 * can do from inside it.
 */
export function menuShortcut(
  bindings: ReaderActionBinding[],
  action: ReaderMenuAction,
  kind: InteractionKind,
  locale = "en",
  apple = isApplePlatform(),
): string | null {
  for (const actionId of bindingActionsForMenuAction(action, kind)) {
    const binding = bindings.find(
      (item) => item.actionId === actionId && item.trigger.startsWith("key:"),
    );
    if (binding) return formatReaderBinding(binding.trigger, locale, apple);
  }
  return null;
}

/** The three quick actions a looked-up word offers as icons, in their fixed order. */
export const WORD_MENU_QUICK_ACTIONS = ["save", "ask-ai", "highlight"] as const satisfies readonly ReaderMenuAction[];

export interface WordMenuLayout {
  /** The one full row under the dictionary card — the AI explanation, where the reader kept it. */
  lead: ReaderMenuAction | null;
  /** Icons under the card. Only the quick actions the reader's menu order still has. */
  quick: ReaderMenuAction[];
  /** Everything else, behind 「更多」, in the reader's own order. */
  more: ReaderMenuAction[];
}

/**
 * A single click on a word answers with the dictionary card; the menu under it
 * should not ask seven more questions. The rows the reader's menu order holds
 * are split three ways rather than dropped, so an action the reader turned off
 * stays off and one they reordered keeps its place inside 「更多」.
 */
export function wordMenuLayout(rows: readonly ReaderMenuAction[]): WordMenuLayout {
  const quickSet = new Set<ReaderMenuAction>(WORD_MENU_QUICK_ACTIONS);
  return {
    lead: rows.includes("primary") ? "primary" : null,
    quick: WORD_MENU_QUICK_ACTIONS.filter((action) => rows.includes(action)),
    more: rows.filter((action) => action !== "primary" && !quickSet.has(action)),
  };
}
