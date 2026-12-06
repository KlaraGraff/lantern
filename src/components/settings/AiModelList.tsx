import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown, ChevronRight, ExternalLink, GripVertical } from "../icons.ts";
import Button from "../ui/Button";
import SortableList, { type SortableHandleProps } from "../ui/SortableList";
import type { AiProfile } from "./ai-profile";
import { serviceHost } from "./ai-services";
import { serviceName, serviceProblem, type AiService, type ServiceProblem } from "./ai-service-view";
import { estimateYuan, formatYuan, knownModel, modelDisplayName } from "./ai-prices";
import { ROLE_ESTIMATE, type AiRole } from "./ai-roles";
import { isLocalModelServerProvider, presetFor } from "./aiPresets";

const PROBLEM_TONE: Record<Exclude<ServiceProblem, null>, string> = {
  keyRejected: "text-danger-text",
  noKey: "text-accent-text",
  quota: "text-danger-text",
};

interface AiModelListProps {
  services: AiService[];
  rolesOf: (profileId: string) => AiRole[];
  expandedServiceKey: string | null;
  expandedModelId: string | null;
  onToggleService: (key: string) => void;
  onToggleModel: (profileId: string) => void;
  /** Where 「去充值」 goes for a service, if Lantern knows. */
  topUpUrl: (service: AiService) => string | null;
  onOpenUrl: (url: string) => void;
  /** The open service's own controls: address, key, delete. */
  renderServiceDetail?: (service: AiService) => ReactNode;
  /** The open model's own controls: reasoning, test, delete. */
  renderModelDetail?: (profile: AiProfile, service: AiService) => ReactNode;
  /**
   * What a model's service list says about it, when there is something to say
   * (gone, going, renamed). Shown open or closed: it is the one thing about the
   * model worth reading before a request meets the failure.
   */
  renderModelNotice?: (profile: AiProfile, service: AiService) => ReactNode;
  /**
   * The list in its new calling order, after a service or a model inside one
   * was dragged. Absent, nothing can be dragged.
   */
  onReorder?: (services: AiService[]) => void;
  dragDisabled?: boolean;
}

/**
 * 我的模型: one block per service — the service on top (address, key, what is
 * wrong with it), then each model it serves with a rough price and the jobs it
 * is chosen for. Top to bottom is the order Lantern falls back in.
 */
