/**
 * The contrast check (`?smoke=contrast`).
 *
 * Text has to be readable on whatever it is drawn on, in both of the app's
 * sheets and under every reading theme — and the combination that breaks is
 * the one nobody looks at: a light page in a dark app, or the night paper in a
 * light one (docs/impls/color-scheme-scope.md). So: open the reader under one
 * reading theme (`&readertheme=`), and for each app sheet open the chapter
 * palette and every panel on the reader's toolbar, and measure every visible
 * piece of text against the colour actually behind it — the element's own
 * background and its ancestors', alpha-composited down to the first opaque
 * one. Below WCAG AA (4.5:1, or 3:1 for large text) is an error of kind
 * `low-contrast`; a check that could not look (the reader never opened, a
 * tool led out of it) is an error of kind `contrast-setup`.
 *
 * What it does not model: a backdrop blur (the glass is measured as its tint
 * over its DOM ancestors, which is what the tint is chosen against), images
 * behind text, and placeholders (the `::placeholder` colour is not readable
 * from script; it is a hint, not content, and WCAG holds it to no ratio).
 * Disabled controls are exempt, as WCAG exempts them; so is anything under
 * `[data-contrast-exempt]`, which must say why.
 *
 * With `&surface=app` it measures the rest of the app instead: every
 * workspace on the nav rail, the library's command palette, every settings
 * pane, a book's details and the flashcard review, light and then dark.
 *
 * `scripts/smoke-ci.mjs` runs the app pass and then the reader once per
 * reading theme. The report has the
 * sweep's shape, so it gates and prints the same way.
 */
import type { SmokeReport } from "./smoke";
import { SETTINGS_HOMES } from "../src/components/settings/settings-sections";
import { OPEN_PALETTE_EVENT } from "../src/components/library-actions";
import { sleep } from "./task";

const SETTLE_MS = 700;
/** Same element, same sheet: report it once even if three panels show it. */
const seen = new Set<string>();

type Rgba = [number, number, number, number];

const TEXT_INPUTS = new Set(["text", "search", "email", "url", "number", "tel", "password"]);

function step(what: string) {
  window.__SMOKE_STEP__ = { at: Date.now(), what };
}

function parseColor(value: string): Rgba | null {
  const match = /rgba?\(([^)]+)\)/.exec(value);
  if (!match) return null;
  const parts = match[1].split(/[\s,/]+/).filter(Boolean).map(Number);
  if (parts.length < 3 || parts.some(Number.isNaN)) return null;
  return [parts[0], parts[1], parts[2], parts[3] ?? 1];
}

/** `top` over `bottom` (bottom is opaque). */
function over(top: Rgba, bottom: Rgba): Rgba {
  const a = top[3];
  return [top[0] * a + bottom[0] * (1 - a), top[1] * a + bottom[1] * (1 - a), top[2] * a + bottom[2] * (1 - a), 1];
}

