import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { takeSettingsFocus } from "../../utils/settingsFocus";
import Select from "../ui/Select";
import Row, { SettingsGroup } from "./SettingsRow";
import type { AiProfile } from "./ai-profile";
import { serviceName, type AiService } from "./ai-service-view";
import LunaNotice from "./LunaNotice";
import { isLuna } from "./luna-notice";
import { estimateYuan, formatYuan, modelDisplayName } from "./ai-prices";
import { modelFullName } from "./ai-names";
import { AI_ROLES, ROLE_ESTIMATE, ROLE_SETTING_KEY, type AiRole } from "./ai-roles";
import { roleRoute, type RoleState } from "./role-route";
import { ROW_CONTROL_WIDTH } from "./types";

type Translate = (key: string, options?: Record<string, unknown>) => string;

interface AiRoleRowsProps {
  services: AiService[];
  /** Every model, usable here or not. */
  profiles: AiProfile[];
  /** Models this device can send a request to (on, set up, with a key). */
  usable: AiProfile[];
  settings: Record<string, string | undefined>;
  onChoose: (settingKey: string, profileId: string) => void;
  /** Open 添加模型 looking for Luna. */
  onAddLuna: () => void;
}

/**
 * 各项用哪个模型: 讨论, 查词和解释, 后台整理 — one model each, with a rough
 * price at the makers' list prices, so the reader can weigh a better model
 * against what it spends. Above them, the suggestion to run background work on
 * Luna when the chosen model is dear.
 */
export default function AiRoleRows({ services, profiles, usable, settings, onChoose, onAddLuna }: AiRoleRowsProps) {
  const { t } = useTranslation();
  const serviceOf = new Map(services.flatMap((service) => service.profiles.map((profile) => [profile.id, service] as const)));
  const nameCounts = new Map<string, number>();
  for (const profile of usable) {
    const name = modelDisplayName(profile.model);
    nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
  }
  /** The model's own name, with its service where two services offer the same model. */
  const shortName = (profile: AiProfile) => {
    const name = modelDisplayName(profile.model);
    const service = serviceOf.get(profile.id);
    return (nameCounts.get(name) ?? 0) > 1 && service ? `${name} · ${serviceName(service, t)}` : name;
  };
  const fullName = (profile: AiProfile) => {
    const service = serviceOf.get(profile.id);
    return service ? modelFullName(serviceName(service, t), profile.model) : modelDisplayName(profile.model);
  };
  const route = roleRoute({ profiles, usable, settings });

  // 「去换」 on the lookup card sends the reader here, to 查词和解释.
  useEffect(() => {
    if (!takeSettingsFocus("ai-role-lookup")) return;
    const timer = window.setTimeout(() => {
      document.getElementById("ai-role-lookup")?.scrollIntoView({ block: "center", behavior: "smooth" });
    }, 150);
    return () => window.clearTimeout(timer);
  }, []);
  const background = route.background.chosen;
  const luna = usable.find((profile) => isLuna(profile.model));

  return (
    <>
      <SettingsGroup label={t("settings.models.groupRoles")} footnote={t("settings.models.priceFootnote")}>
        <LunaNotice
          background={background && route.background.usable ? background : null}
          settings={settings}
          hasLuna={luna != null}
          onUseLuna={() => luna && onChoose(ROLE_SETTING_KEY.background, luna.id)}
          onAddLuna={onAddLuna}
          onSave={onChoose}
        />
        {AI_ROLES.map((role) => {
          const key = ROLE_SETTING_KEY[role];
          const value = settings[key] ?? "";
          const state = route[role];
          const options = [
            ...(role === "discussion" && !value
              ? [{
                  value: "",
                  label: state.first
                    ? t("settings.models.listOrderNow", { name: shortName(state.first) })
                    : t("settings.models.listOrder"),
                }]
              : []),
            ...(role === "lookup" ? [{ value: "", label: t("settings.models.followDiscussion") }] : []),
            ...usable.map((profile) => ({
              value: profile.id,
              label: shortName(profile),
              description: priceText(role, profile.model, t) ?? undefined,
            })),
            // What is chosen stays visible even where this device cannot use it.
            ...(value && !usable.some((profile) => profile.id === value)
              ? [{
                  value,
                  label: state.chosen
                    ? t("settings.models.unusableOption", { name: shortName(state.chosen) })
                    : t("settings.ai.profileGone"),
                }]
              : []),
          ];
          return (
            <Row
              key={role}
              id={`ai-role-${role}`}
              title={t(`settings.models.roles.${role}`)}
              hint={roleHint(role, state, fullName, t)}
              control={(
                <Select
                  className={ROW_CONTROL_WIDTH}
                  value={value}
                  onChange={(next) => onChoose(key, next)}
                  options={options}
                  placeholder={role === "background" ? t("settings.models.notChosen") : t("settings.models.choose")}
                  menuMinWidth={300}
                />
              )}
            />
          );
        })}
      </SettingsGroup>
    </>
  );
}

/** 「按官方价，100 次讨论约 0.6 元」 for this role's unit of work, or `null` for a model Lantern cannot price. */
function priceText(role: AiRole, modelId: string, t: Translate): string | null {
  const { use, times } = ROLE_ESTIMATE[role];
  const yuan = estimateYuan(modelId, use, times);
  return yuan == null ? null : t(`settings.models.rolePrice.${role}`, { yuan: formatYuan(yuan) });
}

function roleHint(
  role: AiRole,
  state: RoleState<AiProfile>,
  fullName: (profile: AiProfile) => string,
  t: Translate,
): string {
  if (state.chosenId && !state.usable) {
    const name = state.chosen ? fullName(state.chosen) : t("settings.models.deletedModel");
    if (role === "background") return t("settings.models.unusableHereBackground", { name });
    return state.first
      ? t("settings.models.unusableHereFallback", { name, next: fullName(state.first) })
      : t("settings.models.unusableHereNone", { name });
  }
  if (role === "background" && !state.first) return t("settings.models.roleHintNone.background");
  const yuan = state.first ? estimateYuan(state.first.model, ROLE_ESTIMATE[role].use, ROLE_ESTIMATE[role].times) : null;
  return yuan == null
    ? t(`settings.models.roleHintPlain.${role}`)
    : t(`settings.models.roleHint.${role}`, { yuan: formatYuan(yuan) });
}