export default function AiModelList({
  services,
  rolesOf,
  expandedServiceKey,
  expandedModelId,
  onToggleService,
  onToggleModel,
  topUpUrl,
  onOpenUrl,
  renderServiceDetail,
  renderModelDetail,
  renderModelNotice,
  onReorder,
  dragDisabled = false,
}: AiModelListProps) {
  const { t } = useTranslation();
  const canDrag = onReorder != null && !dragDisabled;
  const reorderModels = (serviceKey: string, profiles: AiProfile[]) => {
    onReorder?.(services.map((service) => (service.key === serviceKey ? { ...service, profiles } : service)));
  };
  return (
    <SortableList
      items={services}
      getId={(service) => service.key}
      onReorder={(next) => onReorder?.(next)}
      disabled={!canDrag || services.length < 2}
      className="flex flex-col"
      renderItem={(service, index, { handleProps }) => {
        const problem = serviceProblem(service);
        const keyless = isLocalModelServerProvider(service.provider);
        const name = serviceName(service, t);
        const ownHost = serviceHost(service.baseUrl);
        const host = service.provider === "custom" ? (name === ownHost ? "" : ownHost) : nonDefaultHost(service);
        const keyLine = keyless
          ? t("settings.models.keyless")
          : service.credentials.length > 0
            ? t("settings.models.keySuffix", { suffix: service.credentials[0].masked_suffix })
            : null;
        const kind = service.provider === "custom" ? t("settings.models.compatible") : null;
        const topUp = problem === "quota" ? topUpUrl(service) : null;
        const open = expandedServiceKey === service.key;
        return (
          // Each service is its own block: the sortable wrapper keeps two
          // services' rows from joining into one run (`.settings-row + .settings-row`).
          <div className={index > 0 ? "max-md:mt-4" : ""}>
          <div className="settings-row !px-0 !py-0" data-ai-service={service.key}>
            <div className="flex min-h-[52px] items-center gap-2 px-3 py-2 touch:min-h-[60px]">
              <Grip
                handle={canDrag && services.length > 1 ? handleProps : undefined}
                label={t("settings.models.reorderService", { name })}
              />
              <button
                type="button"
                onClick={() => onToggleService(service.key)}
                aria-expanded={open}
                className="flex min-w-0 flex-1 flex-col items-start text-left"
              >
                <span className="flex min-w-0 max-w-full items-baseline gap-2">
                  <span className="truncate text-body font-semibold text-text-primary touch:text-callout">{name}</span>
                  {host && <span className="truncate text-caption text-text-muted">{host}</span>}
                </span>
                <span className="flex min-w-0 max-w-full items-center gap-1 truncate text-caption text-text-muted">
                  {[kind, keyLine].filter(Boolean).join(" · ")}
                  {problem && (
                    <>
                      {(kind || keyLine) && <span aria-hidden="true">·</span>}
                      <span className={`font-medium ${PROBLEM_TONE[problem]}`}>{t(`settings.models.problem.${problem}`)}</span>
                    </>
                  )}
                </span>
              </button>
              {topUp && (
                <Button variant="ghost" size="sm" onClick={() => onOpenUrl(topUp)}>
                  {t("settings.models.topUp")}
                  <ExternalLink size={13} />
                </Button>
              )}
              <button
                type="button"
                onClick={() => onToggleService(service.key)}
                aria-label={t("settings.models.manageService", { name })}
                aria-expanded={open}
                className="flex size-8 shrink-0 items-center justify-center rounded-full text-text-muted hover:bg-bg-input hover:text-text-primary touch:size-11"
              >
                {open ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
              </button>
            </div>
            {open && renderServiceDetail && (
              <div className="border-t border-border-light px-4 py-3">{renderServiceDetail(service)}</div>
            )}
            {/* `data-no-drag`: a press on a model is the model's to drag,
                never the service block around it. */}
            <div data-no-drag="" className="border-t border-border-light">
              <SortableList
                items={service.profiles}
                getId={(profile) => profile.id}
                onReorder={(next) => reorderModels(service.key, next)}
                disabled={!canDrag || service.profiles.length < 2}
                className="divide-y divide-border-light"
                renderItem={(profile, _modelIndex, model) => (
                  <ModelRow
                    profile={profile}
                    roles={rolesOf(profile.id)}
                    open={expandedModelId === profile.id}
                    onToggle={() => onToggleModel(profile.id)}
                    handle={canDrag && service.profiles.length > 1 ? model.handleProps : undefined}
                    detail={expandedModelId === profile.id ? renderModelDetail?.(profile, service) : null}
                    notice={renderModelNotice?.(profile, service) ?? null}
                  />
                )}
              />
            </div>
          </div>
          </div>
        );
      }}
    />
  );
}

/** The grip a row is dragged by; an empty spacer of the same width where it cannot move. */
function Grip({ handle, label }: { handle?: SortableHandleProps; label: string }) {
  if (!handle) return <span aria-hidden="true" className="size-6 shrink-0 touch:size-9" />;
  return (
    <span
      {...handle}
      role="button"
      tabIndex={-1}
      aria-label={label}
      title={label}
      className="flex size-6 shrink-0 cursor-grab items-center justify-center text-text-muted active:cursor-grabbing touch:size-9"
    >
      <GripVertical size={14} />
    </span>
  );
}

/** A preset served from somewhere other than its own address (an OpenAI-shaped proxy, say). */
function nonDefaultHost(service: AiService): string {
  const preset = presetFor(service.provider);
  const host = serviceHost(service.baseUrl);
  if (!host || !preset?.baseUrl) return "";
  return host === serviceHost(preset.baseUrl) ? "" : host;
}

function ModelRow({
  profile,
  roles,
  open,
  onToggle,
  handle,
  detail,
  notice,
}: {
  profile: AiProfile;
  roles: AiRole[];
  open: boolean;
  onToggle: () => void;
  handle?: SortableHandleProps;
  detail: ReactNode;
  notice: ReactNode;
}) {
  const { t } = useTranslation();
  const known = knownModel(profile.model);
  const name = profile.model ? modelDisplayName(profile.model) : t("settings.ai.modelNotSet");
  const yuan = estimateYuan(profile.model, ROLE_ESTIMATE.discussion.use, ROLE_ESTIMATE.discussion.times);
  const facts = [
    !profile.enabled ? t("settings.models.modelOff") : null,
    yuan != null ? t("settings.models.priceDiscussion", { yuan: formatYuan(yuan) }) : known ? null : profile.model,
    profile.reasoning_effort ? t("settings.models.effort", { level: t(`settings.models.effortLevel.${profile.reasoning_effort}`, { defaultValue: profile.reasoning_effort }) }) : null,
  ].filter(Boolean);
  return (
    <div data-ai-model={profile.id}>
      <div className={`flex min-h-[52px] items-center gap-2 px-3 py-2 touch:min-h-[60px] ${profile.enabled ? "" : "opacity-60"}`}>
        <Grip handle={handle} label={t("settings.models.reorderModel", { name })} />
        <button type="button" onClick={onToggle} aria-expanded={open} className="flex min-w-0 flex-1 flex-col items-start text-left">
          <span className="max-w-full truncate text-body text-text-primary touch:text-callout">{name}</span>
          {facts.length > 0 && (
            <span className="max-w-full truncate text-caption text-text-muted">{facts.join(" · ")}</span>
          )}
        </button>
        {roles.length > 0 && (
          <span className="flex shrink-0 items-center gap-1">
            {roles.map((role) => (
              <span key={role} className="rounded-sm bg-bg-input px-1.5 py-0.5 text-micro font-medium text-text-secondary">
                {t(`settings.models.roleTag.${role}`)}
              </span>
            ))}
          </span>
        )}
        <button
          type="button"
          onClick={onToggle}
          aria-label={t("settings.models.manageModel", { name })}
          aria-expanded={open}
          className="flex size-8 shrink-0 items-center justify-center rounded-full text-text-muted hover:bg-bg-input hover:text-text-primary touch:size-11"
        >
          {open ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
        </button>
      </div>
      {notice && <div className="px-4 pb-3 pl-11 touch:pl-4">{notice}</div>}
      {open && detail && <div className="px-4 pb-3 pl-11 touch:pl-4">{detail}</div>}
    </div>
  );
}
