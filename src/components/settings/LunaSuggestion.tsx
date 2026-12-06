import { useTranslation } from "react-i18next";
import Button from "../ui/Button";
import { SettingsNotice } from "./SettingsRow";
import { useSettings } from "../../hooks/useSettings";
import { bookCostYuan, BOOK_JOB_USE } from "./auto-analysis-cost";

const DISMISSED_KEY = "ai_luna_notice_dismissed";
const ALL_JOBS = Object.keys(BOOK_JOB_USE);

/**
 * Whether to suggest GPT-6 Luna for background work: only for a model whose
 * price Lantern knows and that costs at least twice Luna's a book. A model it
 * does not know, a local one, or Luna itself says nothing.
 */
export function shouldSuggestLuna(backgroundModel: string | null, dismissed: boolean): boolean {
  if (!backgroundModel || dismissed) return false;
  const chosen = bookCostYuan(backgroundModel, ALL_JOBS);
  const luna = bookCostYuan("gpt-6-luna", ALL_JOBS);
  return chosen !== null && luna !== null && chosen >= 2 * luna;
}

/**
 * Stand-in for the models page's Luna suggestion (H1b) until it lands: the
 * same words and the same two buttons, 「不再提示」 and 「换成 Luna」.
 */
export default function LunaSuggestion({
  backgroundModel,
  onSwitch,
}: {
  backgroundModel: string | null;
  onSwitch: () => void;
}) {
  const { t } = useTranslation();
  const { settings, save } = useSettings();
  if (!shouldSuggestLuna(backgroundModel, settings[DISMISSED_KEY] === "true")) return null;
  return (
    <SettingsNotice
      tone="accent"
      action={(
        <div className="flex gap-2">
          <Button variant="ghost" size="sm" onClick={() => void save(DISMISSED_KEY, "true")}>
            {t("settings.models.lunaDismiss")}
          </Button>
          <Button variant="secondary" size="sm" onClick={onSwitch}>
            {t("settings.models.lunaSwitch")}
          </Button>
        </div>
      )}
    >
      {t("settings.models.lunaNotice")}
    </SettingsNotice>
  );
}
