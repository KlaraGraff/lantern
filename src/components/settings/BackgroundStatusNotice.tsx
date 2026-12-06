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
import { describeAiFailure, rechargeLabelKey, serviceNameOf, spaceCjkLatin } from "../../utils/aiFailure";
import { backgroundStatus } from "../../utils/backgroundHold";
import { useRetryOnReturn } from "../../hooks/useRetryOnReturn";
import { useSettings } from "../../hooks/useSettings";

/** How often the page looks again while it is open: a slowdown ends by itself. */
const REFRESH_MS = 20_000;

/**
 * What background work is up to, at the top of 自动分析, when it is not
 * running as usual:
 *
 * - **Stopped** (E2b): the model chosen for it ran into something only the
 *   reader can fix, so the router sends it no more background requests and
 *   the jobs stop their batches (`backgroundHold`). One sentence, the same
 *   one a failed request would say, and the same one thing to do. Back from
 *   topping up, the model is checked once, and the jobs carry on at their
 *   next turn.
 * - **Slowed down** (R3): the service said it was too busy, so background
 *   requests wait and go again (`ai_slowed_at`). Nothing to do; it goes away
 *   a few minutes after the service stops refusing.
 *
 * A stop comes first. Both are read again while the page is open.
 */
export default function BackgroundStatusNotice({ className = "" }: { className?: string }) {
  const { t } = useTranslation();
  const { settings } = useSettings();
  const backgroundId = settings.ai_background_profile_id;
  const [models, setModels] = useState<AiProfile[] | null>(null);
  const [slowedAt, setSlowedAt] = useState<number | null>(null);
  const load = useCallback(() => {
    invoke<AiProfile[]>("ai_list_profiles").then(setModels).catch(() => {});
    if (!backgroundId) {
      setSlowedAt(null);
      return;
    }
    invoke<number | null>("ai_slowed_at", { profileId: backgroundId })
      .then((at) => setSlowedAt(at ?? null))
      .catch(() => setSlowedAt(null));
  }, [backgroundId]);
  useEffect(() => {
    load();
    const timer = window.setInterval(load, REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [load]);

  const status = models ? backgroundStatus(models, backgroundId, slowedAt) : null;
  const held = status?.kind === "held" ? models?.find((model) => model.id === status.failure.profileId) : undefined;
  const armReturnCheck = useRetryOnReturn(held ? () => {
    void testSavedProfile(held).catch(() => {}).finally(load);
  } : undefined);
  if (!status) return null;

  if (status.kind === "slowed") {
    return (
      <SettingsNotice tone="neutral" className={className}>
        {spaceCjkLatin(t("settings.autoAnalysis.slowed", { service: serviceNameOf(status.service, t) }))}
      </SettingsNotice>
    );
  }

  const line = describeAiFailure(
    { kind: status.failure.kind, code: null, services: [status.failure] },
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
      {t(rechargeLabelKey(action))}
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
