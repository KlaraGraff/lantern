import { useEffect, useMemo, useRef, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { useTranslation } from "react-i18next";
import { Check, ExternalLink, Search } from "../icons.ts";
import Button from "../ui/Button";
import Dialog from "../ui/Dialog";
import Input from "../ui/Input";
import Select from "../ui/Select";
import Spinner from "../ui/Spinner";
import ApiKeyField from "./ApiKeyField";
import { serviceName, type AiService } from "./ai-service-view";
import { defaultServiceName } from "./ai-names";
import { DISCUSSION_TURN, estimateYuan, formatYuan, knownModel, modelDisplayName } from "./ai-prices";
import { availablePresets, isLocalModelServerProvider, presetFor } from "./aiPresets";
import { platform } from "../../services/platform";

/**
 * A new service to add models from. `custom` is anything that speaks the
 * OpenAI API at an address the reader gives — a relay, a self-hosted server —
 * under one name, 「自定义（OpenAI 兼容）」 (maple, 12-06: the word 中转站
 * does not appear in the menu).
 */
export type NewServiceKind = "custom" | "deepseek" | "openai" | "anthropic" | "ollama" | "lmstudio";

const NEW_SERVICES: NewServiceKind[] = ["custom", "deepseek", "openai", "anthropic", "ollama", "lmstudio"];

export interface NewServiceTarget {
  kind: "new";
  service: NewServiceKind;
  baseUrl: string;
  apiKey: string;
  /** What the reader named it; empty for the default. */
  name: string;
}

export type AddModelTarget = { kind: "existing"; service: AiService } | NewServiceTarget;

function needsAddress(kind: NewServiceKind): boolean {
  return kind === "custom";
}

/** Where the dialog starts: a service already set up, a new kind, and words already in the search box. */
export interface AddModelStart {
  serviceKey?: string;
  newKind?: NewServiceKind;
  query?: string;
}

interface AddModelDialogProps {
  open: boolean;
  onClose: () => void;
  services: AiService[];
  initial?: AddModelStart;
  /**
   * Fetch what a service offers. A new service is written down first — as a
   * row with no model yet, which nothing routes to — because the list is asked
   * for through a saved service and its key (E3 saves a key on paste the same
   * way). Rejects when it cannot be reached or does not list.
   */
  listModels: (target: AddModelTarget) => Promise<string[]>;
  onAdd: (target: AddModelTarget, modelIds: string[]) => Promise<void>;
}

/**
 * 添加模型 (12-06, second batch H1): pick a service — one already set up, or a
 * new one — give a new one its address and key once, then tick the models to
 * use from what it offers. Each ticked model becomes one entry in 我的模型,
 * all sharing the service's key and name.
 */
export default function AddModelDialog({ open, onClose, services, initial, listModels, onAdd }: AddModelDialogProps) {
  const { t } = useTranslation();
  const presets = useMemo(() => availablePresets(platform.hasLocalModelRuntime), []);
  const kinds = NEW_SERVICES.filter((kind) => presets.some((preset) => preset.provider === kind));
  const [choice, setChoice] = useState(() => {
    if (initial?.serviceKey && services.some((service) => service.key === initial.serviceKey)) return `existing:${initial.serviceKey}`;
    if (initial?.newKind) return `new:${initial.newKind}`;
    return services.length > 0 ? `existing:${services[0].key}` : "new:custom";
  });
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [name, setName] = useState("");
  const [models, setModels] = useState<string[] | null>(null);
  const [listing, setListing] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  const [query, setQuery] = useState(initial?.query ?? "");
  const [manualOpen, setManualOpen] = useState(false);
  const [manual, setManual] = useState("");
  const [adding, setAdding] = useState(false);
  const listRequest = useRef(0);

  const existing = choice.startsWith("existing:") ? services.find((service) => `existing:${service.key}` === choice) : undefined;
  const newKind = choice.startsWith("new:") ? (choice.slice(4) as NewServiceKind) : null;
  const target: AddModelTarget | null = existing
    ? { kind: "existing", service: existing }
    : newKind
      ? { kind: "new", service: newKind, baseUrl: baseUrl.trim(), apiKey: apiKey.trim(), name: name.trim() }
      : null;
  const keyless = newKind ? isLocalModelServerProvider(newKind) : false;
  const ready = existing != null
    || (newKind != null && (!needsAddress(newKind) || baseUrl.trim() !== "") && (keyless || apiKey.trim() !== ""));
  const already = new Set(existing?.profiles.map((profile) => profile.model) ?? []);
  const namePlaceholder = newKind ? defaultServiceName(newKind, baseUrl.trim() || null, t) : "";

  // A service is listed once its address and key are in: as soon as the key
  // is pasted, not on a button.
  useEffect(() => {
    if (!open || !ready || !target) return;
    const request = ++listRequest.current;
    const timer = setTimeout(() => {
      setListing(true);
      setListError(null);
      listModels(target)
        .then((ids) => {
          if (request !== listRequest.current) return;
          setModels(sortForPicking(ids));
        })
        .catch((error) => {
          if (request !== listRequest.current) return;
          setModels(null);
          setListError(error instanceof Error ? error.message : String(error));
          setManualOpen(true);
        })
        .finally(() => {
          if (request === listRequest.current) setListing(false);
        });
    }, 400);
    return () => clearTimeout(timer);
    // `target` is rebuilt every render; what it depends on is listed instead.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, ready, choice, baseUrl, apiKey]);

  const serviceOptions = [
    ...services.map((service) => ({
      value: `existing:${service.key}`,
      label: serviceName(service, t),
      group: t("settings.models.myServices"),
      description: service.credentials[0]
        ? t("settings.models.existingDescription", { suffix: service.credentials[0].masked_suffix, count: service.profiles.length })
        : t("settings.models.existingDescriptionKeyless", { count: service.profiles.length }),
    })),
    ...kinds.map((kind) => ({
      value: `new:${kind}`,
      label: t(`settings.models.newService.${kind}`),
      group: services.length > 0 ? t("settings.models.newServices") : undefined,
      description: t(`settings.models.newServiceDescription.${kind}`),
    })),
  ];
  const shown = (models ?? []).filter((id) => {
    const needle = query.trim().toLowerCase();
    return !needle || id.toLowerCase().includes(needle) || modelDisplayName(id).toLowerCase().includes(needle);
  });
  const toggle = (id: string) => setPicked((current) => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });
  const addManual = () => {
    const id = manual.trim();
    if (!id) return;
    setModels((current) => (current?.includes(id) ? current : [id, ...(current ?? [])]));
    setPicked((current) => new Set(current).add(id));
    setManual("");
  };
  const count = picked.size;
  const keyPage = newKind ? presetFor(newKind)?.keyPage : null;

  return (
    <Dialog
      open={open}
      onClose={onClose}
      size="md"
      fullScreenOnPhone
      title={t("settings.models.addTitle")}
      dirty={apiKey !== "" || baseUrl !== "" || count > 0}
      footer={(
        <>
          <Button variant="secondary" onClick={onClose}>{t("common.cancel")}</Button>
          <Button
            variant="primary"
            disabled={count === 0 || !target || adding}
            onClick={() => {
              if (!target) return;
              setAdding(true);
              void onAdd(target, [...picked]).finally(() => setAdding(false));
            }}
          >
            {count > 0 ? t("settings.models.addCount", { count }) : t("settings.models.addNone")}
          </Button>
        </>
      )}
    >
      <div className="flex flex-col gap-4">
        <Field label={t("settings.models.service")}>
          <div data-add-model-service="">
          <Select
            value={choice}
            onChange={(value) => {
              setChoice(value);
              setModels(null);
              setPicked(new Set());
              setListError(null);
              setManualOpen(false);
              setQuery("");
            }}
            options={serviceOptions}
            menuMinWidth={320}
          />
          </div>
        </Field>

        {newKind && needsAddress(newKind) && (
          <Field label={t("settings.models.address")} hint={t("settings.models.addressHint")}>
            <Input value={baseUrl} onChange={(event) => setBaseUrl(event.target.value)} placeholder={t("settings.models.addressPlaceholder")} inputMode="url" />
          </Field>
        )}

        {newKind && !keyless && (
          <Field
            label={t("settings.models.apiKey")}
            hint={t("settings.models.keyHint")}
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
          </Field>
        )}

        {newKind && (
          <Field label={t("settings.models.name")} hint={t("settings.models.nameHint")}>
            <Input value={name} maxLength={100} onChange={(event) => setName(event.target.value)} placeholder={namePlaceholder} />
          </Field>
        )}

        {(models || listing || listError) && (
          <Field
            label={t("settings.models.pick")}
            description={models ? t("settings.models.pickHint") : undefined}
            action={models && (models.length > 8 || query) ? (
              <Input
                className="w-[160px]"
                icon={<Search size={13} />}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={t("settings.models.search")}
              />
            ) : undefined}
          >
            {listing && !models ? (
              <p className="flex items-center gap-2 py-2 text-caption text-text-muted">
                <Spinner size="sm" />
                {t("settings.models.listing")}
              </p>
            ) : null}
            {listError && !models ? (
              <p className="py-1 text-caption text-text-muted">{t("settings.models.listFailed")}</p>
            ) : null}
            {models && (
              <ul className="max-h-[248px] overflow-y-auto rounded-field bg-bg-muted p-1 touch:max-h-none">
                {shown.map((id) => {
                  const added = already.has(id);
                  const on = added || picked.has(id);
                  const known = knownModel(id);
                  const yuan = estimateYuan(id, DISCUSSION_TURN, 100);
                  return (
                    <li key={id}>
                      <button
                        type="button"
                        aria-pressed={on}
                        disabled={added}
                        onClick={() => toggle(id)}
                        className={`flex min-h-10 w-full items-center gap-2.5 rounded-item px-2.5 py-1.5 text-left transition-colors touch:min-h-12 ${
                          added ? "cursor-default" : picked.has(id) ? "cursor-pointer bg-accent-bg" : "cursor-pointer hover:bg-bg-input"
                        }`}
                      >
                        <Check
                          size={14}
                          strokeWidth={2.4}
                          className={`shrink-0 ${added ? "text-text-muted" : "text-accent-text"} ${on ? "" : "opacity-0"}`}
                          aria-hidden="true"
                        />
                        <span className="flex min-w-0 flex-1 items-baseline gap-2">
                          <span className={`truncate text-body ${added ? "text-text-muted" : on ? "font-medium text-accent-text" : "text-text-primary"}`}>
                            {known ? known.name : id}
                          </span>
                          {known && <span className="truncate text-caption text-text-muted">{id}</span>}
                        </span>
                        <span className="shrink-0 text-caption text-text-muted">
                          {added ? t("settings.models.alreadyAdded") : yuan != null ? t("settings.models.priceShort", { yuan: formatYuan(yuan) }) : ""}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
            {manualOpen ? (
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
            ) : models ? (
              <button
                type="button"
                onClick={() => setManualOpen(true)}
                className="mt-1 self-start text-caption text-text-secondary hover:text-text-primary"
              >
                {t("settings.models.manual")}
              </button>
            ) : null}
          </Field>
        )}
      </div>
    </Dialog>
  );
}

/** Models Lantern can price first, cheapest first; then the rest as the service listed them. */
function sortForPicking(ids: string[]): string[] {
  const priced = ids.filter((id) => knownModel(id)).sort((left, right) =>
    (estimateYuan(left, DISCUSSION_TURN, 1) ?? 0) - (estimateYuan(right, DISCUSSION_TURN, 1) ?? 0));
  const rest = ids.filter((id) => !knownModel(id));
  return [...priced, ...rest];
}

function Field({
  label,
  description,
  hint,
  action,
  children,
}: {
  label: string;
  /** A line under the label, before the control. */
  description?: string;
  /** A line under the control. */
  hint?: string;
  action?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex min-h-7 items-end justify-between gap-3">
        <span className="flex min-w-0 flex-col">
          <span className="text-callout font-medium text-text-primary">{label}</span>
          {description && <span className="text-caption text-text-muted">{description}</span>}
        </span>
        {action}
      </div>
      {children}
      {hint && <p className="text-caption text-text-muted">{hint}</p>}
    </div>
  );
}
