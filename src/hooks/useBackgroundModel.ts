import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useSettings } from "./useSettings";

/**
 * The model the background jobs run on: the `ai_background_profile_id`
 * profile's model, or `null` when none is chosen or it is gone.
 */
export function useBackgroundModel(): string | null {
  const { settings } = useSettings();
  const id = settings.ai_background_profile_id || "";
  const [model, setModel] = useState<string | null>(null);
  useEffect(() => {
    if (!id) {
      setModel(null);
      return;
    }
    let cancelled = false;
    invoke<{ id: string; model: string }[]>("ai_list_profiles")
      .then((profiles) => {
        if (!cancelled) setModel(profiles.find((profile) => profile.id === id)?.model ?? null);
      })
      .catch(() => {
        if (!cancelled) setModel(null);
      });
    return () => {
      cancelled = true;
    };
  }, [id]);
  return model;
}
