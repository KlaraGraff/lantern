import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { X } from "lucide-react";
import type { ReaderInteraction } from "../reader-interaction";
import type { SentenceGlossCardItem } from "../sentence-gloss";

export type SentenceGlossCardAction = "know" | "explain";

interface SentenceGlossCardProps {
  interaction: ReaderInteraction;
  item: SentenceGlossCardItem;
  onAction: (action: SentenceGlossCardAction) => Promise<void> | void;
  onClose: () => void;
}

const CARD_WIDTH = 320;

/**
 * The card a tap on a sentence's translation line opens: the translation
 * again at a readable size, why the sentence was picked, and the two answers
 * — 这句我懂 (stop translating sentences like it) and 详细讲讲 (hand the
 * sentence to the ordinary lookup card, the only path that calls AI here).
 * Same frame as the pregloss card.
 */
export default function SentenceGlossCard({ interaction, item, onAction, onClose }: SentenceGlossCardProps) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState<SentenceGlossCardAction | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(180);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    const onPointer = (event: PointerEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) onClose();
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onPointer, true);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", onPointer, true);
    };
  }, [onClose]);

  useLayoutEffect(() => {
    if (ref.current) setHeight(ref.current.offsetHeight);
  }, [item]);

  const rect = interaction.anchorRect;
  const width = Math.min(CARD_WIDTH, window.innerWidth - 16);
  const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
  const below = rect.bottom + 8;
  const top = below + height > window.innerHeight ? Math.max(8, rect.top - height - 8) : below;

  const run = async (action: SentenceGlossCardAction) => {
    if (busy) return;
    setBusy(action);
    try {
      await onAction(action);
    } finally {
      setBusy(null);
    }
  };

  const button = "whitespace-nowrap rounded-md px-2.5 py-1.5 text-[12px] font-medium disabled:opacity-50";
  return (
    <div
      ref={ref}
      role="dialog"
      data-sentence-gloss-card=""
      aria-label={t("learningCard.sentenceGloss.title")}
      className="fixed z-50 flex flex-col overflow-hidden rounded-[10px] border border-border bg-bg-surface shadow-lg"
      style={{ left, top, width }}
    >
      <div className="flex items-center gap-2 border-b border-border/60 bg-accent-bg px-4 py-2">
        <h2 className="min-w-0 flex-1 text-[13px] font-semibold leading-5 text-accent-text">
          {t("learningCard.sentenceGloss.title")}
        </h2>
        <button
          type="button"
          onClick={onClose}
          title={t("learningCard.sentenceGloss.close")}
          className="flex size-7 touch:size-11 items-center justify-center rounded-md text-text-muted hover:bg-bg-surface/70"
        >
          <X size={14} aria-hidden="true" />
        </button>
      </div>
      <div className="max-h-[40vh] overflow-y-auto px-4 py-3">
        <p lang="zh-Hans" className="text-[14px] leading-6 text-text-primary">{item.translation}</p>
        <p className="mt-2 text-[11px] leading-4 text-text-muted">
          {t(`learningCard.sentenceGloss.reason.${item.reason}`, { level: item.level })}
        </p>
      </div>
      <div className="flex items-center gap-1.5 border-t border-border/70 px-3 py-2">
        <button type="button" disabled={busy !== null} onClick={() => void run("know")} className={`${button} text-text-secondary hover:bg-bg-input`}>
          {t("learningCard.sentenceGloss.know")}
        </button>
        <button type="button" disabled={busy !== null} onClick={() => void run("explain")} className={`${button} ml-auto bg-accent-bg text-accent-text hover:opacity-90`}>
          {t("learningCard.sentenceGloss.explain")}
        </button>
      </div>
    </div>
  );
}
