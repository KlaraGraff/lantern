interface ToggleProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  label: string;
}

const TRACK = {
  md: { track: "h-6 w-11", knob: "size-5", on: "translate-x-5" },
  /** At a menu row's end, where the whole row is the control. */
  sm: { track: "h-[18px] w-8", knob: "size-3.5", on: "translate-x-3.5" },
} as const;

/**
 * The switch's look on its own: track and knob, no behaviour. `Toggle` wears
 * it; a menu row that is itself the control (`role="menuitemcheckbox"`) shows
 * it at `size="sm"` so the two never drift apart.
 */
export function ToggleTrack({ checked, size = "md" }: { checked: boolean; size?: keyof typeof TRACK }) {
  const s = TRACK[size];
  return (
    <span
      aria-hidden="true"
      className={`relative block shrink-0 overflow-hidden rounded-full transition-colors duration-[var(--motion-fast)] ${s.track} ${checked ? "bg-accent" : "bg-border"}`}
    >
      <span
        className={`absolute left-0.5 top-0.5 rounded-full bg-white shadow transition-transform duration-[var(--motion-fast)] ease-[var(--spring-bouncy)] motion-reduce:transition-none ${s.knob} ${
          checked ? s.on : "translate-x-0"
        }`}
      />
    </span>
  );
}

export default function Toggle({ checked, onChange, disabled, label }: ToggleProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      title={label}
      data-haptic="select"
      onClick={() => !disabled && onChange(!checked)}
      disabled={disabled}
      className={`relative shrink-0 rounded-full pressable ${
        disabled ? "opacity-50 cursor-not-allowed" : "cursor-pointer"
      }`}
    >
      <ToggleTrack checked={checked} />
    </button>
  );
}
