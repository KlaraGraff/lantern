import { useCallback, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useTranslation } from "react-i18next";
import type { AddModelTarget, NewServiceTarget } from "./AddModelDialog";
import type { AiProfile } from "./ai-profile";
import { defaultServiceName } from "./ai-names";
import { isLocalModelServerProvider, presetFor } from "./aiPresets";

/** The half-written new service of an open 添加模型: one saved row with no model yet. */
interface DraftService {
  id: string;
  provider: string;
  baseUrl: string | null;
  label: string;
  key: string;
}

/**
 * The 添加模型 flow (12-06, second batch H1b), shared by the 模型 page's
 * dialog and onboarding step 3 (H2) so the two never drift apart.
 *
 * A new service is written down first — as a row with no model yet, which
 * nothing routes to — because its model list is asked for through a saved
 * service and its key. Picking models turns that row into the first model
 * and copies it, key and name, for the rest. Closing without picking takes
 * the row back ({@link discard}).
 */
export function useServiceDraft() {
  const { t } = useTranslation();
  const draftRef = useRef<DraftService | null>(null);
  const [draftId, setDraftId] = useState<string | null>(null);

  /** Take back the half-written service, if there is one. */
  const discard = useCallback(() => {
    const draft = draftRef.current;
    draftRef.current = null;
    setDraftId(null);
    if (draft) invoke("ai_delete_profile", { id: draft.id }).catch(() => {});
  }, []);

  /** The new service as a saved row, rewritten when the reader changes the address, name or key. */
  const ensure = useCallback(async (target: NewServiceTarget): Promise<DraftService> => {
    const provider: string = target.service;
    const preset = presetFor(provider);
    const baseUrl = target.service === "custom" ? (target.baseUrl || null) : (preset?.baseUrl ?? null);
    const label = target.name || defaultServiceName(provider, baseUrl, t);
    let draft = draftRef.current;
    if (draft && draft.provider !== provider) {
      discard();
      draft = null;
    }
    if (!draft) {
      const created = await invoke<AiProfile>("ai_create_profile", {
        label,
        provider,
        authMode: "api_key",
        baseUrl,
        apiMode: "auto",
        model: "",
        temperature: 0.3,
        reasoningEffort: null,
        reasoningEffortAllFeatures: false,
        keepAlive: preset?.keepAlive ?? null,
        enabled: true,
      });
      draft = { id: created.id, provider, baseUrl, label, key: "" };
      draftRef.current = draft;
      setDraftId(created.id);
    } else if (draft.baseUrl !== baseUrl || draft.label !== label) {
      await invoke<AiProfile>("ai_update_profile", {
        id: draft.id,
        label,
        provider,
        authMode: "api_key",
        baseUrl,
        apiMode: "auto",
        model: "",
        temperature: 0.3,
        reasoningEffort: null,
        reasoningEffortAllFeatures: false,
        keepAlive: preset?.keepAlive ?? null,
      });
      draft = { ...draft, baseUrl, label };
      draftRef.current = draft;
    }
    if (target.apiKey && target.apiKey !== draft.key && !isLocalModelServerProvider(provider)) {
      if (draft.key) await invoke("ai_set_service_key", { profileIds: [draft.id], value: target.apiKey });
      else await invoke("ai_add_credential", { profileId: draft.id, label: t("settings.ai.defaultKeyLabel"), value: target.apiKey });
      draft = { ...draft, key: target.apiKey };
      draftRef.current = draft;
    }
    return draft;
  }, [discard, t]);

  /** What a service offers. Rejects when it cannot be reached or does not list. */
  const listModels = useCallback(async (target: AddModelTarget): Promise<string[]> => {
    if (target.kind === "existing") {
      const first = target.service.profiles[0];
      return invoke<string[]>("ai_list_models", {
        profileId: first.id,
        provider: first.provider,
        authMode: first.auth_mode,
        baseUrl: first.base_url,
      });
    }
    const draft = await ensure(target);
    return invoke<string[]>("ai_list_models", {
      profileId: draft.id,
      provider: draft.provider,
      authMode: "api_key",
      baseUrl: draft.baseUrl,
    });
  }, [ensure]);

  /**
   * Add `models` to the service, in that order. Returns the new models' ids in
   * the same order. A new service's draft row becomes the first of them and
   * stays.
   */
  const addModels = useCallback(async (target: AddModelTarget, models: string[]): Promise<string[]> => {
    if (models.length === 0) return [];
    if (target.kind === "existing") {
      const added = await invoke<AiProfile[]>("ai_add_service_models", { sourceProfileId: target.service.profiles[0].id, models });
      return added.map((profile) => profile.id);
    }
    const draft = await ensure(target);
    const preset = presetFor(draft.provider);
    await invoke<AiProfile>("ai_update_profile", {
      id: draft.id,
      label: draft.label,
      provider: draft.provider,
      authMode: "api_key",
      baseUrl: draft.baseUrl,
      apiMode: "auto",
      model: models[0],
      temperature: 0.3,
      reasoningEffort: null,
      reasoningEffortAllFeatures: false,
      keepAlive: preset?.keepAlive ?? null,
    });
    // It is a model now, and stays when the flow closes.
    draftRef.current = null;
    setDraftId(null);
    const rest = models.length > 1
      ? await invoke<AiProfile[]>("ai_add_service_models", { sourceProfileId: draft.id, models: models.slice(1) })
      : [];
    return [draft.id, ...rest.map((profile) => profile.id)];
  }, [ensure]);

  return { draftId, discard, listModels, addModels };
}
