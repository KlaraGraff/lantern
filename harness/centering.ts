/**
 * The centring check (`?smoke=centering`), page half.
 *
 * Walks the screens people look at most — every workspace, a book's page,
 * flashcard review, the reader with its controls, the discussion panel and
 * typography — and on each one lists the buttons that have a visible shape
 * (a fill, a border or glass) and whose content is laid out to be centred.
 * For each screen it raises `window.__CENTERING_SHOT__` and waits: the driver
 * (`scripts/smoke-ci.mjs`) screenshots the page, finds the strokes inside
 * every listed button (`harness/centering-pixels.mjs`), and reports a button
 * whose strokes sit more than 1.5px off its centre as `off-center`.
 *
 * Left out on purpose: switches and anything under `[data-centering-exempt]`
 * (which must say why), disabled buttons, a button something else covers, an
 * axis the button does not centre on (a left-aligned row), a label cut off
 * with an ellipsis, and badges or dots positioned over a button (masked out
 * of the pixels, they are not part of what is centred).
 *
 * Every layout starts with a self-test: an icon button drawn 4px off on purpose. If
 * the driver does not catch it, the check is looking at nothing and says so
 * (`centering-setup`).
 */
import i18n from "../src/i18n";
import { WORKSPACES } from "../src/components/workspaces";
import type { SmokeReport } from "./smoke";
import { sleep } from "./task";

const SETTLE_MS = 700;
export const SELF_TEST_LABEL = "centring self-test";

type Box = { x: number; y: number; w: number; h: number };
export type CenteringButton = Box & {
  label: string;
  radius: number;
  ink: [number, number, number];
  masks: Box[];
  axes: { x: boolean; y: boolean };
};

declare global {
  interface Window {
    __CENTERING_SHOT__?: { id: number; where: string; buttons: CenteringButton[] } | null;
    __CENTERING_ACK__?: number;
  }
}

function step(what: string) {
  window.__SMOKE_STEP__ = { at: Date.now(), what };
}

function go(path: string) {
  window.history.pushState({}, "", path);
  window.dispatchEvent(new PopStateEvent("popstate"));
}

async function settle() {
  for (let i = 0; i < 40 && document.getAnimations().some((a) => a.playState === "running" && Number.isFinite(a.effect?.getComputedTiming().endTime ?? Infinity)); i += 1) {
    await sleep(50);
  }
}

function rgb(value: string): [number, number, number, number] | null {
  const match = /rgba?\(([^)]+)\)/.exec(value);
  if (!match) return null;
  const parts = match[1].split(/[\s,/]+/).filter(Boolean).map(Number);
  if (parts.length < 3 || parts.some(Number.isNaN)) return null;
  return [parts[0], parts[1], parts[2], parts[3] ?? 1];
}

function hasShape(style: CSSStyleDeclaration): boolean {
  const fill = rgb(style.backgroundColor);
  if (fill && fill[3] >= 0.05) return true;
  const border = rgb(style.borderTopColor);
  if (parseFloat(style.borderTopWidth) >= 1 && border && border[3] >= 0.1) return true;
  return style.backdropFilter !== "none" && style.backdropFilter !== "";
}

/** Which axes the button's own layout centres its content on. */
function centredAxes(style: CSSStyleDeclaration): { x: boolean; y: boolean } {
  const centre = (value: string) => /(^|\s)center$/.test(value);
  if (style.display.includes("flex")) {
    const column = style.flexDirection.startsWith("column");
    const main = centre(style.justifyContent);
    const cross = centre(style.alignItems);
    return column ? { x: cross, y: main } : { x: main, y: cross };
  }
  if (style.display.includes("grid")) {
    return { x: centre(style.justifyItems) || centre(style.justifyContent), y: centre(style.alignItems) || centre(style.alignContent) };
  }
  // A plain button centres its line box vertically and aligns text by text-align.
  return { x: style.textAlign === "center", y: true };
}

function labelOf(element: HTMLElement): string {
  return (element.getAttribute("aria-label") || element.textContent || element.title || "?").trim().replace(/\s+/g, " ").slice(0, 40);
}

