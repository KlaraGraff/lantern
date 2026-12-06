import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import Button from "../ui/Button";
import Select from "../ui/Select";
import SettingsRow, { SettingsGroup } from "./SettingsRow";
import { ROW_CONTROL_WIDTH } from "./types";
import { useSettings } from "../../hooks/useSettings";
import { formatYuan } from "./ai-prices";
import { preselectBackground } from "./background-start";
import { profileFullName } from "./ai-names";
import { bookCostYuan, BOOK_JOB_USE } from "./auto-analysis-cost";

interface ProfileLike {
  id: string;
  label: string;
  provider: string;
  base_url: string | null;
  model: string;
  enabled: boolean;
}

const ALL_JOBS = Object.keys(BOOK_JOB_USE);


/**
 * For a reader who used Lantern before 4.0 and never chose a background
 * model: the automatic jobs that need one have never run for them, and an
 * upgrade must not start spending on its own (second-batch hand-off §3.4).
 * Nothing is written until 「开始」; 「先不用」 hides the card on this device.
 */
export default function BackgroundStartCard({ onStarted }: { onStarted?: () => void }) {
  const { t } = useTranslation();
  const { settings, save } = useSettings();
  const [profiles, setProfiles] = useState<ProfileLike[] | null>(null);
  const [choice, setChoice] = useState<string | null>(null);
  useEffect(() => {
    invoke<ProfileLike[]>("ai_list_profiles")
      .then((list) => {
        setProfiles(list);
        setChoice(preselectBackground(list, settings.ai_summary_profile_id));
      })
      .catch(() => setProfiles([]));
    // Preselection happens once, when the card appears.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (settings.ai_background_profile_id || settings.ai_background_card_dismissed === "true") return null;
  if (!profiles || profiles.filter((profile) => profile.enabled).length === 0) return null;
  const chosen = profiles.find((profile) => profile.id === choice);
  const yuan = chosen ? bookCostYuan(chosen.model, ALL_JOBS) : null;
  const options = profiles
    .filter((profile) => profile.enabled)
    .map((profile) => ({ value: profile.id, label: profileFullName(profile, t) }));

  return (
    <SettingsGroup
      label={t("settings.autoAnalysis.start.title")}
      footnote={yuan !== null ? t("settings.autoAnalysis.start.cost", { yuan: formatYuan(yuan) }) : undefined}
    >
      <SettingsRow
        title={t("settings.autoAnalysis.start.model")}
        hint={t("settings.autoAnalysis.start.why")}
        control={(
          <Select
            className={ROW_CONTROL_WIDTH}
            value={choice ?? ""}
            onChange={setChoice}
            options={options}
          />
        )}
      />
      <div className="settings-row flex justify-end gap-2 py-2.5">
        <Button variant="ghost" size="sm" onClick={() => void save("ai_background_card_dismissed", "true")}>
          {t("settings.autoAnalysis.start.later")}
        </Button>
        <Button
          variant="primary"
          size="sm"
          disabled={!choice}
          onClick={() => {
            if (!choice) return;
            void save("ai_background_profile_id", choice).then(() => onStarted?.());
          }}
        >
          {t("settings.autoAnalysis.start.go")}
        </Button>
      </div>
    </SettingsGroup>
  );
}
