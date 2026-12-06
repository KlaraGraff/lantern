import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ExternalLink, LogIn, LogOut, Plus, Trash2 } from "../icons.ts";
import Button from "../ui/Button";
import DisclosureSummary from "../ui/Disclosure";
import Input from "../ui/Input";
import Select from "../ui/Select";
import Spinner from "../ui/Spinner";
import ApiKeyField from "./ApiKeyField";
import type { AiService } from "./ai-service-view";
import type { AiProfile, OAuthStatus } from "./ai-profile";
import { isLocalModelServerProvider, presetFor } from "./aiPresets";
import { cleanText } from "../../utils/cleanInput";

interface AiServiceDetailProps {
  service: AiService;
  /** The name shown now (the models' label, or what stands in for it). */
  name: string;
  /** What the service is called if the name is left empty. */
  defaultName: string;
  busy: boolean;
  oauthStatus: OAuthStatus;
  oauthLoading: boolean;
  topUpUrl: string | null;
  /**
   * The page 「去充值」 opens, when the service has one: what the reader chose
   * (`value`, empty for none), what it is otherwise (`fallback`), and how to
   * keep a new choice — `false` when the text is not a web address.
   */
  rechargePage: { value: string; fallback: string; save: (value: string) => Promise<boolean> } | null;
  onRename: (label: string) => Promise<void>;
  /** Applies to every model of the service. */
  onChange: (patch: Partial<Pick<AiProfile, "base_url" | "api_mode" | "keep_alive">>) => void;
  onSetKey: (value: string) => Promise<void>;
  onAddModel: () => void;
  onDelete: () => Promise<void>;
  onOAuthLogin: () => void;
  onOAuthLogout: () => void;
  /** 「去充值」: open `url`, and check the service again on the way back if it had a problem. */
  onTopUp: (url: string) => void;
}

/**
 * What a service in 我的模型 opens to: its name, address and key — entered
 * once for every model it serves — then adding a model from it, topping it
 * up and removing it with all its models.
 */
