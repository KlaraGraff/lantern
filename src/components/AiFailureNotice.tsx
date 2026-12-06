import type { ReactNode } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { useTranslation } from "react-i18next";
import { aiErrorMessageKey } from "../utils/aiError";
import {
  describeAiFailure,
  failureOffersRetry,
  serviceNameOf,
  spaceCjkLatin,
  type AiFailure,
  type AiFailureAction,
} from "../utils/aiFailure";
import { openAiSettings } from "../utils/openAiSettings";
import AiRetryButton from "./AiRetryButton";
import { ArrowRightLeft, ExternalLink, RotateCw, Settings } from "./icons.ts";

/**
 * The two button looks the failure surfaces already use: text links beside a
 * discussion answer or in a popover, outlined capsules inside a learning card.
 */
const LOOKS = {
  link: {
    action:
      "flex items-center gap-1.5 text-body font-medium text-accent-text hover:opacity-70 cursor-pointer touch:min-h-11 touch:text-callout",
    icon: 14,
  },
  capsule: {
    action:
      "mt-1 flex h-8 cursor-pointer items-center gap-1.5 rounded-full border border-border px-3 text-caption font-medium text-accent-text hover:bg-bg-input",
    icon: 13,
  },
} as const;

interface AiFailureNoticeProps {
  failure: AiFailure;
  /** Runs the request again; without it no retry is offered. */
  onRetry?: () => void;
  /** Runs before Settings opens, e.g. to close the popover this sits in. */
  beforeOpenSettings?: () => void;
  align?: "start" | "center";
  look?: keyof typeof LOOKS;
  /** Size and colour of the sentences, to match the surface around them. */
  textClassName?: string;
}

/**
 * A failed AI request, said the same way everywhere: one sentence per service
 * tried, naming it and what went wrong, and the one thing to do about it —
 * top up, open Settings, pick another model, or try again.
 */
export default function AiFailureNotice({
  failure,
  onRetry,
  beforeOpenSettings,
  align = "start",
  look = "link",
  textClassName = "text-body text-text-muted",
}: AiFailureNoticeProps) {
  const { t } = useTranslation();
  const view = describeAiFailure(failure, {
    deviceOnline: typeof navigator === "undefined" ? true : navigator.onLine,
    nameOf: (service) => serviceNameOf(service, t),
    aiErrorMessageKey,
  });
  const style = LOOKS[look];
  const openSettings = () => {
    beforeOpenSettings?.();
    void openAiSettings();
  };
  const button = (icon: ReactNode, label: string, onClick: () => void) => (
    <button type="button" className={style.action} onClick={onClick}>
      {icon}
      {label}
    </button>
  );
  const actionButton = (action: AiFailureAction) => {
    switch (action.type) {
      case "recharge":
        return button(
          <ExternalLink size={style.icon} />,
          t("ai.failure.action.recharge"),
          () => { openUrl(action.url).catch(() => {}); },
        );
      case "settings":
        return button(<Settings size={style.icon} />, t("ai.failure.action.settings"), openSettings);
      case "model":
        return button(<ArrowRightLeft size={style.icon} />, t("ai.failure.action.model"), openSettings);
      case "retry":
        // One retry for the whole request, after the sentences: it runs the
        // route again, not just this one service.
        return null;
    }
  };
  let retry: ReactNode = null;
  if (onRetry && failureOffersRetry(view)) {
    retry = look === "link"
      ? <AiRetryButton onClick={onRetry} />
      : (
        <button
          type="button"
          onClick={onRetry}
          className="mt-1 flex h-8 cursor-pointer items-center gap-1.5 rounded-full border border-border px-3 text-caption font-medium text-text-primary hover:bg-bg-input"
        >
          <RotateCw size={style.icon} />
          {t("common.retry")}
        </button>
      );
  }
  const alignment = align === "center" ? "items-center text-center" : "items-start text-left";

  return (
    <div className={`flex flex-col gap-2 ${alignment}`} role="status">
      {view.serviceCount !== null && (
        <p className={textClassName}>{t("ai.failure.allFailed", { count: view.serviceCount })}</p>
      )}
      {view.lines.map((line, index) => (
        <div key={index} className={`flex flex-col gap-1 ${alignment}`}>
          <p className={textClassName}>{spaceCjkLatin(t(line.key, line.values))}</p>
          {line.action ? actionButton(line.action) : null}
        </div>
      ))}
      {retry}
    </div>
  );
}
