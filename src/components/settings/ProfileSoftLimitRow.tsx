import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import Stepper from "../ui/Stepper";
import SettingsRow from "./SettingsRow";
import { useSettings } from "../../hooks/useSettings";

const KEY = "profile.soft_limit";
const clamp = (raw: string) => Math.max(200, Math.min(10000, parseInt(raw, 10) || 1200));

/**
 * 画像建议长度 — on the 用户画像 pane, the page it governs (it moved here from
 * 学习). `onSaved` lets the page re-read the limits the backend derives from it.
 */
export default function ProfileSoftLimitRow({ onSaved }: { onSaved: () => void }) {
  const { t } = useTranslation();
  const { settings, loading, save } = useSettings();
  const [value, setValue] = useState("1200");
  useEffect(() => {
    if (!loading && settings[KEY]) setValue(settings[KEY]);
  }, [settings, loading]);
  const commit = async (raw: string) => {
    const normalized = String(clamp(raw));
    setValue(normalized);
    if (normalized === settings[KEY]) return;
    await save(KEY, normalized).catch(() => {});
    onSaved();
  };
  return (
    <SettingsRow
      title={t("settings.learner.profileSoftLimit")}
      hint={t("settings.learner.profileSoftLimitShort")}
      control={
        <Stepper
          label={t("settings.learner.profileSoftLimit")}
          min={200}
          max={10000}
          step={100}
          value={clamp(value)}
          onChange={(next) => setValue(String(next))}
          onBlur={() => void commit(value)}
          onStep={(next) => void commit(String(next))}
        />
      }
    />
  );
}