function luminance([r, g, b]: Rgba): number {
  const channel = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function ratio(a: Rgba, b: Rgba): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** The backdrop an element's text is drawn on: its own and its ancestors' fills, top down. */
function backdrop(element: Element): Rgba | null {
  const layers: Rgba[] = [];
  for (let node: Element | null = element; node; node = node.parentElement) {
    // Text on a picture has no single backdrop to measure. A gradient here is
    // a hairline (a settings row's divider, a scroller's edge fade), so the
    // fill underneath is still the backdrop.
    if (getComputedStyle(node).backgroundImage.includes("url(")) return null;
    const fill = parseColor(getComputedStyle(node).backgroundColor);
    if (fill && fill[3] > 0) {
      layers.push(fill);
      if (fill[3] >= 1) break;
    }
  }
  // Nothing opaque up the tree (a layer portaled to a bare <body>): the
  // window's canvas is the sheet's page colour.
  let colour: Rgba = layers.length && layers[layers.length - 1][3] >= 1 ? layers.pop()! : canvas();
  while (layers.length) colour = over(layers.pop()!, colour);
  return colour;
}

function canvas(): Rgba {
  const probe = document.createElement("div");
  probe.style.backgroundColor = "var(--color-bg-page)";
  document.body.appendChild(probe);
  const colour = parseColor(getComputedStyle(probe).backgroundColor) ?? [255, 255, 255, 1];
  probe.remove();
  return [colour[0], colour[1], colour[2], 1];
}

function opacityOf(element: Element): number {
  let product = 1;
  for (let node: Element | null = element; node; node = node.parentElement) {
    product *= Number(getComputedStyle(node).opacity);
  }
  return product;
}

function describe(element: Element): string {
  const text = (element instanceof HTMLInputElement ? element.value : element.textContent ?? "").trim().slice(0, 40);
  const cls = typeof element.className === "string" ? element.className.split(/\s+/).slice(0, 4).join(".") : "";
  return `<${element.tagName.toLowerCase()}${cls ? `.${cls}` : ""}> "${text}"`;
}

function hasOwnText(element: Element): boolean {
  if (element instanceof HTMLTextAreaElement) return element.value.trim().length > 0;
  // A slider or a checkbox has a value but no text to read.
  if (element instanceof HTMLInputElement) return TEXT_INPUTS.has(element.type) && element.value.trim().length > 0;
  for (const child of element.childNodes) {
    if (child.nodeType === Node.TEXT_NODE && child.textContent?.trim()) return true;
  }
  return false;
}

function measure(report: SmokeReport, where: string): number {
  let count = 0;
  for (const element of document.body.querySelectorAll<HTMLElement>("*")) {
    if (!hasOwnText(element)) continue;
    if (element.closest("[data-contrast-exempt], [disabled], [aria-disabled='true'], script, style, noscript, template")) continue;
    const rect = element.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2 || rect.bottom < 0 || rect.top > innerHeight || rect.right < 0 || rect.left > innerWidth) continue;
    const style = getComputedStyle(element);
    if (style.visibility !== "visible" || style.display === "none") continue;
    // Only what is on top at its own centre: text under a scrim is not what
    // the reader is being asked to read while the scrim is up.
    const hit = document.elementFromPoint(Math.min(Math.max(rect.left + rect.width / 2, 0), innerWidth - 1), Math.min(Math.max(rect.top + rect.height / 2, 0), innerHeight - 1));
    if (!hit || !(hit === element || element.contains(hit) || hit.contains(element))) continue;
    const ink = parseColor(style.color);
    if (!ink) continue;
    const alpha = ink[3] * opacityOf(element);
    if (alpha < 0.05) continue; // mid-transition or deliberately invisible
    const ground = backdrop(element);
    if (!ground) continue;
    const contrast = ratio(over([ink[0], ink[1], ink[2], alpha], ground), ground);
    const size = parseFloat(style.fontSize);
    const bold = Number(style.fontWeight) >= 700;
    const large = size >= 24 || (bold && size >= 18.66);
    const needed = large ? 3 : 4.5;
    count += 1;
    if (contrast + 0.005 >= needed) continue;
    const scheme = document.documentElement.classList.contains("dark") ? "dark app" : "light app";
    const key = `${scheme}|${describe(element)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    report.errors.push({
      route: where,
      element: describe(element),
      kind: "low-contrast",
      message: `${contrast.toFixed(2)}:1 (needs ${needed}:1) — ${style.color} on rgb(${ground.slice(0, 3).map(Math.round).join(", ")})`,
      stack: null,
      stubsInFlight: [],
      fatal: false,
    });
  }
  return count;
}

function press(key: string, init: KeyboardEventInit = {}) {
  const target = document.activeElement ?? document.body;
  target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
  target.dispatchEvent(new KeyboardEvent("keyup", { key, bubbles: true, cancelable: true, ...init }));
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

/** Wait out entrance animations, so a fading card is measured at rest. */
async function settle() {
  for (let i = 0; i < 40 && document.getAnimations().some((a) => a.playState === "running" && Number.isFinite(a.effect?.getComputedTiming().endTime ?? Infinity)); i += 1) {
    await sleep(50);
  }
}

function go(path: string) {
  window.history.pushState({}, "", path);
  window.dispatchEvent(new PopStateEvent("popstate"));
}

/**
 * The rest of the app (`&surface=app`): every workspace on the nav rail, the
 * library's command palette, every settings pane, a book's details and the
 * flashcard review, each in the light and then the dark sheet.
 */
async function measureApp(report: SmokeReport) {
  const root = document.documentElement;
  const panes: { section: string; view?: string }[] = SETTINGS_HOMES.flatMap((home) =>
    home.layout === "list" ? [{ section: "advanced" }, ...home.panes] : [...home.panes],
  );
  await sleep(2500);
  let measured = 0;
  const look = async (where: string) => {
    await settle();
    report.visited.push(where);
    report.actions += 1;
    measured += measure(report, where);
  };
  for (const dark of [false, true]) {
    root.classList.toggle("dark", dark);
    const sheet = dark ? "dark app" : "light app";

    go("/");
    await sleep(SETTLE_MS * 2);
    const workspaces = Array.from(document.querySelectorAll<HTMLButtonElement>("[data-nav-filter]"));
    if (!workspaces.length) report.notes.push(`${sheet}: no nav rail (narrow layout?)`);
    for (const workspace of workspaces) {
      const name = workspace.dataset.navFilter ?? "?";
      step(`${sheet}: ${name}`);
      workspace.click();
      await sleep(SETTLE_MS * 2);
      await look(`${sheet}: ${name}`);
    }

    step(`${sheet}: command palette`);
    window.dispatchEvent(new CustomEvent(OPEN_PALETTE_EVENT));
    await sleep(SETTLE_MS);
    const field = document.querySelector<HTMLInputElement>("[role=dialog] input");
    if (field) {
      setInputValue(field, "a");
      await sleep(300);
      await look(`${sheet}: command palette`);
      press("Escape");
      await sleep(SETTLE_MS);
    } else {
      report.notes.push(`${sheet}: the command palette did not open`);
    }

    for (const pane of panes) {
      const name = `${sheet}: settings ${pane.section}${pane.view ? `/${pane.view}` : ""}`;
      step(name);
      window.dispatchEvent(new CustomEvent("open-settings", { detail: pane.view ? { section: pane.section, view: pane.view } : pane.section }));
      await sleep(SETTLE_MS);
      await look(name);
    }
    // A sub-pane's Escape steps back a level; keep going until the dialog is gone.
    for (let i = 0; i < 4 && document.querySelector(".settings-pane"); i += 1) {
      press("Escape");
      await sleep(SETTLE_MS);
    }
    if (document.querySelector(".settings-pane")) {
      report.errors.push({ route: `${sheet}: settings`, element: null, kind: "contrast-setup", message: "settings did not close; the pages after it would be measured under it", stack: null, stubsInFlight: [], fatal: false });
      break;
    }

    for (const [name, path] of [["book details", "/book/book-epub-reading"], ["flashcards", "/flashcards"]]) {
      step(`${sheet}: ${name}`);
      go(path);
      await sleep(SETTLE_MS * 3);
      await look(`${sheet}: ${name}`);
    }
  }
  go("/");
  report.notes.push(`${measured} text runs measured across the app, light and dark`);
  if (measured === 0) {
    report.errors.push({ route: "/", element: null, kind: "contrast-setup", message: "no text was measured: the check is looking at nothing", stack: null, stubsInFlight: [], fatal: false });
  }
}

export async function runContrast(): Promise<SmokeReport> {
  const startedAt = Date.now();
  const params = new URLSearchParams(location.search);
  const theme = params.get("readertheme") ?? "default";
  const report: SmokeReport = {
    ok: true,
    done: false,
    mode: "contrast",
    visited: [],
    actions: 0,
    skipped: [],
    unstubbed: [],
    errors: [],
    rejectedByHarness: [],
    durationMs: 0,
    errorBoundary: null,
    readerRendered: false,
    coverageGaps: [],
    notes: [],
    restarts: 0,
    unstubbedAll: [],
  };
  window.__SMOKE__ = report;
  window.__SMOKE_DONE__ = false;

  if (params.get("surface") === "app") {
    await measureApp(report);
    report.ok = report.errors.length === 0;
    report.done = true;
    report.durationMs = Date.now() - startedAt;
    window.__SMOKE_DONE__ = true;
    return report;
  }

  step("waiting for the reader");
  for (let i = 0; i < 60 && !document.querySelector("[data-reader-shell]"); i += 1) await sleep(250);
  await sleep(2500);
  const shell = document.querySelector<HTMLElement>("[data-reader-shell]");
  if (!shell) {
    report.errors.push({ route: location.pathname, element: null, kind: "contrast-setup", message: "the reader never opened, nothing was measured", stack: null, stubsInFlight: [], fatal: false });
  }

  let measured = 0;
  const root = document.documentElement;
  sheets: for (const dark of [false, true]) {
    if (!shell?.isConnected) break;
    root.classList.toggle("dark", dark);
    const sheet = `${theme} theme, ${dark ? "dark" : "light"} app`;
    await sleep(SETTLE_MS);

    step(`${sheet}: page`);
    report.visited.push(`${sheet}: page`);
    measured += measure(report, `${sheet}: page`);

    step(`${sheet}: chapter palette`);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, metaKey: true, bubbles: true, cancelable: true }));
    await sleep(SETTLE_MS);
    const field = document.querySelector<HTMLInputElement>("[role=dialog] input[role=combobox]");
    if (field) {
      setInputValue(field, "c");
      await sleep(250);
      report.visited.push(`${sheet}: chapter palette`);
      report.actions += 1;
      measured += measure(report, `${sheet}: chapter palette`);
      // The palette's own Escape, which it stops from reaching the reader.
      press("Escape");
      await sleep(SETTLE_MS);
    } else {
      report.notes.push(`${sheet}: the chapter palette did not open`);
    }

    // Every panel the reader's toolbar opens, one at a time.
    const tools = Array.from(shell.querySelectorAll<HTMLButtonElement>(".toolbar-group.shrink-0 > button"));
    for (const tool of tools) {
      const label = tool.getAttribute("aria-label") || tool.title || "?";
      step(`${sheet}: ${label}`);
      tool.click();
      await sleep(SETTLE_MS);
      report.visited.push(`${sheet}: ${label}`);
      report.actions += 1;
      measured += measure(report, `${sheet}: ${label}`);
      // Each tool toggles what it opened. Not Escape: two presses in a row
      // are the reader's own "back to the shelf".
      if (tool.isConnected) tool.click();
      await sleep(SETTLE_MS);
      if (!location.pathname.startsWith("/reader")) {
        report.errors.push({ route: `${sheet}: ${label}`, element: label, kind: "contrast-setup", message: `closing "${label}" left the reader; the rest of this sheet was not measured`, stack: null, stubsInFlight: [], fatal: false });
        break sheets;
      }
    }
  }

  report.notes.push(`${measured} text runs measured under the ${theme} reading theme, light and dark app`);
  if (shell && measured === 0) {
    report.errors.push({ route: location.pathname, element: null, kind: "contrast-setup", message: "no text was measured: the check is looking at nothing", stack: null, stubsInFlight: [], fatal: false });
  }
  report.readerRendered = Boolean(shell);
  report.ok = report.errors.length === 0;
  report.done = true;
  report.durationMs = Date.now() - startedAt;
  window.__SMOKE_DONE__ = true;
  return report;
}