function collect(): CenteringButton[] {
  const out: CenteringButton[] = [];
  for (const element of document.querySelectorAll<HTMLElement>("button, [role=button]")) {
    if (element.closest("[role=switch], [data-centering-exempt], [disabled], [aria-disabled='true']")) continue;
    const r = element.getBoundingClientRect();
    // A button, not a card that happens to be clickable.
    if (r.width < 24 || r.height < 24 || r.height > 64) continue;
    if (r.left < 0 || r.top < 0 || r.right > innerWidth || r.bottom > innerHeight) continue;
    const style = getComputedStyle(element);
    if (style.visibility !== "visible" || Number(style.opacity) < 1) continue;
    if (!hasShape(style)) continue;
    const axes = centredAxes(style);
    // Text sits on its line box by the font's own metrics (ascenders,
    // descenders, CJK vs Latin), not by the button's layout, so a label is
    // held to the horizontal only; an icon alone is held to both.
    if (element.textContent?.trim()) axes.y = false;
    // A label cut off with an ellipsis is as wide as the button allows.
    const clipped = element.scrollWidth > element.clientWidth + 1
      || Array.from(element.querySelectorAll<HTMLElement>("*")).some((c) => getComputedStyle(c).textOverflow === "ellipsis" && c.scrollWidth > c.clientWidth + 1);
    if (clipped) axes.x = false;
    if (!axes.x && !axes.y) continue;
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    if (!hit || !(hit === element || element.contains(hit))) continue;
    // Something laid over a corner (a badge, a due dot) is not what is centred.
    const masks: Box[] = [];
    for (const child of element.querySelectorAll<HTMLElement>("*")) {
      const position = getComputedStyle(child).position;
      if (position !== "absolute" && position !== "fixed") continue;
      const c = child.getBoundingClientRect();
      if (c.width && c.height) masks.push({ x: c.left - 1, y: c.top - 1, w: c.width + 2, h: c.height + 2 });
    }
    const ink = rgb(style.color) ?? [0, 0, 0, 1];
    out.push({
      label: element.dataset.centeringSelftest !== undefined ? SELF_TEST_LABEL : labelOf(element),
      x: r.left,
      y: r.top,
      w: r.width,
      h: r.height,
      radius: parseFloat(style.borderTopLeftRadius) || 0,
      ink: [ink[0], ink[1], ink[2]],
      masks,
      axes,
    });
  }
  return out;
}

let shotId = 0;

/** Hand the screen to the driver and wait until it has taken its picture. */
async function shoot(report: SmokeReport, where: string) {
  await settle();
  const id = ++shotId;
  step(`centring: ${where}`);
  window.__CENTERING_SHOT__ = { id, where, buttons: collect() };
  for (let i = 0; i < 300 && window.__CENTERING_ACK__ !== id; i += 1) await sleep(50);
  window.__CENTERING_SHOT__ = null;
  if (window.__CENTERING_ACK__ !== id) {
    report.errors.push({ route: where, element: null, kind: "centering-setup", message: "the driver never took this screen's picture", stack: null, stubsInFlight: [], fatal: false });
  }
  report.visited.push(where);
  report.actions += 1;
}

/** The self-test button on a blank sheet of its own, so nothing else is measured with it. */
function selfTestSheet(): HTMLElement {
  const sheet = document.createElement("div");
  sheet.style.cssText = "position:fixed;inset:0;z-index:2147483646;background:#888;";
  sheet.appendChild(selfTestButton());
  return sheet;
}

function selfTestButton(): HTMLButtonElement {
  const button = document.createElement("button");
  button.dataset.centeringSelftest = "";
  button.setAttribute("aria-label", SELF_TEST_LABEL);
  // Centred by its layout, pushed 8px right by its padding: 4px off.
  button.style.cssText = "position:fixed;left:40%;top:40%;z-index:2147483647;width:48px;height:48px;padding:0 0 0 8px;border:0;border-radius:999px;background:#fff;color:#000;display:flex;align-items:center;justify-content:center;";
  button.innerHTML = '<svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true"><path d="M10 2v16M2 10h16" stroke="#000" stroke-width="2.5"/></svg>';
  return button;
}

