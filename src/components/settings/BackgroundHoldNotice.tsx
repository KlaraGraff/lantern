import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { useTranslation } from "react-i18next";
import { ExternalLink } from "../icons.ts";
import Button from "../ui/Button";
import { openSettings } from "../settings-open";
import { SettingsNotice } from "./SettingsRow";
import { testSavedProfile, type AiProfile } from "./ai-profile";
import { aiErrorMessageKey } from "../../utils/aiError";
import { describeAiFailure, serviceNameOf, spaceCjkLatin } from "../../utils/aiFailure";
import { backgroundHold } from "../../utils/backgroundHold";
import { useRetryOnReturn } from "../../hooks/useRetryOnReturn";
import { useSettings } from "../../hooks/useSettings";

/**
 * Why background work stopped, at the top of 自动分析 (E2b): the model chosen
 * for it ran into something only the reader can fix, so the router sends it
 * no more background requests and the jobs stop their batches
 * (`backgroundHold`). One sentence — the same one a failed request would say
 * — and the same one thing to do. Back from topping up, the model is checked
 * once, and the jobs carry on at their next turn.
 */
export default function BackgroundHoldNotice({ className = "" }: { className?: string }) {
  const { t } = useTranslation();
  const { settings } = useSettings();
  const [models, setModels] = useState<AiProfile[] | null>(null);
  const load = useCallback(() => {
    invoke<AiProfile[]>("ai_list_profiles").then(setModels).catch(() => {});
  }, []);
  useEffect(load, [load]);

  const hold = models ? backgroundHold(models, settings.ai_background_profile_id) : null;
  const held = hold ? models?.find((model) => model.id === hold.profileId) : undefined;
  const armReturnCheck = useRetryOnReturn(held ? () => {
    void testSavedProfile(held).catch(() => {}).finally(load);
  } : undefined);
  if (!hold) return null;

  const line = describeAiFailure(
    { kind: hold.kind, code: null, services: [hold] },
    {
      deviceOnline: true,
      nameOf: (service) => serviceNameOf(service, t),
      aiErrorMessageKey,
      rechargePages: settings,
    },
  ).lines[0];
  if (!line) return null;
  // A ChatGPT sign-in has a plan, not a balance: no 去充值 for it.
  const action = line.action?.type === "recharge" && held?.auth_mode === "oauth"
    ? { type: "settings" as const }
    : line.action;
  const button = action?.type === "recharge" ? (
    <Button
      variant="secondary"
      size="sm"
      onClick={() => {
        armReturnCheck();
        openUrl(action.url).catch(() => {});
      }}
    >
      {t("ai.failure.action.recharge")}
      <ExternalLink size={14} />
    </Button>
  ) : action?.type === "settings" || action?.type === "model" ? (
    <Button variant="secondary" size="sm" onClick={() => openSettings({ section: "services", view: "models" })}>
      {t(action.type === "model" ? "ai.failure.action.model" : "ai.failure.action.settings")}
    </Button>
  ) : undefined;

  return (
    <SettingsNotice tone="warn" className={className} action={button}>
      {spaceCjkLatin(t("settings.autoAnalysis.held", { reason: t(line.key, line.values) }))}
    </SettingsNotice>
  );
}
