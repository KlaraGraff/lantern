import { useCallback, useEffect, useRef, useState } from "react";
import { PresenceLayer, usePresence } from "./presence";
import { invoke } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import { writeTextFile } from "@tauri-apps/plugin-fs";
import { ChevronRight, Download, FileWarning, Loader2, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { getFocusableElements, trapTabKey } from "./focus-trap";
import type { Highlight } from "../hooks/useBookmarks";
import type { DictionaryWord } from "../hooks/useDictionary";
import { countExportFields, defaultExportFields, effectiveExportFields, exportCounts, exportFieldBlock, exportFieldGroups, exportFilename, filterExportRecords, isCustomExportFields, previewExport, selectionForFormat, serializeExport, type ExportFieldKey, type ExportFields, type ExportFormat, type ExportRecord, type ExportSelection } from "../pages/reader/reader-export";

interface ReaderExportDialogProps {
  open: boolean;
  bookId: string;
  bookTitle: string;
  onClose: () => void;
  resolveChapter: (cfi: string) => Promise<string | undefined>;
}

type Status = "ready" | "preparing" | "saving" | "success" | "error";

interface SelectionNotePage {
  notes: { location: string | null; content: string }[];
  next_cursor: string | null;
}

async function resolveChapters(records: ExportRecord[], resolveChapter: ReaderExportDialogProps["resolveChapter"]) {
  const output = [...records];
  let index = 0;
  const worker = async () => {
    while (index < output.length) {
      const current = index++;
      const record = output[current];
      if (!record.cfi) continue;
      try { output[current] = { ...record, chapter: await resolveChapter(record.cfi) }; } catch { /* chapter is optional */ }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, output.length) }, worker));
  return output;
}

/**
 * A highlight carries no text of its own. What the reader wrote about the
 * passage is a note anchored at the same range, so the export joins the two
 * on `location == cfi_range` — the same opaque-string rule the Annotations
 * page folds by. Notes arrive newest first, so the first one at an anchor
 * wins, matching what that page shows.
 */
async function loadHighlightNotes(bookId: string): Promise<Map<string, string>> {
  const byAnchor = new Map<string, string>();
  let cursor: string | null = null;
  do {
    const page: SelectionNotePage = await invoke<SelectionNotePage>("list_notes", {
      bookId,
      anchorKind: "selection",
      cursor,
      limit: 200,
    });
    for (const note of page.notes) {
      if (note.location && !byAnchor.has(note.location)) byAnchor.set(note.location, note.content);
    }
    cursor = page.next_cursor;
  } while (cursor);
  return byAnchor;
}

function toExportRecords(highlights: Highlight[], words: DictionaryWord[], bookTitle: string, notes: Map<string, string>): ExportRecord[] {
  return [
    ...highlights.map((item) => ({ kind: "highlight" as const, bookTitle, sourceText: item.text_content || undefined, note: notes.get(item.cfi_range) || undefined, color: item.color, cfi: item.cfi_range, createdAt: new Date(item.created_at).toISOString() })),
    ...words.map((item) => ({ kind: "vocabulary" as const, bookTitle: bookTitle || item.book_title || "", word: item.word, definition: item.definition, context: item.context_sentence || undefined, contextExplanation: item.context_explanation || undefined, mastery: item.mastery, cfi: item.cfi || undefined, createdAt: new Date(item.created_at).toISOString() })),
  ];
}