export default function AiServiceDetail({
  service,
  name,
  defaultName,
  busy,
  oauthStatus,
  oauthLoading,
  topUpUrl,
  rechargePage,
  onRename,
  onChange,
  onSetKey,
  onAddModel,
  onDelete,
  onOAuthLogin,
  onOAuthLogout,
  onTopUp,
}: AiServiceDetailProps) {
  const { t } = useTranslation();
  const first = service.profiles[0];
  const [draftName, setDraftName] = useState(name === defaultName ? "" : name);
  const [baseUrl, setBaseUrl] = useState(service.baseUrl ?? "");
  const [key, setKey] = useState("");
  const [savingKey, setSavingKey] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [draftRechargePage, setDraftRechargePage] = useState(rechargePage?.value ?? "");
  const [rechargePageRefused, setRechargePageRefused] = useState(false);
  const keyless = isLocalModelServerProvider(service.provider);
  const oauth = service.authMode === "oauth";
  const preset = presetFor(service.provider);

  useEffect(() => setBaseUrl(service.baseUrl ?? ""), [service.baseUrl]);
  useEffect(() => setDraftRechargePage(rechargePage?.value ?? ""), [rechargePage?.value]);

  // The key is saved the moment it is pasted, or when a typed one is left or
  // entered (`ApiKeyField`'s `onCommit`, E3): no button to forget, and no
  // half-typed key saved at a pause. A failed save rejects, so the same key
  // can be tried again.
  const saveKey = (value: string) => {
    setSavingKey(true);
    return onSetKey(value)
      .then(() => setKey(""))
      .finally(() => setSavingKey(false));
  };
  // Known by name only on this device: the library came, the key did not.
  const keyNotHere = service.credentials.length > 0
    && service.credentials.every((credential) => credential.on_this_device === false);

  const commitName = () => {
    const next = cleanText(draftName) || defaultName;
    if (next !== name) void onRename(next);
  };
  const commitBaseUrl = () => {
    const next = cleanText(baseUrl);
    if (next !== baseUrl) setBaseUrl(next);
    if (next !== (service.baseUrl ?? "")) onChange({ base_url: next || null });
  };

  return (
    <div className="flex flex-col gap-3" data-ai-service-detail={service.key}>
      <label className="block">
        <span className="mb-1.5 block text-caption font-medium text-text-primary">{t("settings.models.name")}</span>
        <Input
          value={draftName}
          maxLength={100}
          disabled={busy}
          onChange={(event) => setDraftName(event.target.value)}
          onBlur={commitName}
          onKeyDown={(event) => {
            if (event.key === "Enter") (event.target as HTMLInputElement).blur();
          }}
          placeholder={defaultName}
        />
      </label>

      {!oauth && (
        <label className="block">
          <span className="mb-1.5 block text-caption font-medium text-text-primary">{t("settings.models.address")}</span>
          <Input
            value={baseUrl}
            disabled={busy}
            onChange={(event) => setBaseUrl(event.target.value)}
            onBlur={commitBaseUrl}
            placeholder={preset?.baseUrl ?? t("settings.models.addressPlaceholder")}
            inputMode="url"
          />
        </label>
      )}

      {oauth ? (
        <div className="flex items-center justify-between gap-3">
          <span className="min-w-0 truncate text-caption text-text-primary">
            {oauthStatus.connected
              ? t("settings.ai.connected", { account: oauthStatus.account_id || "OpenAI" })
              : t("settings.ai.oauthNotConnected")}
          </span>
          {oauthStatus.connected ? (
            <Button variant="ghost" size="sm" onClick={onOAuthLogout} disabled={oauthLoading}>
              {oauthLoading ? <Spinner size="sm" fallback={<LogOut size={14} />} /> : <LogOut size={14} />}
              {t("settings.ai.logout")}
            </Button>
          ) : (
            <Button variant="secondary" size="sm" onClick={onOAuthLogin} disabled={oauthLoading}>
              {oauthLoading ? <Spinner size="sm" fallback={<LogIn size={14} />} /> : <LogIn size={14} />}
              {oauthLoading ? t("settings.ai.waitingAuth") : t("settings.ai.loginWithOpenAI")}
            </Button>
          )}
        </div>
      ) : !keyless ? (
        <div>
          <span className="mb-1.5 flex items-baseline justify-between gap-3">
            <span className="text-caption font-medium text-text-primary">{t("settings.models.apiKey")}</span>
            <span className="text-caption text-text-muted">
              {savingKey
                ? t("settings.models.keySaving")
                : keyNotHere
                  ? t("settings.models.problem.keyNotHere")
                  : service.credentials[0]
                    ? t("settings.models.keySuffix", { suffix: service.credentials[0].masked_suffix })
                    : t("settings.models.problem.noKey")}
            </span>
          </span>
          <ApiKeyField
            value={key}
            onChange={setKey}
            onCommit={saveKey}
            disabled={busy}
            ariaLabel={t("settings.models.apiKey")}
            placeholder={keyNotHere
              ? t("settings.models.keyNotHerePlaceholder")
              : service.credentials.length > 0
                ? t("settings.models.keyReplacePlaceholder")
                : t("settings.models.keyPlaceholder")}
          />
          <span className="mt-1 block text-caption text-text-muted">{t("settings.models.serviceKeyHint")}</span>
        </div>
      ) : null}

      {first && !oauth && (first.provider !== "anthropic" || rechargePage) && (
        <details className="group">
          <DisclosureSummary className="text-caption text-text-secondary hover:text-text-primary">
            {t("settings.models.moreServiceSettings")}
          </DisclosureSummary>
          <div className="mt-2 flex flex-col gap-3">
            {rechargePage && (
              <label className="block">
                <span className="mb-1.5 block text-caption font-medium text-text-primary">{t("settings.models.rechargePage")}</span>
                <Input
                  value={draftRechargePage}
                  disabled={busy}
                  onChange={(event) => {
                    setDraftRechargePage(event.target.value);
                    setRechargePageRefused(false);
                  }}
                  onBlur={() => {
                    if (draftRechargePage === rechargePage.value) return;
                    void rechargePage.save(draftRechargePage).then((kept) => setRechargePageRefused(!kept));
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") (event.target as HTMLInputElement).blur();
                  }}
                  placeholder={rechargePage.fallback}
                  inputMode="url"
                />
                <span className={`mt-1 block text-caption ${rechargePageRefused ? "text-danger-text" : "text-text-muted"}`}>
                  {rechargePageRefused ? t("settings.models.rechargePageRefused") : t("settings.models.rechargePageHint")}
                </span>
              </label>
            )}
            {first.provider !== "anthropic" && (
              <div>
                <span className="mb-1.5 block text-caption font-medium text-text-primary">{t("settings.ai.apiMode")}</span>
                <Select
                  value={first.api_mode}
                  onChange={(api_mode) => onChange({ api_mode: api_mode as AiProfile["api_mode"] })}
                  options={[
                    { value: "auto", label: t("settings.ai.apiModeAuto") },
                    { value: "chat_completions", label: t("settings.ai.apiModeChat") },
                    { value: "responses", label: t("settings.ai.apiModeResponses") },
                  ]}
                />
                <span className="mt-1 block text-caption text-text-muted">{t("settings.ai.apiModeHint")}</span>
              </div>
            )}
            {service.provider === "ollama" && (
              <label className="block">
                <span className="mb-1.5 block text-caption font-medium text-text-primary">{t("settings.ai.keepAlive")}</span>
                <Input
                  defaultValue={first.keep_alive ?? ""}
                  onBlur={(event) => onChange({ keep_alive: event.target.value.trim() || null })}
                  placeholder="30m"
                />
                <span className="mt-1 block text-caption text-text-muted">{t("settings.ai.keepAliveHint")}</span>
              </label>
            )}
          </div>
        </details>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Button variant="secondary" size="sm" disabled={busy} onClick={onAddModel}>
          <Plus size={14} />
          {t("settings.models.addFromService")}
        </Button>
        {topUpUrl && (
          <Button variant="ghost" size="sm" onClick={() => onTopUp(topUpUrl)}>
            {t("settings.models.topUp")}
            <ExternalLink size={14} />
          </Button>
        )}
        <span className="flex-1" />
        {confirmDelete ? (
          <>
            <span className="text-caption text-danger-text">
              {t("settings.models.deleteServiceConfirm", { count: service.profiles.length })}
            </span>
            <Button variant="ghost" size="sm" onClick={() => setConfirmDelete(false)}>{t("common.cancel")}</Button>
            <Button variant="danger" size="sm" disabled={busy} onClick={() => void onDelete()}>{t("common.delete")}</Button>
          </>
        ) : (
          <Button variant="ghost" size="sm" disabled={busy} onClick={() => setConfirmDelete(true)}>
            <Trash2 size={14} />
            {t("settings.models.deleteService")}
          </Button>
        )}
      </div>
    </div>
  );
}
