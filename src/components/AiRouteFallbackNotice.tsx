import { useEffect, useState } from "react";
import { Presence } from "./presence";
import { listen } from "@tauri-apps/api/event";
import { ArrowRightLeft } from "./icons.ts";
import { deliverRouteSwitch, parseRouteSwitch, routeSwitchLine, type AiRouteSwitch } from "../utils/aiSwitch";
import { useTranslation } from "react-i18next";
import AiSwitchNote from "./AiSwitchNote";
import Toast from "./ui/Toast";

/** Long enough to read a sentence and reach its button. */
const VISIBLE_MS = 8000;

/**
 * Every switch the router announces, routed to where the reader will see it.
 *
 * The answer the switch belongs to shows it as a line underneath, when that
 * answer is on screen and claimed its request (`claimRouteSwitch`). Anything
 * else — a surface that does not draw the line, an answer already closed —
 * gets the same sentence as a toast, so a model running dry is never only
 * visible in Settings. A switch the reader is owed nothing for (the first
 * model was only busy, and nothing started billing) shows nowhere; see
 * `routeSwitchLine`.
 *
 * It never blocks: the answer is already there, and the toast lets itself out.
 */
function useAiRouteFallbackNoticeToast() {
  const { t } = useTranslation();
  const [notice, setNotice] = useState<AiRouteSwitch | null>(null);

  useEffect(() => {
    const unlisten = listen<unknown>("ai-route-fallback", (event) => {
      const change = parseRouteSwitch(event.payload);
      if (!change || !routeSwitchLine(change, t)) return;
      if (deliverRouteSwitch(change)) return;
      setNotice(change);
    });
    return () => {
      unlisten.then((stop) => stop()).catch(() => {});
    };
  }, [t]);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), VISIBLE_MS);
    return () => clearTimeout(timer);
  }, [notice]);

  if (!notice) return null;

  return (
    <Toast icon={<ArrowRightLeft size={14} className="shrink-0 text-accent-text" />}>
      <AiSwitchNote change={notice} className="" textClassName="text-body text-text-secondary" />
    </Toast>
  );
}

export default function AiRouteFallbackNotice() {
  return <Presence>{useAiRouteFallbackNoticeToast()}</Presence>;
}