export default function ReaderExportDialog({ open, bookId, bookTitle, onClose, resolveChapter }: ReaderExportDialogProps) {
  const { t, i18n } = useTranslation();
  const dialogRef = useRef<HTMLElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const statusActionRef = useRef<HTMLButtonElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const requestGenerationRef = useRef(0);
  /** The content selection Anki displaced, held so that leaving Anki restores it. */
  const beforeAnkiRef = useRef<ExportSelection | null>(null);
  const [records, setRecords] = useState<ExportRecord[]>([]);
  const [selection, setSelection] = useState<ExportSelection>({ highlights: true, vocabulary: true });
  const [format, setFormat] = useState<ExportFormat>("markdown");
  const [fields, setFields] = useState<ExportFields>(() => defaultExportFields("markdown"));
  const [fieldsOpen, setFieldsOpen] = useState(false);
  const [status, setStatus] = useState<Status>("ready");
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) return;
    openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    titleRef.current?.focus();
    return () => openerRef.current?.focus();
  }, [open]);
  useEffect(() => {
    if (open) return;
    requestGenerationRef.current += 1;
    setRecords([]); setStatus("ready"); setError(""); setFormat("markdown"); setSelection({ highlights: true, vocabulary: true });
    setFields(defaultExportFields("markdown")); setFieldsOpen(false); beforeAnkiRef.current = null;
  }, [open]);

  const loadRecords = useCallback(async () => {
    const generation = ++requestGenerationRef.current;
    setStatus("preparing"); setError(""); setRecords([]);
    try {
      const [highlights, allWords, notes] = await Promise.all([
        invoke<Highlight[]>("list_highlights", { bookId }),
        invoke<DictionaryWord[]>("list_vocab_words", { bookId }),
        loadHighlightNotes(bookId),
      ]);
      // Same rule as the vocab list itself: a watchlist word (first lookup,
      // not yet saved) isn't something the reader asked to keep, so it isn't
      // something they'd expect in an export of their vocabulary.
      const words = allWords.filter((word) => word.list_status === "confirmed");
      const resolved = await resolveChapters(toExportRecords(highlights, words, bookTitle, notes), resolveChapter);
      if (generation !== requestGenerationRef.current) return;
      setRecords(resolved); setStatus("ready");
    } catch (reason) {
      if (generation !== requestGenerationRef.current) return;
      console.error("Reader export data load failed", { bookId });
      setError(reason instanceof Error ? reason.message : t("readerExport.failed"));
      setStatus("error");
    }
  }, [bookId, bookTitle, resolveChapter, t]);

  useEffect(() => {
    if (!open) return;
    void loadRecords();
    return () => { requestGenerationRef.current += 1; };
  }, [loadRecords, open]);

  useEffect(() => {
    if (!open || (status !== "success" && status !== "error")) return;
    const frame = window.requestAnimationFrame(() => statusActionRef.current?.focus());
    return () => window.cancelAnimationFrame(frame);
  }, [open, status]);

  const activeSelection = format === "anki" ? { highlights: false, vocabulary: true } : selection;
  const selected = filterExportRecords(records, activeSelection, format);
  const counts = exportCounts(selected);
  const chinese = i18n.language.startsWith("zh");
  // A field the current format or content selection rules out is never written,
  // so the preview and the file both read from the same resolved set.
  const activeFields = effectiveExportFields(fields, format, activeSelection);
  const customFields = isCustomExportFields(fields, format);
  const preview = previewExport(selected, bookTitle, format, chinese, activeFields);
  const empty = selected.length === 0;

  useEffect(() => {
    if (!open || status !== "ready" || !empty) return;
    const frame = window.requestAnimationFrame(() => titleRef.current?.focus());
    return () => window.cancelAnimationFrame(frame);
  }, [empty, open, status]);

  // The field set resets on every format switch; the content selection only
  // moves when Anki forces it (see selectionForFormat).
  const chooseFormat = (next: ExportFormat) => {
    const resolved = selectionForFormat(next, format, selection, beforeAnkiRef.current);
    beforeAnkiRef.current = resolved.remember;
    setSelection(resolved.selection);
    setFormat(next);
    setFields(defaultExportFields(next));
    setFieldsOpen(false);
  };
  const toggle = (kind: keyof ExportSelection) => setSelection((current) => ({ ...current, [kind]: !current[kind] }));
  const toggleField = (key: ExportFieldKey) => setFields((current) => ({ ...current, [key]: !current[key] }));
  const exportFile = async () => {
    if (empty || status !== "ready") return;
    setError("");
    const generation = requestGenerationRef.current;
    try {
      const content = serializeExport(selected, bookTitle, format, chinese, activeFields);
      setStatus("saving");
      const path = await save({ defaultPath: exportFilename(bookTitle, format, chinese), filters: [{ name: format === "markdown" ? "Markdown" : "CSV", extensions: [format === "markdown" ? "md" : "csv"] }] });
      if (generation !== requestGenerationRef.current) return;
      if (!path) { setStatus("ready"); return; }
      await writeTextFile(path, content);
      if (generation !== requestGenerationRef.current) return;
      setStatus("success");
    } catch (reason) {
      if (generation !== requestGenerationRef.current) return;
      console.error("Reader export failed", { format, count: selected.length });
      setError(reason instanceof Error ? reason.message : t("readerExport.failed"));
      setStatus("error");
    }
  };
  const onDialogKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === "Escape" && status !== "saving") { event.preventDefault(); onClose(); return; }
    if (event.key !== "Tab") return;
    // The heading is `tabIndex={-1}` — deliberately out of the tab order, but
    // kept at the head of the ring so Shift+Tab off the first control lands on
    // the title rather than escaping the dialog.
    const ring = [titleRef.current, ...getFocusableElements(dialogRef.current)].filter(
      (item): item is HTMLElement => item !== null,
    );
    trapTabKey(event, dialogRef.current, { elements: ring, recoverOutsideFocus: true });
  };
  const presence = usePresence(open);
  if (!presence.mounted) return null;

  return <PresenceLayer presence={presence}><div className="motion-scrim fixed inset-0 z-50 flex items-center justify-center bg-overlay p-4" onKeyDown={onDialogKeyDown} onPointerDown={(event) => { if (event.currentTarget === event.target && status !== "saving") onClose(); }}>
    <section ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby="reader-export-title" className="motion-dialog surface-dialog w-full max-w-3xl overflow-hidden">
      <header className="flex items-start gap-4 border-b border-border px-6 py-5">
        <div><h2 id="reader-export-title" ref={titleRef} tabIndex={-1} className="text-title font-semibold outline-none">{format === "anki" ? t("readerExport.ankiTitle") : t("readerExport.title")}</h2><p className="mt-1 text-callout text-text-muted">{t("readerExport.subtitle")}</p></div>
        <button disabled={status === "saving"} onClick={onClose} aria-label={t("common.close")} className="ml-auto rounded-md p-1 text-text-muted hover:bg-bg-input hover:text-text-primary disabled:cursor-wait disabled:opacity-40"><X size={18} /></button>
      </header>
      {status === "preparing" ? <div className="grid min-h-80 place-items-center p-8 text-center" role="status" aria-live="polite"><div><Loader2 size={28} className="mx-auto animate-spin text-accent-text motion-reduce:animate-none" /><p className="mt-4 text-callout text-text-muted">{t("readerExport.preparing")}</p></div></div> : status === "success" || status === "error" ? <div className="grid min-h-80 place-items-center p-8 text-center" role={status === "success" ? "status" : undefined} aria-live={status === "success" ? "polite" : undefined}>
        {status === "success" ? <Download size={32} className="text-green-600" /> : <FileWarning size={32} className="text-red-600" />}
        <div className="-mt-20"><h3 className="text-subhead font-semibold">{status === "success" ? t("readerExport.success") : t("readerExport.failed")}</h3><p role={status === "error" ? "alert" : undefined} className="mt-2 max-w-md text-callout text-text-muted">{status === "success" ? t(format === "anki" ? "readerExport.ankiSuccessDetail" : "readerExport.successDetail") : t("readerExport.failureDetail", { error })}</p><button ref={statusActionRef} onClick={status === "success" ? onClose : records.length ? () => setStatus("ready") : loadRecords} className="mt-5 rounded-lg bg-accent px-4 py-2 text-callout font-medium text-on-accent">{status === "success" ? t("common.close") : t("readerExport.tryAgain")}</button></div>
      </div> : empty ? <div className="grid min-h-80 place-items-center p-8 text-center" role="status" aria-live="polite"><FileWarning size={30} className="text-text-muted" /><div className="-mt-20"><h3 className="font-semibold">{t("readerExport.emptyTitle")}</h3><p className="mt-2 max-w-sm text-callout text-text-muted">{t("readerExport.emptyDetail")}</p></div></div> : <>
        <div className="grid max-h-[62vh] grid-cols-1 overflow-auto md:grid-cols-[1fr_1fr]">
          <div className="space-y-5 border-border p-6 md:border-r">
            <fieldset><legend className="mb-2 text-callout font-medium">{t("readerExport.contents")}</legend><div className="grid grid-cols-2 gap-2">
              {(["highlights", "vocabulary"] as const).map((kind) => <label key={kind} className={`rounded-lg border p-3 ${activeSelection[kind] ? "border-accent bg-accent/5" : "border-border"} ${format === "anki" && kind === "highlights" ? "opacity-50" : ""}`}><input type="checkbox" checked={activeSelection[kind]} disabled={format === "anki"} onChange={() => toggle(kind)} className="mr-2 accent-accent" />{t(`readerExport.${kind}`)}<span className="mt-1 block text-caption text-text-muted">{exportCounts(records)[kind]}</span></label>)}
            </div>
            {format === "anki" && <p className="mt-2 text-caption text-text-muted">{t("readerExport.highlightsDisabledAnki")}</p>}
            </fieldset>
            <fieldset><legend className="mb-2 text-callout font-medium">{t("readerExport.format")}</legend><div className="grid grid-cols-3 rounded-lg bg-bg-input p-1">{(["markdown", "csv", "anki"] as const).map((item) => <button key={item} onClick={() => chooseFormat(item)} className={`rounded-md py-2 text-caption ${format === item ? "bg-bg-surface font-semibold shadow-sm" : "text-text-muted"}`}>{t(`readerExport.format.${item}`)}</button>)}</div></fieldset>
            <section className="border-y border-border">
              {/* The whole row is the disclosure — one tab stop, one hit target
                  — with "restore defaults" lifted above it so it stays its own
                  control instead of also toggling the section. */}
              <div className="group relative flex items-center gap-2 py-2.5">
                <button type="button" onClick={() => setFieldsOpen((current) => !current)} aria-expanded={fieldsOpen} aria-controls="reader-export-fields" aria-label={t("readerExport.fields")} className="absolute inset-0 rounded-sm" />
                <span className="pointer-events-none flex items-center gap-1.5 text-caption font-medium text-text-muted group-hover:text-text-primary"><ChevronRight size={12} className={`transition-transform motion-reduce:transition-none ${fieldsOpen ? "rotate-90" : ""}`} />{t("readerExport.fields")}</span>
                <span className={`pointer-events-none ml-auto text-caption ${customFields ? "text-accent-text" : "text-text-muted"}`}>{t(customFields ? "readerExport.fieldsCustom" : "readerExport.fieldsDefault", { count: countExportFields(activeFields), formatName: t(`readerExport.format.${format}`) })}</span>
                {customFields ? <button type="button" onClick={() => setFields(defaultExportFields(format))} className="relative text-caption text-accent-text underline decoration-accent underline-offset-2">{t("readerExport.fieldsRestore")}</button> : null}
                <span className="pointer-events-none text-caption text-text-muted">{fieldsOpen ? t("readerExport.fieldsCollapse") : t("readerExport.fieldsExpand")}</span>
              </div>
              {fieldsOpen ? <div id="reader-export-fields" className="mb-3 rounded-lg border border-border bg-bg-muted px-3 pb-2">
                {exportFieldGroups.map(({ group, keys }) => <div key={group} className="border-t border-border py-2.5 first:border-t-0">
                  <p className="mb-1.5 text-micro font-semibold tracking-wider text-text-muted uppercase">{t(`readerExport.fieldGroup.${group}`)}</p>
                  <div className="grid grid-cols-2 gap-x-3 gap-y-1.5">
                    {keys.map((key) => {
                      const blocked = exportFieldBlock(key, format, activeSelection);
                      return <label key={key} title={blocked ? t(`readerExport.fieldBlocked.${blocked}Hint`) : undefined} className={`flex min-w-0 items-center gap-1.5 text-caption ${blocked ? "cursor-not-allowed opacity-50" : "cursor-pointer text-text-muted hover:text-text-primary"}`}>
                        <input type="checkbox" checked={activeFields[key]} disabled={!!blocked} onChange={() => toggleField(key)} className="accent-accent" />
                        <span className="truncate">{t(`readerExport.field.${key}`)}</span>
                        {blocked ? <span className="shrink-0 text-caption text-text-muted">{t(`readerExport.fieldBlocked.${blocked}`)}</span> : null}
                      </label>;
                    })}
                  </div>
                </div>)}
                {format === "anki" ? <p className="border-t border-border pt-2 text-caption leading-relaxed text-text-muted">{t("readerExport.fieldsAnkiNote")}</p> : null}
              </div> : null}
            </section>
            <p className="rounded-lg bg-bg-input p-3 text-caption leading-5 text-text-muted">{t("readerExport.privacy")}</p>
          </div>
          <div className="bg-bg-muted p-6"><div className="mb-2 flex justify-between text-callout font-medium"><span>{t("readerExport.preview")}</span><span className="font-normal text-text-muted">{t("readerExport.firstTwo")}</span></div><pre className="min-h-60 overflow-auto whitespace-pre-wrap rounded-lg border border-border bg-bg-surface p-4 text-caption leading-5 text-text-body">{preview}</pre><div className="mt-2 rounded-md border border-border bg-bg-surface px-3 py-2 text-caption text-text-muted">{exportFilename(bookTitle, format, chinese)}</div></div>
        </div>
        {/* Anki never carries a highlight, so quoting a highlight count of zero
            is noise that reads like something went wrong. */}
        <footer className="flex items-center gap-3 border-t border-border px-6 py-4"><span className="text-caption text-text-muted">{format === "anki" ? t("readerExport.ankiSummary", counts) : t("readerExport.summary", counts)}</span><span className="flex-1" /><button disabled={status === "saving"} onClick={onClose} className="rounded-lg border border-border px-4 py-2 text-callout disabled:cursor-wait disabled:opacity-40">{t("common.cancel")}</button><button disabled={status !== "ready"} onClick={exportFile} className="flex items-center gap-2 rounded-lg bg-accent px-4 py-2 text-callout font-medium text-on-accent disabled:opacity-50">{status === "saving" ? <Loader2 size={16} className="animate-spin motion-reduce:animate-none" /> : null}{status === "saving" ? t("readerExport.saving") : t("readerExport.chooseLocation")}</button><span className="sr-only" role="status" aria-live="polite">{status === "saving" ? t("readerExport.saving") : ""}</span></footer>
      </>}
    </section>
  </div></PresenceLayer>;
}
