import { useTranslation } from "react-i18next";
import { ChevronDown } from "../icons.ts";
import Toggle from "../ui/Toggle";
import Row from "./SettingsRow";
import { useSettings } from "../../hooks/useSettings";

/**
 * 讨论: how the assistant answers while you read — whether it searches the
 * whole book, keeps later chapters to itself, and when a new passage starts a
 * new discussion. These were 「回答方式」 under the models; the 模型 page is
 * now only about which models there are and what each is used for (12-06,
 * second batch H1).
 */
export default function DiscussionSettings() {
  const { t } = useTranslation();
  const { settings, save } = useSettings();
  const toggle = (key: string) => (enabled: boolean) => void save(key, enabled ? "true" : "false");

  return (
    <div className="pb-6 pt-2">
      <Row
        title={t("settings.ai.grounding")}
        hint={t("settings.ai.groundingHint")}
        control={(
          <Toggle
            checked={settings.ai_grounding_enabled !== "false"}
            onChange={toggle("ai_grounding_enabled")}
            label={t("settings.ai.grounding")}
          />
        )}
      />
      <Row
        title={t("settings.ai.spoilerGuard")}
        hint={t("settings.ai.spoilerGuardHint")}
        control={(
          <Toggle
            checked={settings.ai_spoiler_guard !== "false"}
            onChange={toggle("ai_spoiler_guard")}
            label={t("settings.ai.spoilerGuard")}
          />
        )}
      />
      <Row
        title={t("settings.ai.newPassageNewChat")}
        hint={t("settings.ai.newPassageNewChatHint")}
        control={(
          <Toggle
            checked={settings.ai_new_passage_new_chat !== "false"}
            onChange={toggle("ai_new_passage_new_chat")}
            label={t("settings.ai.newPassageNewChat")}
          />
        )}
      >
        <details className="settings-row-extra group pb-2">
          <summary className="flex w-fit cursor-pointer list-none items-center gap-1 text-caption text-text-secondary hover:text-text-primary [&::-webkit-details-marker]:hidden">
            <ChevronDown size={13} className="transition-transform group-open:rotate-180" />
            {t("settings.ai.chatRoutingDetails")}
          </summary>
          <div className="mt-2 divide-y divide-border rounded-field bg-bg-input px-3">
            <div className="flex min-h-[54px] items-center justify-between gap-4 py-2">
              <div className="min-w-0">
                <p className="text-body text-text-primary">{t("settings.ai.newPassageWhileOpen")}</p>
                <p className="mt-0.5 text-caption leading-[1.5] text-text-muted">{t("settings.ai.newPassageWhileOpenHint")}</p>
              </div>
              <Toggle
                checked={settings.ai_new_passage_new_chat_while_open !== "false"}
                disabled={settings.ai_new_passage_new_chat === "false"}
                onChange={toggle("ai_new_passage_new_chat_while_open")}
                label={t("settings.ai.newPassageWhileOpen")}
              />
            </div>
            <div className="flex min-h-[54px] items-center justify-between gap-4 py-2">
              <div className="min-w-0">
                <p className="text-body text-text-primary">{t("settings.ai.resumeSamePassage")}</p>
                <p className="mt-0.5 text-caption leading-[1.5] text-text-muted">{t("settings.ai.resumeSamePassageHint")}</p>
              </div>
              <Toggle
                checked={settings.ai_resume_chat_at_same_passage !== "false"}
                onChange={toggle("ai_resume_chat_at_same_passage")}
                label={t("settings.ai.resumeSamePassage")}
              />
            </div>
          </div>
        </details>
      </Row>
    </div>
  );
}
