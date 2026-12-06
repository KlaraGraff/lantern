import { openUrl } from "@tauri-apps/plugin-opener";
import { useTranslation } from "react-i18next";
import { useSettings } from "../hooks/useSettings";
import { rechargeLabelKey, spaceCjkLatin } from "../utils/aiFailure";
import { routeSwitchLine, type AiRouteSwitch } from "../utils/aiSwitch";
import { openAiSettings } from "../utils/openAiSettings";

interface AiSwitchNoteProps {
  change: AiRouteSwitch;
  /** Runs before Settings opens, e.g. to close the popover this sits in. */
  beforeOpenSettings?: () => void;
  /** Spacing around the line. */
  className?: string;
  /** Size and colour of the sentence, to match the surface around it. */
  textClassName?: string;
}

/**
 * The line under an answer that another model wrote: why the first one was
 * left, who answered instead, and the one thing to do about the first.
 * Drawn like the spoiler-guard line under a discussion answer.
 */
export default function AiSwitchNote({
  change,
  beforeOpenSettings,
  className = "mt-3",
  textClassName = "text-caption text-text-muted",
}: AiSwitchNoteProps) {
  const { t } = useTranslation();
  const { settings } = useSettings();
  const line = routeSwitchLine(change, t, settings);
  if (!line) return null;
  const action = line.action;
  const actionLabel = action?.type === "recharge"
    ? t(rechargeLabelKey(action))
    : action?.type === "model"
      ? t("ai.failure.action.model")
      : action?.type === "settings"
        ? t("ai.failure.action.settings")
        : null;
  const runAction = () => {
    if (action?.type === "recharge") {
      openUrl(action.url).catch(() => {});
      return;
    }
    beforeOpenSettings?.();
    void openAiSettings();
  };
  return (
    <div role="status" className={`flex flex-wrap items-center justify-between gap-2 ${textClassName} ${className}`}>
      <span>{spaceCjkLatin(t(line.key, line.values))}</span>
      {actionLabel && (
        <button type="button" onClick={runAction} className="cursor-pointer font-medium text-accent-text hover:opacity-75">
          {actionLabel}
        </button>
      )}
    </div>
  );
}
