import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { openUrl } from "@tauri-apps/plugin-opener";
import { ChevronDown, ChevronRight, ExternalLink, XCircle } from "../icons.ts";
import Button from "../ui/Button";
import Input from "../ui/Input";
import Select from "../ui/Select";
import Spinner from "../ui/Spinner";
import Tag from "../ui/Tag";
import ApiKeyField from "../settings/ApiKeyField";
import ModelPickList, { sortForPicking } from "../settings/ModelPickList";
import type { NewServiceTarget } from "../settings/AddModelDialog";
import { useServiceDraft } from "../settings/useServiceDraft";
import { ROLE_ESTIMATE } from "../settings/ai-roles";
import { commonModelsFor, estimateYuan, formatYuan, knownModel, modelDisplayName } from "../settings/ai-prices";
import { AI_PRESETS, presetFor } from "../settings/aiPresets";
import { saveSettingsBulk } from "../../hooks/useSettings";
import { openSettings } from "../settings-open";
import { platform } from "../../services/platform";
import { cleanApiKey, cleanText } from "../../utils/cleanInput";
import { reconcileRoles, roleSettings, type StepAiRoles } from "./step-ai-roles";

interface StepAiProps {
  bookTitle: string | null;
  onComplete: () => void;
  onSkip: () => void;
}

/** The two services this step sets up itself (12-06, second batch H2). */
type StepKind = "custom" | "deepseek";
const STEP_KINDS: StepKind[] = ["custom", "deepseek"];
/** Everything else is set up on the 模型 page. */
const OTHER_PRESETS = AI_PRESETS.filter((preset) => !STEP_KINDS.includes(preset.provider as StepKind));

/**
 * Step 3 of onboarding — connect a service and pick its models.
 *
 * The same 添加模型 flow as the 模型 page ({@link useServiceDraft}): paste the
 * key, the service's models are listed, tick one or several. One model does
 * every job; with several, the cheapest takes 查词 and 后台整理 and another
 * takes 讨论, both changeable here. Nothing stays written unless 完成 is
 * pressed — a service left half-filled is taken back.
 */
