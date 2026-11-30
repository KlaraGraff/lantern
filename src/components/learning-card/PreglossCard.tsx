import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { X } from "lucide-react";
import type { ReaderInteraction } from "../reader-interaction";
import type { PreglossKind } from "../pregloss";

/** What the tapped pregloss gloss carried (written on its wrapper at install). */
export interface PreglossCardItem {
  lemma: string;
  kind: PreglossKind;
  level: string;
  gloss: string;
}

export type PreglossCardAction = "know" | "collect" | "explain";

interface PreglossCardProps {
  interaction: ReaderInteraction;
  item: PreglossCardItem;
  onAction: (action: PreglossCardAction) => Promise<void> | void;
  onClose: () => void;
}

const CARD_WIDTH = 280;
/**
 * Widest the card may grow to keep its three buttons on one line. Chinese
 * labels fit the base width; the English ones ("Add to vocabulary", "Explain
 * more") need a little more, and a wrapped button row reads as two rows of
 * actions.
 */
const CARD_MAX_WIDTH = 360;

/**
 * The card a tap on a pregloss gloss opens. It already has everything it
 * shows — the in-sentence meaning came with the chapter — so it opens at
 * once and never calls AI itself; only 详细讲讲 does, by handing the word to
 * the ordinary lookup card.
 */
export default function PreglossCard({ interaction, item, onAction, onClose }: PreglossCardProps) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState<PreglossCardAction | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(CARD_WIDTH);
  useLayoutEffect(() => {
    if (ref.current) setWidth(ref.current.offsetWidth);
  }, [item]);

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
  const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
  const below = rect.bottom + 8;
  const top = below + 170 > window.innerHeight ? Math.max(8, rect.top - 178) : below;

  const run = async (action: PreglossCardAction) => {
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
      aria-label={t("learningCard.pregloss.title")}
      className="fixed z-50 flex flex-col overflow-hidden rounded-[10px] border border-border bg-bg-surface shadow-lg"
      style={{ left, top, width: "max-content", minWidth: CARD_WIDTH, maxWidth: `min(${CARD_MAX_WIDTH}px, calc(100vw - 16px))` }}
    >
      <div className="flex items-center gap-2 border-b border-border/60 bg-accent-bg px-4 py-2">
        <h2 className="min-w-0 flex-1 text-[13px] font-semibold leading-5 text-accent-text">
          {t("learningCard.pregloss.title")}
        </h2>
        <button
          type="button"
          onClick={onClose}
          title={t("learningCard.pregloss.close")}
          className="flex size-7 touch:size-11 items-center justify-center rounded-md text-text-muted hover:bg-bg-surface/70"
        >
          <X size={14} aria-hidden="true" />
        </button>
      </div>
      <div className="px-4 py-3">
        <p className="font-serif text-[16px] font-semibold text-text-primary">{interaction.text}</p>
        <p className="mt-1 text-[14px] leading-5 text-text-primary">{item.gloss}</p>
        <p className="mt-2 text-[11px] leading-4 text-text-muted">
          {t(`learningCard.pregloss.reason.${item.kind}`, { level: item.level })}
        </p>
      </div>
      <div className="flex items-center gap-1.5 border-t border-border/70 px-3 py-2">
        <button type="button" disabled={busy !== null} onClick={() => void run("know")} className={`${button} text-text-secondary hover:bg-bg-input`}>
          {t("learningCard.pregloss.know")}
        </button>
        <button type="button" disabled={busy !== null} onClick={() => void run("collect")} className={`${button} text-text-secondary hover:bg-bg-input`}>
          {t("learningCard.pregloss.collect")}
        </button>
        <button type="button" disabled={busy !== null} onClick={() => void run("explain")} className={`${button} ml-auto bg-accent-bg text-accent-text hover:opacity-90`}>
          {t("learningCard.pregloss.explain")}
        </button>
      </div>
    </div>
  );
}
