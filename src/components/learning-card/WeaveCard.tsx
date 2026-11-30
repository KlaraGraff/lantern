import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { X } from "lucide-react";
import type { ReaderInteraction } from "../reader-interaction";
import type { WeaveCardItem } from "../weave";

export type WeaveCardAction = "know" | "collect";

interface WeaveCardProps {
  interaction: ReaderInteraction;
  item: WeaveCardItem;
  onAction: (action: WeaveCardAction) => Promise<void> | void;
  onClose: () => void;
}

const CARD_WIDTH = 280;

/**
 * The card a tap on a swapped word opens: the English and the Chinese it
 * replaced. Everything it shows came with the chapter, so it opens at once.
 */
export default function WeaveCard({ interaction, item, onAction, onClose }: WeaveCardProps) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState<WeaveCardAction | null>(null);
  const ref = useRef<HTMLDivElement>(null);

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

  const rect = interaction.anchorRect;
  const left = Math.max(8, Math.min(rect.left, window.innerWidth - CARD_WIDTH - 8));
  const below = rect.bottom + 8;
  const top = below + 170 > window.innerHeight ? Math.max(8, rect.top - 178) : below;

  const run = async (action: WeaveCardAction) => {
    if (busy) return;
    setBusy(action);
    try {
      await onAction(action);
    } finally {
      setBusy(null);
    }
  };

  const button = "rounded-md px-2.5 py-1.5 text-[12px] font-medium disabled:opacity-50";
  return (
    <div
      ref={ref}
      role="dialog"
      aria-label={t("learningCard.weave.title")}
      className="fixed z-50 flex flex-col overflow-hidden rounded-[10px] border border-border bg-bg-surface shadow-lg"
      style={{ left, top, width: CARD_WIDTH }}
    >
      <div className="flex items-center gap-2 border-b border-border/60 bg-accent-bg px-4 py-2">
        <h2 className="min-w-0 flex-1 text-[13px] font-semibold leading-5 text-accent-text">
          {t("learningCard.weave.title")}
        </h2>
        <button
          type="button"
          onClick={onClose}
          title={t("learningCard.weave.close")}
          className="flex size-7 touch:size-11 items-center justify-center rounded-md text-text-muted hover:bg-bg-surface/70"
        >
          <X size={14} aria-hidden="true" />
        </button>
      </div>
      <div className="px-4 py-3">
        <p className="font-serif text-[18px] font-semibold text-text-primary">{item.english}</p>
        <p className="mt-1 text-[14px] leading-5 text-text-primary">{item.quote}</p>
        {item.inVocab && (
          <p className="mt-2 text-[11px] leading-4 text-text-muted">{t("learningCard.weave.inVocab")}</p>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-1.5 border-t border-border/70 px-3 py-2">
        <button type="button" disabled={busy !== null} onClick={() => void run("know")} className={`${button} text-text-secondary hover:bg-bg-input`}>
          {t("learningCard.weave.know")}
        </button>
        {!item.inVocab && (
          <button type="button" disabled={busy !== null} onClick={() => void run("collect")} className={`${button} ml-auto bg-accent-bg text-accent-text hover:opacity-90`}>
            {t("learningCard.weave.collect")}
          </button>
        )}
      </div>
    </div>
  );
}
