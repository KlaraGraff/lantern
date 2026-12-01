import { lazy, Suspense } from "react";
import { useTranslation } from "react-i18next";
import { BookOpen, ClipboardList } from "lucide-react";
import type { DictionaryWord } from "../../hooks/useDictionary";
import { timeAgo } from "../../utils/timeAgo";
import { contextualReviewAnswer } from "./contextual-review";
import { glossOf, parseDefinition } from "./entry-text";
import MasteryPanel, { type MasteryLevel } from "./MasteryPanel";
import { hasQuizSource, type MergedVocabEntry } from "./merge";
import { isBooklessVocabRow, vocabSourceText } from "./source-label";

// Same deferral as the single-book entry — the markdown renderer only loads
// once this merged panel is actually opened.
const VocabEntryDetails = lazy(() => import("./VocabEntryDetails"));

export type { MasteryLevel };

export interface MergedVocabDetailsProps {
  entry: MergedVocabEntry;
  onOpenRow: (row: DictionaryWord) => void;
  onSetPrimary: (rowId: string) => void;
  onSetMastery: (mastery: MasteryLevel) => void;
}

/** One saved sentence, tied back to the book and place it came from. */
function Encounter({
  row,
  onOpen,
}: {
  row: DictionaryWord;
  onOpen: () => void;
}) {
  const { t } = useTranslation();
  const sentence = row.context_sentence?.trim() || null;
  const marked = contextualReviewAnswer(sentence, row.word);
  // 词卷那一遇没有书也没有 CFI，「回到原文」无处可去，整个按钮不出现。
  const bookless = isBooklessVocabRow(row);
  return (
    <div className="rounded-md border border-border-light bg-bg-muted px-2.5 py-2">
      <div className="flex items-center gap-1.5 text-caption text-text-muted">
        {bookless ? <ClipboardList size={10} className="shrink-0" /> : <BookOpen size={10} className="shrink-0" />}
        <span className="max-w-[180px] truncate">{vocabSourceText(row, t)}</span>
        {row.chapter && <>
          <span aria-hidden="true">·</span>
          <span className="max-w-[150px] truncate">{row.chapter}</span>
        </>}
        <span aria-hidden="true">·</span>
        <span className="shrink-0">{timeAgo(row.created_at)}</span>
        {!bookless && (
          <button
            type="button"
            onClick={onOpen}
            className="ml-auto flex h-5 shrink-0 items-center gap-1 rounded px-1.5 text-caption text-accent-text hover:bg-accent-bg cursor-pointer"
          >
            {t("vocab.merged.backToSource")}
          </button>
        )}
      </div>
      {sentence && (
        <p className="mt-1.5 font-serif text-caption leading-[1.7] text-text-secondary">
          {marked
            ? <>{marked.before}<mark className="rounded bg-accent-bg px-0.5 font-semibold text-accent-text">{marked.answer}</mark>{marked.after}</>
            : sentence}
        </p>
      )}
    </div>
  );
}

/**
 * The expanded body of a word that lives in more than one book: one definition,
 * every place it was met, the notes, and a single mastery control — because
 * after the merge there is only one schedule to move.
 */
export default function MergedVocabDetails({
  entry,
  onOpenRow,
  onSetPrimary,
  onSetMastery,
}: MergedVocabDetailsProps) {
  const { t } = useTranslation();
  const bookCount = entry.books.length;
  // 来源里混着词卷时，「N 本书」的文案全部换成「N 处」的中性说法
  const mixedSources = hasQuizSource(entry.books);
  return (
    <>
      <Suspense fallback={null}><VocabEntryDetails
        word={entry.primary}
        onOpenInReader={isBooklessVocabRow(entry.primary) ? undefined : () => onOpenRow(entry.primary)}
        afterDefinition={entry.altRows.length > 0 && (
          <details className="rounded-md border border-dashed border-border bg-bg-muted px-2.5 py-2">
            <summary className="cursor-pointer text-caption text-accent-text">
              {t("vocab.merged.altDefinitions", { count: entry.altRows.length })}
            </summary>
            {entry.altRows.map((row) => (
              <div key={row.id} className="mt-2 border-t border-border-light pt-2">
                <p className="text-caption leading-[1.6] text-text-secondary">
                  {glossOf(parseDefinition(row.definition).definition)}
                </p>
                <div className="mt-1 flex items-center gap-2 text-caption text-text-muted">
                  <span className="min-w-0 truncate">
                    {t("vocab.entry.savedIn", { source: vocabSourceText(row, t) })}
                  </span>
                  <button
                    type="button"
                    onClick={() => onSetPrimary(row.id)}
                    className="ml-auto flex h-5 shrink-0 items-center rounded px-1.5 text-caption text-accent-text hover:bg-accent-bg cursor-pointer"
                  >
                    {t("vocab.merged.makePrimary")}
                  </button>
                </div>
              </div>
            ))}
            <p className="mt-2 text-caption leading-[1.5] text-text-muted">{t("vocab.merged.altHint")}</p>
          </details>
        )}
        encounters={(
          <section className="flex flex-col gap-1.5">
            <h3 className="text-micro font-semibold uppercase tracking-[0.4px] text-text-muted">
              {t(mixedSources ? "vocab.merged.encountersMixed" : "vocab.merged.encounters", { count: bookCount })}
            </h3>
            {entry.rows.map((row) => (
              <Encounter key={row.id} row={row} onOpen={() => onOpenRow(row)} />
            ))}
          </section>
        )}
      /></Suspense>
      <MasteryPanel
        word={entry.primary}
        onSetMastery={onSetMastery}
        sharedBookCount={bookCount}
        sharedSourcesMixed={mixedSources}
      />
    </>
  );
}
