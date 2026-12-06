import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import test from "node:test";

/**
 * Escape closes the topmost layer and nothing under it, and Android's back
 * arrives as Escape (`android-shell.ts`). A layer gets that by joining the
 * layer stack (`layer-stack.ts`): through the shared `Dialog`, `useModalKeys`,
 * or `pushKeyLayer` for a menu. Four layers once drew themselves and answered
 * no Escape at all — on Android, back on the book open card sent the whole app
 * to the background, the card still up. Components cannot be mounted here, so
 * what is pinned is that each of them joins the stack, and that every dimmed
 * full-screen layer does, or answers Escape itself for a reason written below.
 */
const src = path.join(import.meta.dirname, "../src");
const read = (file: string) => readFileSync(path.join(src, file), "utf8");

const JOINS_STACK = /useModalKeys\(|pushKeyLayer\(|<Dialog\b/;

test("the open card answers Escape as its ✕ does, as a modal dialog", () => {
  const card = read("components/BookOpenCard.tsx");
  assert.match(card, /useModalKeys\(panelRef, onClose,/);
  assert.match(card, /ref=\{panelRef\}\s+role="dialog"\s+aria-modal="true"/);
});

test("the discussion delete confirm is the shared dialog", () => {
  const view = read("components/ChatDetailView.tsx");
  assert.match(view, /<Dialog\s+open=\{deleteConfirm\}/);
  assert.doesNotMatch(view, /fixed inset-0/);
});

test("the AI panel's chat list and the vocabulary export menu close on Escape first", () => {
  assert.match(read("components/AiPanel.tsx"), /if \(!pickerOpen\) return;\s+return pushKeyLayer\(\{ onEscape: \(\) => setPickerOpen\(false\) \}\);/);
  assert.match(read("components/DictionaryContent.tsx"), /if \(!backupMenuOpen\) return;\s+return pushKeyLayer\(\{ onEscape: \(\) => setBackupMenuOpen\(false\) \}\);/);
});

/** Dimmed full-screen layers that answer Escape with their own listener. */
const OWN_ESCAPE: Record<string, string> = {
  // Escape walks the settings' own levels (a sub-page, a preview, then the
  // modal) from a document listener; dialogs over it are on the stack and
  // answer first, in the capture phase.
  "components/SettingsModal.tsx": "walks its own levels",
  // The palettes keep focus in their search field and close from its keydown.
  "components/command-palette/CommandPalette.tsx": "closes from its field",
  "components/command-palette/ReaderChapterPalette.tsx": "closes from its field",
  // Above everything (the system layer); Escape finishes the walkthrough.
  "components/onboarding/OnboardingCard.tsx": "finishes from a capture listener",
};

function components(dir: string): string[] {
  return readdirSync(path.join(src, dir), { withFileTypes: true }).flatMap((entry) => {
    const file = path.posix.join(dir, entry.name);
    if (entry.isDirectory()) return components(file);
    return entry.name.endsWith(".tsx") && !entry.name.includes(".test.") ? [file] : [];
  });
}

test("every dimmed full-screen layer joins the stack or answers Escape itself", () => {
  const dimmed = [...components("components"), ...components("pages")].filter((file) =>
    /className=\{?["`][^"`]*\bfixed inset-0\b[^"`]*\bbg-overlay\b/.test(read(file)),
  );
  assert.ok(dimmed.includes("components/BookOpenCard.tsx"), "the scan no longer sees the open card's scrim");
  assert.ok(dimmed.includes("components/ui/Dialog.tsx"), "the scan no longer sees the shared dialog's scrim");
  for (const file of dimmed) {
    const source = read(file);
    if (file in OWN_ESCAPE) {
      assert.match(source, /Escape/, `${file} is listed as answering Escape itself`);
      continue;
    }
    assert.match(source, JOINS_STACK, `${file} draws a dimmed layer that Escape and Android's back cannot close`);
  }
});
