import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from "react";

interface GlassCircleButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "aria-label" | "children"> {
  /** What the button does; it has no visible text, so this is its name. */
  label: string;
  /** An icon from `components/icons.ts` (or a glyph such as initials), centred. */
  icon: ReactNode;
  /** Diameter in px. 44 is a fingertip; go smaller only where a mouse is the pointer. */
  size?: number;
}

/**
 * A round glass button floating over content: the tab bar's search button,
 * a book page's back and "…", the home page's add and settings buttons, the
 * discussion's "back to latest". Same material as `.glass-bar`, ink icon —
 * amber is kept for state (a badge, a due dot), never for the button itself.
 */
const GlassCircleButton = forwardRef<HTMLButtonElement, GlassCircleButtonProps>(
  ({ label, icon, size = 44, className = "", style, ...props }, ref) => (
    <button
      ref={ref}
      type="button"
      aria-label={label}
      title={label}
      className={`glass-bar pressable relative grid shrink-0 cursor-pointer place-items-center rounded-full text-text-primary ${className}`}
      style={{ width: size, height: size, ...style }}
      {...props}
    >
      {icon}
    </button>
  ),
);

GlassCircleButton.displayName = "GlassCircleButton";

export default GlassCircleButton;
