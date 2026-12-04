import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { isAiConfigured, type AiCredentialLike, type AiProfileLike } from "./onboarding-state";

/**
 * Whether this device has an AI service a person can actually use — the one
 * definition onboarding, the library hint, the X-ray panel and the 阅读辅助
 * rows all share (`isAiConfigured`: an enabled, non-invalid credential on an
 * enabled profile), read through the same two commands.
 *
 * `null`, not `false`, when the check itself fails: callers fail open rather
 * than grey out or block on a guess.
 */
export async function fetchAiConfigured(): Promise<boolean | null> {
  try {
    const profiles = await invoke<AiProfileLike[]>("ai_list_profiles");
    const credentialLists = await Promise.all(
      profiles.map((profile) => invoke<AiCredentialLike[]>("ai_list_credentials", { profileId: profile.id })),
    );
    return isAiConfigured(profiles, credentialLists.flat());
  } catch {
    return null;
  }
}

/**
 * `fetchAiConfigured` once on mount, and again when the window regains focus
 * (the reader may have gone off to set a key up elsewhere). `null` until the
 * first answer, and whenever the check fails.
 */
export function useAiConfigured(): boolean | null {
  const [configured, setConfigured] = useState<boolean | null>(null);
  useEffect(() => {
    let live = true;
    const check = () => {
      void fetchAiConfigured().then((value) => {
        if (live) setConfigured(value);
      });
    };
    check();
    window.addEventListener("focus", check);
    return () => {
      live = false;
      window.removeEventListener("focus", check);
    };
  }, []);
  return configured;
}
