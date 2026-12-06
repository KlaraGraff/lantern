import type { ReactNode } from "react";

interface TagProps {
  children: ReactNode;
  /** The tag sits on a tinted (selected) row: a surface ground keeps it apart from the tint. */
  onTint?: boolean;
}

/**
 * A small neutral label beside a name: 「推荐」 in onboarding, the jobs a
 * model does on the 模型 page. Never amber — amber is for what to do and for
 * progress (R1) — and never a button. See `docs/design/ui.md` (Tag).
 */
export default function Tag({ children, onTint = false }: TagProps) {
  return (
    <span
      className={`inline-flex shrink-0 items-center rounded-sm px-1.5 py-0.5 text-micro font-medium text-text-secondary ${
        onTint ? "bg-bg-surface" : "bg-bg-input"
      }`}
    >
      {children}
    </span>
  );
}
