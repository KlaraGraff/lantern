import { useTranslation } from "react-i18next";
import Button from "../ui/Button";
import { SettingsNotice } from "./SettingsRow";
import { LUNA_NOTICE_DISMISSED_KEY, wantsLunaNotice } from "./luna-notice";

interface LunaNoticeProps {
  /** The model 后台整理 uses now; `null` when none is chosen. */
  background: { provider: string; model: string } | null;
  settings: Record<string, string | undefined>;
  /** Whether a Luna this device can use is already in the list. */
  hasLuna: boolean;
  /** Put Luna on 后台整理 (shown when `hasLuna`). */
  onUseLuna: () => void;
  /** Open 添加模型 looking for Luna (shown when not `hasLuna`). */
  onAddLuna: () => void;
  onSave: (key: string, value: string) => void;
  className?: string;
}

/**
 * The suggestion to run background work on GPT-6 Luna — on the 模型 page,
 * onboarding step 4 and the auto-feature list alike (see `luna-notice.ts` for
 * when it speaks). Two buttons and no more: the reader may know their model
 * is cheap where they buy it, so 「不再提示」 is as easy as switching.
 */
export default function LunaNotice({ background, settings, hasLuna, onUseLuna, onAddLuna, onSave, className }: LunaNoticeProps) {
  const { t } = useTranslation();
  if (!wantsLunaNotice(background, settings)) return null;
  return (
    <SettingsNotice
      tone="neutral"
      className={`max-md:flex-wrap ${className ?? ""}`}
      action={(
        <span className="flex shrink-0 items-center gap-1.5 max-md:w-full max-md:justify-end">
          <Button variant="ghost" size="sm" onClick={() => onSave(LUNA_NOTICE_DISMISSED_KEY, "true")}>
            {t("settings.models.lunaDismiss")}
          </Button>
          <Button variant="secondary" size="sm" onClick={hasLuna ? onUseLuna : onAddLuna}>
            {hasLuna ? t("settings.models.useLuna") : t("settings.models.addLuna")}
          </Button>
        </span>
      )}
    >
      <span data-luna-notice="">{t("settings.models.lunaNotice")}</span>
    </SettingsNotice>
  );
}