export default function StepAi({ bookTitle, onComplete, onSkip }: StepAiProps) {
  const { t } = useTranslation();
  const { discard, listModels, addModels } = useServiceDraft();
  const [kind, setKind] = useState<StepKind>("custom");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [models, setModels] = useState<string[] | null>(null);
  const [listing, setListing] = useState(false);
  const [listFailed, setListFailed] = useState(false);
  const [picked, setPicked] = useState<string[]>([]);
  const [roles, setRoles] = useState<StepAiRoles | null>(null);
  const [manual, setManual] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const [altOpen, setAltOpen] = useState(false);
  const listRequest = useRef(0);

  // A pasted key loses what came with it (quotes, "Bearer ", stray spaces),
  // as on the 模型 page (E3).
  const ready = cleanApiKey(apiKey) !== "" && (kind !== "custom" || cleanText(baseUrl) !== "");
  const target: NewServiceTarget = { kind: "new", service: kind, baseUrl: cleanText(baseUrl), apiKey: cleanApiKey(apiKey), name: "" };

  // Listed as soon as the key is in, as on the 模型 page.
  useEffect(() => {
    if (!ready) return;
    const request = ++listRequest.current;
    const timer = setTimeout(() => {
      setListing(true);
      setListFailed(false);
      listModels(target)
        .then((ids) => {
          if (request !== listRequest.current) return;
          setModels(sortForPicking(ids));
        })
        .catch(() => {
          if (request !== listRequest.current) return;
          setListFailed(true);
          setModels(commonModelsFor(kind));
        })
        .finally(() => {
          if (request === listRequest.current) setListing(false);
        });
    }, 400);
    return () => clearTimeout(timer);
    // `target` is rebuilt every render; what it depends on is listed instead.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, kind, baseUrl, apiKey]);

  // Leaving the step without 完成 takes the half-written service back.
  useEffect(() => discard, [discard]);

  const chooseKind = (next: StepKind) => {
    if (next === kind) return;
    listRequest.current += 1;
    discard();
    setKind(next);
    setModels(null);
    setListFailed(false);
    setPicked([]);
    setRoles(null);
  };

  const togglePick = (id: string) => {
    const next = picked.includes(id) ? picked.filter((item) => item !== id) : [...picked, id];
    // Shown order, so 「最便宜」 and the list read the same way.
    const ordered = (models ?? []).filter((item) => next.includes(item));
    setPicked(ordered);
    setRoles((current) => reconcileRoles(current, ordered));
  };

  const addManual = () => {
    const id = manual.trim();
    if (!id) return;
    setModels((current) => (current?.includes(id) ? current : [...(current ?? []), id]));
    if (!picked.includes(id)) {
      const next = [...picked, id];
      setPicked(next);
      setRoles((current) => reconcileRoles(current, next));
    }
    setManual("");
  };

  const finish = async () => {
    if (picked.length === 0) return;
    setSaving(true);
    setSaveFailed(false);
    try {
      const ids = await addModels(target, picked);
      const byModel = new Map(picked.map((model, index) => [model, ids[index]]));
      await saveSettingsBulk(roleSettings((model) => byModel.get(model) ?? "", picked, roles));
      // The library banner (Home.tsx) clears itself on this.
      window.dispatchEvent(new CustomEvent("lantern:ai-config-changed"));
      onComplete();
    } catch {
      setSaveFailed(true);
    } finally {
      setSaving(false);
    }
  };

  const handleSkip = () => {
    discard();
    onSkip();
  };

  const chooseOtherProvider = () => {
    discard();
    onSkip();
    openSettings("services");
  };

  const roleOptions = (role: "lookup" | "discussion") => picked.map((id) => {
    const { use, times } = ROLE_ESTIMATE[role];
    const yuan = estimateYuan(id, use, times);
    return {
      value: id,
      label: modelDisplayName(id),
      description: yuan != null ? t(`settings.models.rolePrice.${role}`, { yuan: formatYuan(yuan) }) : undefined,
    };
  });
  const anyPriced = useMemo(() => picked.some((id) => knownModel(id)), [picked]);
  const keyPage = presetFor(kind)?.keyPage ?? null;

  return (
    <div>
      <h2 className="text-title font-semibold text-text-primary">{t("onboarding.step3.title")}</h2>
      <p className="mt-2 text-body leading-5 text-text-secondary">
        {bookTitle ? t("onboarding.step3.why", { title: bookTitle }) : t("onboarding.step3.whyFallback")}
      </p>

      <div className="mt-5 flex flex-col gap-2" role="radiogroup" aria-label={t("onboarding.step3.serviceLabel")}>
        {STEP_KINDS.map((option) => {
          const selected = kind === option;
          return (
            <div
              key={option}
              data-step-ai-service={option}
              className={`overflow-hidden rounded-item transition-colors ${selected ? "bg-accent-bg" : "hover:bg-bg-input"}`}
            >
              <button
                type="button"
                role="radio"
                aria-checked={selected}
                onClick={() => chooseKind(option)}
                className="flex w-full items-start gap-2.5 px-3 py-2.5 text-left"
              >
                <span
                  aria-hidden="true"
                  className={`mt-1 flex size-[15px] flex-none items-center justify-center rounded-full ${
                    selected ? "bg-accent" : "border-[1.5px] border-border"
                  }`}
                >
                  {selected && <span className="size-1.5 rounded-full bg-on-accent" />}
                </span>
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="text-body font-semibold text-text-primary">{t(`onboarding.step3.service.${option}`)}</span>
                    {option === "custom" && (
                      <Tag onTint={selected}>{t("onboarding.step3.recommended")}</Tag>
                    )}
                  </span>
                  <span className="mt-0.5 text-caption text-text-muted">{t(`onboarding.step3.serviceNote.${option}`)}</span>
                </span>
              </button>

              {selected && (
                <div className="mx-3 mb-3 flex flex-col gap-3 rounded-item bg-bg-surface p-3">
                  {option === "custom" && (
                    <>
                      <p className="text-caption leading-5 text-text-secondary">{t("onboarding.step3.relayTrust")}</p>
                      <StepField label={t("settings.models.address")} hint={t("settings.models.addressHint")}>
                        <Input
                          value={baseUrl}
                          onChange={(event) => setBaseUrl(event.target.value)}
                          placeholder={t("settings.models.addressPlaceholder")}
                          inputMode="url"
                        />
                      </StepField>
                    </>
                  )}
                  <StepField
                    label={t("settings.models.apiKey")}
                    action={keyPage ? (
                      <button
                        type="button"
                        onClick={() => { openUrl(keyPage).catch(() => {}); }}
                        className="inline-flex items-center gap-1 text-caption text-text-secondary hover:text-text-primary"
                      >
                        {t("settings.models.getKey")}
                        <ExternalLink size={12} />
                      </button>
                    ) : undefined}
                  >
                    <ApiKeyField value={apiKey} onChange={setApiKey} placeholder={t("settings.models.keyPlaceholder")} />
                  </StepField>

                  {(models || listing) && (
                    <StepField
                      label={t("settings.models.pick")}
                      description={listFailed ? t("onboarding.step3.listFailed") : models ? t("settings.models.pickHint") : undefined}
                    >
                      {listing && !models ? (
                        <p className="flex items-center gap-2 py-2 text-caption text-text-muted">
                          <Spinner size="sm" />
                          {t("settings.models.listing")}
                        </p>
                      ) : null}
                      {models && <ModelPickList models={models} picked={new Set(picked)} onToggle={togglePick} />}
                      {listFailed && (
                        <div className="mt-2 flex items-center gap-2">
                          <Input
                            className="min-w-0 flex-1"
                            value={manual}
                            onChange={(event) => setManual(event.target.value)}
                            onKeyDown={(event) => {
                              if (event.key === "Enter") addManual();
                            }}
                            placeholder={t("settings.models.manualPlaceholder")}
                          />
                          <Button variant="secondary" size="sm" disabled={!manual.trim()} onClick={addManual}>
                            {t("settings.models.manualAdd")}
                          </Button>
                        </div>
                      )}
                    </StepField>
                  )}

                  {picked.length === 1 && (
                    <p className="text-caption text-text-secondary" data-step-ai-one="">
                      {t("onboarding.step3.oneModel", { name: modelDisplayName(picked[0]) })}
                    </p>
                  )}
                  {picked.length > 1 && roles && (
                    <div className="flex flex-col gap-3 border-t border-border-light pt-3" data-step-ai-roles="">
                      <RoleRow
                        title={t("onboarding.step3.roleCheap")}
                        hint={t("onboarding.step3.roleCheapHint")}
                        value={roles.cheap}
                        options={roleOptions("lookup")}
                        onChange={(value) => setRoles({ ...roles, cheap: value })}
                      />
                      <RoleRow
                        title={t("onboarding.step3.roleDiscussion")}
                        hint={t("onboarding.step3.roleDiscussionHint")}
                        value={roles.discussion}
                        options={roleOptions("discussion")}
                        onChange={(value) => setRoles({ ...roles, discussion: value })}
                      />
                    </div>
                  )}
                  {anyPriced && option === "custom" && (
                    <p className="text-caption text-text-muted">{t("settings.models.priceFootnote")}</p>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>

      <div className="mt-3">
        <button
          type="button"
          aria-expanded={altOpen}
          onClick={() => setAltOpen((open) => !open)}
          className="flex items-start gap-1.5 px-3 text-left text-caption font-medium text-text-secondary hover:text-text-primary"
        >
          {altOpen ? <ChevronDown size={14} className="mt-0.5 shrink-0" /> : <ChevronRight size={14} className="mt-0.5 shrink-0" />}
          {t("onboarding.step3.altOthers")}
        </button>
        {altOpen && (
          <div className="mt-2 rounded-item bg-bg-muted p-3">
            <p className="text-caption leading-5 text-text-muted">{t("onboarding.step3.otherProvidersHint")}</p>
            <div className="mt-2 space-y-1.5">
              {OTHER_PRESETS.filter((preset) => platform.hasLocalModelRuntime || !["ollama", "lmstudio"].includes(preset.provider)).map((preset) => (
                <div
                  key={preset.provider}
                  className="flex items-center justify-between gap-2 rounded-item bg-bg-surface px-2.5 py-2"
                >
                  <span className="min-w-0 truncate text-caption font-medium text-text-primary">{t(preset.nameKey)}</span>
                  <button
                    type="button"
                    onClick={chooseOtherProvider}
                    className="shrink-0 text-caption font-medium text-text-secondary hover:text-text-primary"
                  >
                    {t("onboarding.step3.configureInSettings")}
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {saveFailed && (
        <p className="mt-3 flex items-center gap-1.5 rounded-item bg-danger-bg px-3 py-2 text-caption text-danger-text">
          <XCircle size={14} />
          {t("onboarding.step3.saveFailed")}
        </p>
      )}

      {/* Keys sync through iCloud Keychain where there is one, and the cloud drive everywhere. */}
      <p className="mt-4 text-caption leading-5 text-text-muted">
        {t(platform.hasKeychainSync ? "onboarding.step3.privacy" : "onboarding.step3.privacyDrive")}
      </p>

      <div className="mt-6 flex items-center justify-between border-t border-border-light pt-4">
        <button
          type="button"
          onClick={handleSkip}
          className="text-body font-medium text-text-muted hover:text-text-secondary"
        >
          {t("onboarding.skip")}
        </button>
        <Button variant="primary" size="md" disabled={picked.length === 0 || saving} onClick={() => void finish()}>
          {saving && <Spinner size="md" />}
          {t("onboarding.step3.complete")}
        </Button>
      </div>
    </div>
  );
}

function StepField({
  label,
  description,
  hint,
  action,
  children,
}: {
  label: string;
  description?: string;
  hint?: string;
  action?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex min-h-6 items-end justify-between gap-3">
        <span className="flex min-w-0 flex-col">
          <span className="text-caption font-medium text-text-primary">{label}</span>
          {description && <span className="text-caption text-text-muted">{description}</span>}
        </span>
        {action}
      </div>
      {children}
      {hint && <p className="text-caption text-text-muted">{hint}</p>}
    </div>
  );
}

function RoleRow({
  title,
  hint,
  value,
  options,
  onChange,
}: {
  title: string;
  hint: string;
  value: string;
  options: { value: string; label: string; description?: string }[];
  onChange: (value: string) => void;
}) {
  return (
    <div className="flex flex-col items-stretch gap-1.5 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
      <span className="flex min-w-0 flex-col">
        <span className="text-callout font-medium text-text-primary">{title}</span>
        <span className="truncate text-caption text-text-muted">{hint}</span>
      </span>
      <div className="w-full shrink-0 sm:w-[180px]">
        <Select value={value} onChange={onChange} options={options} menuMinWidth={260} />
      </div>
    </div>
  );
}