function clickLabel(key: string): boolean {
  const label = i18n.t(key);
  const button = Array.from(document.querySelectorAll<HTMLElement>("button")).find((b) => (b.getAttribute("aria-label") ?? b.textContent?.trim()) === label && b.getBoundingClientRect().width > 0);
  button?.click();
  return Boolean(button);
}

function press(key: string) {
  const target = document.activeElement ?? document.body;
  target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  target.dispatchEvent(new KeyboardEvent("keyup", { key, bubbles: true, cancelable: true }));
}

export async function runCentering(): Promise<SmokeReport> {
  const startedAt = Date.now();
  const report: SmokeReport = {
    ok: true,
    done: false,
    mode: "centering",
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
  const narrow = !window.matchMedia("(min-width: 48rem)").matches;
  const note = (message: string) => report.notes.push(message);

  await sleep(2500);

  // Self-test first, on the library.
  const probe = selfTestSheet();
  document.body.appendChild(probe);
  await shoot(report, "self-test");
  probe.remove();

  // Every workspace: the tab bar on a phone, the nav rail on a desktop.
  for (const [index, workspace] of WORKSPACES.entries()) {
    go("/");
    await sleep(SETTLE_MS);
    const door = narrow
      ? document.querySelectorAll<HTMLButtonElement>("nav button")[index]
      : document.querySelector<HTMLButtonElement>(`[data-nav-filter="${workspace.filter}"]`);
    if (!door) {
      note(`no way into the ${workspace.filter} workspace`);
      continue;
    }
    door.click();
    await sleep(SETTLE_MS * 2);
    await shoot(report, workspace.filter);
  }

  for (const [name, path] of [["book page", "/book/book-epub-reading"], ["flashcards", "/flashcards"]]) {
    go(path);
    await sleep(SETTLE_MS * 3);
    await shoot(report, name);
  }

  go("/reader/book-epub-reading");
  for (let i = 0; i < 60 && !document.querySelector("[data-reader-shell]"); i += 1) await sleep(250);
  await sleep(2500);
  const shell = document.querySelector<HTMLElement>("[data-reader-shell]");
  if (!shell) {
    report.errors.push({ route: "/reader", element: null, kind: "centering-setup", message: "the reader never opened", stack: null, stubsInFlight: [], fatal: false });
  } else if (narrow) {
    const showControls = () => clickLabel("reader.showControls");
    if (showControls()) {
      await sleep(SETTLE_MS);
      await shoot(report, "reader controls");
      for (const [name, key] of [["discussion panel", "reader.aiAssistant"], ["typography", "reader.chrome.typography"]]) {
        let opened = clickLabel(key);
        if (!opened) {
          showControls();
          await sleep(SETTLE_MS);
          opened = clickLabel(key);
        }
        if (!opened) {
          note(`reader: no ${name} button`);
          continue;
        }
        await sleep(SETTLE_MS * 2);
        await shoot(report, name);
        press("Escape");
        await sleep(SETTLE_MS);
        if (!location.pathname.startsWith("/reader")) break;
      }
    } else {
      note("reader: no button to show the controls");
    }
  } else {
    await shoot(report, "reader");
    const tools = Array.from(shell.querySelectorAll<HTMLButtonElement>(".toolbar-group.shrink-0 > button"));
    for (const tool of tools) {
      const label = tool.getAttribute("aria-label") || tool.title || "?";
      tool.click();
      await sleep(SETTLE_MS * 2);
      await shoot(report, `reader: ${label}`);
      if (tool.isConnected) tool.click();
      await sleep(SETTLE_MS);
      if (!location.pathname.startsWith("/reader")) break;
    }
  }
  go("/");

  report.ok = report.errors.length === 0;
  report.done = true;
  report.durationMs = Date.now() - startedAt;
  window.__SMOKE_DONE__ = true;
  return report;
}
