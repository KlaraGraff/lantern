import { useEffect } from "react";
import { invoke } from "@tauri-apps/api/core";

/**
 * Tell the cloud-drive transfer when the app goes to the back or comes to the
 * front. Going to the back runs a pass at once, so edits leave the device
 * before a phone suspends the app; on iOS the backend holds a background task
 * until that pass is done (docs/impls/sync-channel-switches.md). Coming back
 * runs a pass too, to pick up what other devices did meanwhile.
 *
 * Harmless where the drive is not in use: the command does nothing then.
 */
export function useRemoteSyncLifecycle(enabled: boolean) {
  useEffect(() => {
    if (!enabled || typeof document === "undefined") return;
    const onChange = () => {
      invoke("remote_sync_set_foreground", { foreground: document.visibilityState === "visible" }).catch(() => {});
    };
    document.addEventListener("visibilitychange", onChange);
    return () => document.removeEventListener("visibilitychange", onChange);
  }, [enabled]);
}
