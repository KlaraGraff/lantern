import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useSettings } from "../../hooks/useSettings";
import LunaNotice from "./LunaNotice";
import { isLuna } from "./luna-notice";
import type { AiProfile } from "./ai-profile";
import { ROLE_SETTING_KEY } from "./ai-roles";

const BACKGROUND_PROFILE_KEY = ROLE_SETTING_KEY.background;

/**
 * The 模型 page's Luna notice, for the auto-feature list (Settings and
 * onboarding step 4): the same rule, the same 「不再提示」 key. 「换成 Luna」
 * writes the background choice here; with no Luna in the list, 「添加 Luna」
 * goes to the 模型 page, where adding one starts.
 */
export default function BackgroundLunaNotice({ onAddLuna }: { onAddLuna: () => void }) {
  const { settings, save } = useSettings();
  const backgroundId = settings[BACKGROUND_PROFILE_KEY] || "";
  const [profiles, setProfiles] = useState<AiProfile[]>([]);
  useEffect(() => {
    let cancelled = false;
    invoke<AiProfile[]>("ai_list_profiles")
      .then((list) => {
        if (!cancelled) setProfiles(list);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [backgroundId]);

  const background = profiles.find((profile) => profile.id === backgroundId && profile.enabled) ?? null;
  const luna = profiles.find((profile) => profile.enabled && isLuna(profile.model)) ?? null;
  return (
    <LunaNotice
      background={background}
      settings={settings}
      hasLuna={luna != null}
      onUseLuna={() => luna && void save(BACKGROUND_PROFILE_KEY, luna.id)}
      onAddLuna={onAddLuna}
      onSave={(key, value) => void save(key, value)}
    />
  );
}
