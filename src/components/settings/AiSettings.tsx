import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { openUrl } from "@tauri-apps/plugin-opener";
import { AlertCircle, Plus } from "../icons.ts";
import { useTranslation } from "react-i18next";
import Button from "../ui/Button";
import Spinner from "../ui/Spinner";
import { SettingsGroup } from "./SettingsRow";
import AiRequestCountsSection from "./AiRequestCountsSection";
import AiConfigSyncSection from "./AiConfigSyncSection";
import AiModelList from "./AiModelList";
import { serviceDefaultName, serviceName, type AiService } from "./ai-service-view";
import AiModelDetail from "./AiModelDetail";
import AiServiceDetail from "./AiServiceDetail";
import AiRoleRows from "./AiRoleRows";
import AddModelDialog, { type AddModelStart, type AddModelTarget, type NewServiceTarget } from "./AddModelDialog";
import type { AiConnectionTestResult, AiCredential, AiEffortHints, AiProfile, OAuthStatus } from "./ai-profile";
import { flatOrder, groupServices, serviceHost } from "./ai-services";
import { defaultServiceName, modelFullName } from "./ai-names";
import { isUsableHere, roleRoute } from "./role-route";
import { AI_ROLES } from "./ai-roles";
import type { AiRole } from "./ai-roles";
import { isLocalModelServerProvider, presetFor } from "./aiPresets";
import { isProfileConfigComplete } from "./ai-draft-profiles";
import MissingKeyNotice from "./MissingKeyNotice";
import ModelCheckNotice from "./ModelCheckNotice";
import { missingKeyState, wantsMissingKeyNotice, type MissingKeyPeer } from "./missing-key";
import type { SettingsProps } from "./types";
import { platform } from "../../services/platform";
import { useSettings } from "../../hooks/useSettings";
import { useModelChecks } from "../../hooks/useModelChecks";
import { modelNoticeFor } from "../../utils/modelCheck";
import AutoAnalysisIntro from "../onboarding/AutoAnalysisIntro";
import { AUTO_ANALYSIS_INTRO_KEY, shouldIntroduceAutoAnalysis } from "../onboarding/onboarding-state";

interface AiSettingsProps extends SettingsProps {
  onSaveRef?: (save: (() => void) | null) => void;
  onDirtyChange?: (dirty: boolean) => void;
}

/** As much of `sync_status` as the missing-key notice reads. */
interface SyncStatusPeers {
  peers: MissingKeyPeer[];
}

/** Shared so an unopened model does not remount its field on every render. */
const NO_EFFORT_HINTS: AiEffortHints = { options: [], updated_at: null };

/** The settings that point at a model; a deleted model is cleared from each. */
const PROFILE_CHOICE_KEYS = [
  "ai_reading_profile_id",
  "ai_lookup_profile_id",
  "ai_background_profile_id",
  "ai_summary_profile_id",
  "quiz_ai_profile_id",
] as const;

const PROFILE_CONFIG_KEYS = [
  "label",
  "provider",
  "auth_mode",
  "base_url",
  "api_mode",
  "model",
  "temperature",
  "reasoning_effort",
  "reasoning_effort_all_features",
  "keep_alive",
] as const;

function sameProfileConfig(left: AiProfile | undefined, right: AiProfile | undefined): boolean {
  if (!left || !right) return false;
  return PROFILE_CONFIG_KEYS.every((key) => left[key] === right[key]);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function updateOne<T extends { id: string }>(items: T[], id: string, patch: Partial<T>): T[] {
  return items.map((item) => item.id === id ? { ...item, ...patch } : item);
}

/** The service's own page for money: the maker's for a preset, the relay's front page otherwise. */
function topUpUrlOf(service: AiService): string | null {
  const page = presetFor(service.provider)?.usagePage;
  if (page) return page;
  if (service.provider !== "custom") return null;
  const host = serviceHost(service.baseUrl);
  return host ? `https://${host}` : null;
}

/** The new service a draft row stands for, written as soon as there is a key to list models with. */
interface DraftService {
  id: string;
  provider: string;
  baseUrl: string | null;
  label: string;
  key: string;
}

/**
 * 模型 (12-06, second batch H1b): the models this reader has, grouped by the
 * service each comes from and in the order Lantern falls back through them;
 * which one each of the three jobs uses; then what syncs and how often each
 * job ran. How the assistant answers lives on the 讨论 tab.
 */
export default function AiSettings({ showSavedToast, onSaveRef, onDirtyChange }: AiSettingsProps) {
  const { t } = useTranslation();
  const { settings, save: saveSetting, saveBulk: saveSettings, refresh: refreshSettings } = useSettings();
  const settingsRef = useRef(settings);
  useEffect(() => {
    settingsRef.current = settings;
  }, [settings]);
  const [profiles, setProfiles] = useState<AiProfile[]>([]);
  const [savedProfiles, setSavedProfiles] = useState<AiProfile[]>([]);
  const [credentials, setCredentials] = useState<Record<string, AiCredential[]>>({});
  const { checks: modelChecks, refresh: refreshModelChecks, recheck: recheckModel } = useModelChecks();
  const [effortHints, setEffortHints] = useState<Record<string, AiEffortHints>>({});
  const [testResults, setTestResults] = useState<Record<string, AiConnectionTestResult>>({});
  const [staleHealthIds, setStaleHealthIds] = useState<Set<string>>(() => new Set());
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [expandedServiceKey, setExpandedServiceKey] = useState<string | null>(null);
  const [addStart, setAddStart] = useState<AddModelStart | null>(null);
  const [addNonce, setAddNonce] = useState(0);
  const [effortRevision, setEffortRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [oauthStatus, setOauthStatus] = useState<OAuthStatus>({ connected: false, account_id: null });
  const [oauthLoading, setOauthLoading] = useState(false);
  const [peers, setPeers] = useState<MissingKeyPeer[]>([]);
  const [firstSeenMissing, setFirstSeenMissing] = useState<Record<string, number>>({});
  const [recheckingId, setRecheckingId] = useState<string | null>(null);
  const [graceNow, setGraceNow] = useState(() => Date.now());
  const [introduceAuto, setIntroduceAuto] = useState(false);
  const autoSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const profilesRef = useRef<AiProfile[]>([]);
  const savedProfilesRef = useRef<AiProfile[]>([]);
  const draftRef = useRef<DraftService | null>(null);
  const [draftId, setDraftId] = useState<string | null>(null);
  const saveInFlightRef = useRef<Promise<void> | null>(null);
  const saveRequestedRef = useRef(false);
  const saveNotificationRequestedRef = useRef(false);
  const flushOnUnmountRef = useRef<() => void>(() => {});
  const mountedRef = useRef(false);

  const replaceProfiles = useCallback((next: AiProfile[]) => {
    profilesRef.current = next;
    setProfiles(next);
  }, []);

  const replaceSavedProfiles = useCallback((next: AiProfile[]) => {
    savedProfilesRef.current = next;
    setSavedProfiles(next);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      flushOnUnmountRef.current();
    };
  }, []);

  const dirtyIds = useMemo(() => {
    const saved = new Map(savedProfiles.map((profile) => [profile.id, profile]));
    return new Set(profiles.filter((profile) => !sameProfileConfig(profile, saved.get(profile.id))).map((profile) => profile.id));
  }, [profiles, savedProfiles]);

  const dirtyIdsRef = useRef(dirtyIds);
  useEffect(() => {
    dirtyIdsRef.current = dirtyIds;
  }, [dirtyIds]);

  const validDirtyIds = useMemo(() => new Set(
    profiles
      .filter((profile) => dirtyIds.has(profile.id) && isProfileConfigComplete(profile))
      .map((profile) => profile.id),
  ), [dirtyIds, profiles]);

  const refreshCredentials = useCallback(async (profileId: string) => {
    const next = await invoke<AiCredential[]>("ai_list_credentials", { profileId });
    setCredentials((current) => ({ ...current, [profileId]: next }));
    return next;
  }, []);

  const load = useCallback(async () => {
    setError(null);
    try {
      const nextProfiles = await invoke<AiProfile[]>("ai_list_profiles");
      const credentialEntries = await Promise.all(
        nextProfiles.map(async (profile) => [
          profile.id,
          await invoke<AiCredential[]>("ai_list_credentials", { profileId: profile.id }),
        ] as const),
      );
      replaceProfiles(nextProfiles);
      replaceSavedProfiles(nextProfiles);
      setCredentials(Object.fromEntries(credentialEntries));
      setExpandedId((current) => current && nextProfiles.some((profile) => profile.id === current) ? current : null);
      try {
        setOauthStatus(await invoke<OAuthStatus>("openai_oauth_status"));
      } catch {
        // OAuth is optional; profile and API-key configuration remain usable.
      }
    } catch (nextError) {
      setError(errorText(nextError));
    } finally {
      setLoading(false);
    }
  }, [replaceProfiles, replaceSavedProfiles]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    onDirtyChange?.(dirtyIds.size > 0);
  }, [dirtyIds, onDirtyChange]);

  // A request that hit an unsupported level clears it server-side and may have
  // just learned the real ones, so pull both back in.
  useEffect(() => {
    const unlisten = listen("ai-reasoning-effort-cleared", () => {
      setEffortRevision((value) => value + 1);
      if (dirtyIdsRef.current.size === 0) void load();
    });
    return () => {
      unlisten.then((stop) => stop()).catch(() => {});
    };
  }, [load]);

  // Another device changed a service or key and the sync pass applied it here.
  useEffect(() => {
    const unlisten = listen("ai-config-changed", () => {
      if (dirtyIdsRef.current.size === 0) void load();
    });
    return () => {
      unlisten.then((stop) => stop()).catch(() => {});
    };
  }, [load]);

  // Effort levels are learned from a rejection; load them for the open model.
  const openProfile = profiles.find((profile) => profile.id === expandedId);
  const openProfileKey = openProfile
    ? `${openProfile.provider}|${openProfile.base_url ?? ""}|${openProfile.model}`
    : "";
  useEffect(() => {
    if (!openProfile) return;
    let active = true;
    invoke<AiEffortHints>("ai_reasoning_effort_options", {
      provider: openProfile.provider,
      baseUrl: openProfile.base_url?.trim() || null,
      model: openProfile.model,
    })
      .then((hints) => {
        if (active) setEffortHints((current) => ({ ...current, [openProfile.id]: hints }));
      })
      .catch(() => {});
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the endpoint identity, not the profile object
  }, [openProfile?.id, openProfileKey, effortRevision]);

  const forgetEffortOptions = async (profile: AiProfile) => {
    try {
      await invoke("ai_forget_reasoning_effort_options", {
        provider: profile.provider,
        baseUrl: profile.base_url?.trim() || null,
        model: profile.model,
      });
      setEffortHints((current) => ({ ...current, [profile.id]: NO_EFFORT_HINTS }));
    } catch (nextError) {
      setError(errorText(nextError));
    }
  };

  const markHealthStale = useCallback((ids: string[]) => {
    setStaleHealthIds((current) => {
      const next = new Set(current);
      for (const id of ids) next.add(id);
      return next;
    });
    setTestResults((current) => {
      const next = { ...current };
      for (const id of ids) delete next[id];
      return next;
    });
  }, []);

  const updateProfile = useCallback((id: string, patch: Partial<AiProfile>) => {
    replaceProfiles(updateOne(profilesRef.current, id, patch));
    if (["provider", "auth_mode", "base_url", "api_mode", "model", "temperature", "reasoning_effort", "keep_alive"].some((key) => key in patch)) {
      markHealthStale([id]);
    }
    setError(null);
  }, [markHealthStale, replaceProfiles]);

  const persistProfile = useCallback(async (profile: AiProfile): Promise<AiProfile> => {
    const saved = await invoke<AiProfile>("ai_update_profile", {
      id: profile.id,
      label: profile.label,
      provider: profile.provider,
      authMode: profile.auth_mode,
      baseUrl: profile.base_url?.trim() || null,
      apiMode: profile.api_mode,
      model: profile.model,
      temperature: profile.temperature,
      reasoningEffort: profile.reasoning_effort?.trim() || null,
      reasoningEffortAllFeatures: profile.reasoning_effort_all_features,
      keepAlive: profile.keep_alive?.trim() || null,
    });
    const nextSavedProfiles = updateOne(savedProfilesRef.current, saved.id, saved);
    savedProfilesRef.current = nextSavedProfiles;
    // A debounced save may resolve after the user has resumed typing. Only
    // replace the draft when it is still the exact revision we persisted.
    if (mountedRef.current) {
      const nextProfiles = profilesRef.current.map((item) => (
        item.id === saved.id && sameProfileConfig(item, profile) ? saved : item
      ));
      replaceProfiles(nextProfiles);
      replaceSavedProfiles(nextSavedProfiles);
    }
    return saved;
  }, [replaceProfiles, replaceSavedProfiles]);

  const saveProfiles = useCallback((notify = true): Promise<void> => {
    saveRequestedRef.current = true;
    saveNotificationRequestedRef.current ||= notify;
    if (saveInFlightRef.current) return saveInFlightRef.current;

    const worker = (async () => {
      let savedAny = false;
      if (mountedRef.current) {
        setSaving(true);
        setError(null);
      }
      try {
        while (saveRequestedRef.current) {
          saveRequestedRef.current = false;
          const savedById = new Map(savedProfilesRef.current.map((profile) => [profile.id, profile]));
          const pending = profilesRef.current.filter((profile) => (
            !sameProfileConfig(profile, savedById.get(profile.id)) && isProfileConfigComplete(profile)
          ));
          for (const profile of pending) {
            await persistProfile(profile);
            savedAny = true;
          }
        }
        if (savedAny && saveNotificationRequestedRef.current && mountedRef.current) {
          showSavedToast(t("settings.ai.savedToast"));
        }
        // The last list read answers for the model just saved: a cache read.
        if (savedAny) void refreshModelChecks();
      } catch (nextError) {
        saveRequestedRef.current = false;
        if (mountedRef.current) setError(errorText(nextError));
      } finally {
        saveNotificationRequestedRef.current = false;
        if (mountedRef.current) setSaving(false);
      }
    })();

    saveInFlightRef.current = worker;
    void worker.finally(() => {
      saveInFlightRef.current = null;
    });
    return worker;
  }, [persistProfile, refreshModelChecks, showSavedToast, t]);

  /** Take back the half-written service of a 添加模型 that was closed without adding. */
  const discardDraft = useCallback(() => {
    const draft = draftRef.current;
    draftRef.current = null;
    setDraftId(null);
    if (draft) invoke("ai_delete_profile", { id: draft.id }).catch(() => {});
  }, []);

  useEffect(() => {
    flushOnUnmountRef.current = () => {
      void saveProfiles(false);
      discardDraft();
    };
  }, [discardDraft, saveProfiles]);

  const requestSave = useCallback(() => {
    void saveProfiles(true);
  }, [saveProfiles]);

  useEffect(() => {
    onSaveRef?.(requestSave);
    return () => onSaveRef?.(null);
  }, [onSaveRef, requestSave]);

  useEffect(() => {
    if (autoSaveTimerRef.current) clearTimeout(autoSaveTimerRef.current);
    if (loading || saving || validDirtyIds.size === 0) return;
    autoSaveTimerRef.current = setTimeout(() => {
      autoSaveTimerRef.current = null;
      void saveProfiles(false);
    }, 600);
    return () => {
      if (autoSaveTimerRef.current) {
        clearTimeout(autoSaveTimerRef.current);
        autoSaveTimerRef.current = null;
      }
    };
  }, [loading, saveProfiles, saving, validDirtyIds]);

  // The draft row of an open 添加模型 is not a model yet; it never shows.
  const shownProfiles = useMemo(
    () => profiles.filter((profile) => profile.id !== draftId),
    [profiles, draftId],
  );
  const services = useMemo(
    () => groupServices(shownProfiles, (id) => credentials[id] ?? []),
    [shownProfiles, credentials],
  );
  const serviceOfProfile = useMemo(
    () => new Map(services.flatMap((service) => service.profiles.map((profile) => [profile.id, service] as const))),
    [services],
  );
  const fullNameOf = useCallback((profile: AiProfile) => {
    const service = serviceOfProfile.get(profile.id);
    return modelFullName(service ? serviceName(service, t) : profile.label, profile.model);
  }, [serviceOfProfile, t]);

  const usable = useMemo(() => shownProfiles.filter((profile) => isUsableHere(
    profile,
    isProfileConfigComplete(profile),
    (credentials[profile.id] ?? []).filter((credential) => credential.enabled).length,
    isLocalModelServerProvider(profile.provider),
  )), [credentials, shownProfiles]);
  const route = useMemo(() => roleRoute({ profiles: shownProfiles, usable, settings }), [settings, shownProfiles, usable]);
  const rolesOf = useCallback((profileId: string): AiRole[] => (
    AI_ROLES.filter((role) => route[role].first?.id === profileId)
  ), [route]);

  /*
   * ── A configuration that arrived without its credential (D-018) ──
   *
   * Mobile only. On a desktop the reader who configured the model is sitting
   * at the machine that has the key.
   */
  const missingKeyProfiles = useMemo(() => (
    platform.isMobile
      ? shownProfiles.filter((profile) => (
          wantsMissingKeyNotice(profile, (credentials[profile.id] ?? []).length)
        ))
      : []
  ), [credentials, shownProfiles]);
  const missingKeyIds = missingKeyProfiles.map((profile) => profile.id).join("|");

  useEffect(() => {
    const ids = missingKeyIds ? missingKeyIds.split("|") : [];
    setFirstSeenMissing((current) => {
      const next: Record<string, number> = {};
      let changed = Object.keys(current).length !== ids.length;
      for (const id of ids) {
        next[id] = current[id] ?? Date.now();
        if (current[id] == null) changed = true;
      }
      return changed ? next : current;
    });
  }, [missingKeyIds]);

  useEffect(() => {
    if (!missingKeyIds) return;
    let active = true;
    invoke<SyncStatusPeers>("sync_status")
      .then((status) => {
        if (active) setPeers(status.peers ?? []);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [missingKeyIds]);

  useEffect(() => {
    if (!missingKeyIds) return;
    const timer = window.setInterval(() => setGraceNow(Date.now()), 5000);
    return () => window.clearInterval(timer);
  }, [missingKeyIds]);

  const recheckCredentials = useCallback(async (profileId: string) => {
    setRecheckingId(profileId);
    try {
      await refreshCredentials(profileId);
    } catch (nextError) {
      setError(errorText(nextError));
    } finally {
      setRecheckingId(null);
    }
  }, [refreshCredentials]);

  /* ── 添加模型 ── */

  const openAdd = useCallback((start: AddModelStart) => {
    discardDraft();
    setAddStart(start);
    setAddNonce((value) => value + 1);
  }, [discardDraft]);

  const closeAdd = useCallback(() => {
    setAddStart(null);
    discardDraft();
  }, [discardDraft]);

  /**
   * The new service as one saved row with no model yet: it holds the key, so
   * its model list can be asked for, and nothing routes to it until a model is
   * picked. Rewritten when the reader changes the address, name or key.
   */
  const ensureDraft = useCallback(async (target: NewServiceTarget): Promise<DraftService> => {
    const provider: string = target.service;
    const preset = presetFor(provider);
    const baseUrl = target.service === "custom" ? (target.baseUrl || null) : (preset?.baseUrl ?? null);
    const label = target.name || defaultServiceName(provider, baseUrl, t);
    let draft = draftRef.current;
    if (draft && draft.provider !== provider) {
      discardDraft();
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
  }, [discardDraft, t]);

  const listServiceModels = useCallback(async (target: AddModelTarget) => {
    if (target.kind === "existing") {
      const first = target.service.profiles[0];
      return invoke<string[]>("ai_list_models", {
        profileId: first.id,
        provider: first.provider,
        authMode: first.auth_mode,
        baseUrl: first.base_url,
      });
    }
    const draft = await ensureDraft(target);
    return invoke<string[]>("ai_list_models", {
      profileId: draft.id,
      provider: draft.provider,
      authMode: "api_key",
      baseUrl: draft.baseUrl,
    });
  }, [ensureDraft]);

  const addModels = useCallback(async (target: AddModelTarget, models: string[]) => {
    if (models.length === 0) return;
    setError(null);
    try {
      if (target.kind === "existing") {
        await invoke<AiProfile[]>("ai_add_service_models", { sourceProfileId: target.service.profiles[0].id, models });
      } else {
        const draft = await ensureDraft(target);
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
        // It is a model now, and stays when the dialog closes.
        draftRef.current = null;
        setDraftId(null);
        if (models.length > 1) {
          await invoke<AiProfile[]>("ai_add_service_models", { sourceProfileId: draft.id, models: models.slice(1) });
        }
      }
      setAddStart(null);
      await load();
      showSavedToast(t("settings.models.added", { count: models.length }));
    } catch (nextError) {
      setError(errorText(nextError));
      throw nextError;
    }
  }, [ensureDraft, load, showSavedToast, t]);

  /* ── A service ── */

  const renameService = useCallback(async (service: AiService, label: string) => {
    const ids = service.profiles.map((profile) => profile.id);
    setBusyId(service.key);
    setError(null);
    try {
      await invoke("ai_rename_service", { profileIds: ids, label });
      const relabel = (items: AiProfile[]) => items.map((item) => (ids.includes(item.id) ? { ...item, label } : item));
      replaceProfiles(relabel(profilesRef.current));
      replaceSavedProfiles(relabel(savedProfilesRef.current));
    } catch (nextError) {
      setError(errorText(nextError));
    } finally {
      setBusyId(null);
    }
  }, [replaceProfiles, replaceSavedProfiles]);

  const setServiceKey = useCallback(async (service: AiService, value: string) => {
    const ids = service.profiles.map((profile) => profile.id);
    setError(null);
    try {
      await invoke("ai_set_service_key", { profileIds: ids, value });
      await Promise.all(ids.map((id) => refreshCredentials(id)));
      markHealthStale(ids);
      showSavedToast(t("settings.ai.keyReplaced"));
    } catch (nextError) {
      setError(errorText(nextError));
      throw nextError;
    }
  }, [markHealthStale, refreshCredentials, showSavedToast, t]);

  const changeService = useCallback((service: AiService, patch: Partial<AiProfile>) => {
    for (const profile of service.profiles) updateProfile(profile.id, patch);
  }, [updateProfile]);

  const forgetProfiles = useCallback((ids: string[]) => {
    const gone = new Set(ids);
    replaceProfiles(profilesRef.current.filter((profile) => !gone.has(profile.id)));
    replaceSavedProfiles(savedProfilesRef.current.filter((profile) => !gone.has(profile.id)));
    setCredentials((current) => Object.fromEntries(Object.entries(current).filter(([id]) => !gone.has(id))));
    setTestResults((current) => Object.fromEntries(Object.entries(current).filter(([id]) => !gone.has(id))));
    setExpandedId((current) => (current && gone.has(current) ? null : current));
  }, [replaceProfiles, replaceSavedProfiles]);

  const deleteService = useCallback(async (service: AiService) => {
    const ids = service.profiles.map((profile) => profile.id);
    setBusyId(service.key);
    setError(null);
    try {
      // Also clears every job that was pointed at one of its models.
      await invoke("ai_delete_service", { profileIds: ids });
      forgetProfiles(ids);
      setExpandedServiceKey(null);
      await refreshSettings();
      showSavedToast(t("settings.models.serviceDeleted"));
    } catch (nextError) {
      setError(errorText(nextError));
    } finally {
      setBusyId(null);
    }
  }, [forgetProfiles, refreshSettings, showSavedToast, t]);

  /* ── A model ── */

  const deleteProfile = async (id: string) => {
    setBusyId(id);
    setError(null);
    try {
      await invoke("ai_delete_profile", { id });
      forgetProfiles([id]);
      // A choice left pointing at a deleted model goes back to its default.
      for (const key of PROFILE_CHOICE_KEYS) {
        if (settingsRef.current[key] === id) void saveSetting(key, "");
      }
      showSavedToast(t("settings.ai.serviceDeleted"));
    } catch (nextError) {
      setError(errorText(nextError));
    } finally {
      setBusyId(null);
    }
  };

  /**
   * The switch a model's notice offers (`ModelCheckNotice`). Where its service
   * already serves the replacement as a model of its own — 添加模型 never adds
   * a model twice — the jobs chosen for this one move to that one and this one
   * goes; otherwise this one takes the new name.
   */
  const switchModel = async (profile: AiProfile, model: string) => {
    const wanted = model.trim().toLowerCase();
    const twin = serviceOfProfile.get(profile.id)?.profiles.find((other) => (
      other.id !== profile.id && other.model.trim().toLowerCase() === wanted
    ));
    if (!twin) {
      updateProfile(profile.id, { model });
      showSavedToast(t("settings.ai.modelCheck.switched", { model }));
      return;
    }
    setBusyId(profile.id);
    setError(null);
    try {
      const moved = Object.fromEntries(
        PROFILE_CHOICE_KEYS.filter((key) => settingsRef.current[key] === profile.id).map((key) => [key, twin.id]),
      );
      if (Object.keys(moved).length > 0) await saveSettings(moved);
      await invoke("ai_delete_profile", { id: profile.id });
      forgetProfiles([profile.id]);
      showSavedToast(t("settings.ai.modelCheck.switched", { model: twin.model }));
    } catch (nextError) {
      setError(errorText(nextError));
    } finally {
      setBusyId(null);
    }
  };

  const toggleProfile = async (id: string, enabled: boolean) => {
    const previous = profilesRef.current.find((profile) => profile.id === id)?.enabled ?? !enabled;
    setBusyId(id);
    replaceProfiles(updateOne(profilesRef.current, id, { enabled }));
    replaceSavedProfiles(updateOne(savedProfilesRef.current, id, { enabled }));
    setError(null);
    try {
      await invoke("ai_set_profile_enabled", { id, enabled });
    } catch (nextError) {
      replaceProfiles(updateOne(profilesRef.current, id, { enabled: previous }));
      replaceSavedProfiles(updateOne(savedProfilesRef.current, id, { enabled: previous }));
      setError(errorText(nextError));
    } finally {
      setBusyId(null);
    }
  };

  /** Write the order the grouped list now reads in, top to bottom. */
  const reorder = useCallback(async (next: AiService[]) => {
    const previousProfiles = profilesRef.current;
    const previousSaved = savedProfilesRef.current;
    const ids = flatOrder(next);
    const rank = new Map(ids.map((id, index) => [id, index]));
    const reprioritize = (items: AiProfile[]) => items.map((item) => ({ ...item, priority: rank.get(item.id) ?? item.priority }));
    replaceProfiles(reprioritize(previousProfiles));
    replaceSavedProfiles(reprioritize(previousSaved));
    setBusyId("order");
    setError(null);
    try {
      await invoke("ai_reorder_profiles", { ids });
    } catch (nextError) {
      replaceProfiles(previousProfiles);
      replaceSavedProfiles(previousSaved);
      setError(errorText(nextError));
    } finally {
      setBusyId(null);
    }
  }, [replaceProfiles, replaceSavedProfiles]);

  const dismissAutoIntro = useCallback(() => {
    setIntroduceAuto(false);
    void saveSetting(AUTO_ANALYSIS_INTRO_KEY, "true");
  }, [saveSetting]);

  const testProfile = async (profile: AiProfile) => {
    setTestingId(profile.id);
    setError(null);
    try {
      const latestProfile = profilesRef.current.find((item) => item.id === profile.id) ?? profile;
      const savedProfile = savedProfilesRef.current.find((item) => item.id === profile.id);
      if (!sameProfileConfig(latestProfile, savedProfile) && isProfileConfigComplete(latestProfile)) {
        await saveProfiles(false);
      }
      const tested = profilesRef.current.find((item) => item.id === profile.id) ?? latestProfile;
      const result = await invoke<AiConnectionTestResult>("ai_test_profile", {
        id: tested.id,
        provider: tested.provider,
        authMode: tested.auth_mode,
        baseUrl: tested.base_url?.trim() || null,
        apiMode: tested.api_mode,
        model: tested.model,
        temperature: tested.temperature,
        reasoningEffort: tested.reasoning_effort?.trim() || null,
        keepAlive: tested.keep_alive?.trim() || null,
      });
      setTestResults((current) => ({ ...current, [profile.id]: result }));
      setStaleHealthIds((current) => {
        const next = new Set(current);
        next.delete(profile.id);
        return next;
      });
      try {
        const [nextProfiles] = await Promise.all([
          invoke<AiProfile[]>("ai_list_profiles"),
          refreshCredentials(tested.id),
        ]);
        const persisted = nextProfiles.find((item) => item.id === tested.id);
        if (persisted) {
          const health = {
            state: persisted.state,
            cooldown_until: persisted.cooldown_until,
            last_error_kind: persisted.last_error_kind,
            last_used_at: persisted.last_used_at,
            last_latency_ms: persisted.last_latency_ms,
          };
          replaceProfiles(updateOne(profilesRef.current, tested.id, health));
          replaceSavedProfiles(updateOne(savedProfilesRef.current, tested.id, health));
        }
      } catch (refreshError) {
        setError(errorText(refreshError));
      }
      showSavedToast(result.success ? t("settings.ai.connectionAvailable") : t("settings.ai.connectionUnavailable"));
      // A working service can be asked for its model list, which is free; the
      // one read answers for every model the service serves.
      if (result.success) void recheckModel(tested.id);
      // A working service is the first moment there is anything to disclose.
      if (result.success && shouldIntroduceAutoAnalysis(settings)) setIntroduceAuto(true);
    } catch (nextError) {
      setError(errorText(nextError));
    } finally {
      setTestingId(null);
    }
  };

  const loginWithOpenAi = async () => {
    setOauthLoading(true);
    setError(null);
    try {
      setOauthStatus(await invoke<OAuthStatus>("openai_oauth_login"));
      markHealthStale(profilesRef.current.filter((profile) => profile.auth_mode === "oauth").map((profile) => profile.id));
      showSavedToast(t("settings.ai.oauthSuccess"));
    } catch (nextError) {
      setError(errorText(nextError));
    } finally {
      setOauthLoading(false);
    }
  };

  const logoutFromOpenAi = async () => {
    setOauthLoading(true);
    setError(null);
    try {
      await invoke("openai_oauth_logout");
      setOauthStatus({ connected: false, account_id: null });
      markHealthStale(profilesRef.current.filter((profile) => profile.auth_mode === "oauth").map((profile) => profile.id));
    } catch (nextError) {
      setError(errorText(nextError));
    } finally {
      setOauthLoading(false);
    }
  };

  if (loading) {
    return (
      <div className="flex items-center gap-2 py-8 text-body text-text-muted">
        <Spinner size="md" />
        {t("settings.ai.loadingServices")}
      </div>
    );
  }

  const busy = saving || busyId != null;
  const lunaStart = (): AddModelStart => {
    const custom = services.find((service) => service.provider === "custom");
    return custom ? { serviceKey: custom.key, query: "luna" } : { newKind: "custom", query: "luna" };
  };

  return (
    <div className="pb-6 pt-2">
      {introduceAuto ? (
        <div className="mb-5 rounded-field border border-accent-bg bg-accent-bg px-4 py-4">
          <AutoAnalysisIntro onDone={dismissAutoIntro} />
        </div>
      ) : null}
      <SettingsGroup
        label={t("settings.models.groupMine")}
        action={(
          <Button variant="ghost" size="sm" onClick={() => openAdd({})} disabled={busy}>
            <Plus size={14} />
            {t("settings.models.add")}
          </Button>
        )}
        footnote={services.length > 0 ? t("settings.models.mineFootnote") : undefined}
      >
        {error && (
          <div role="alert" className="mb-3 flex items-start gap-2 rounded-item bg-danger-bg px-3 py-2 text-caption leading-5 text-danger-text">
            <AlertCircle size={14} className="mt-0.5 shrink-0" />
            <span className="min-w-0 break-words">{error}</span>
          </div>
        )}
        {services.length === 0 ? (
          <div className="settings-row flex min-h-32 flex-col items-center justify-center px-4 text-center">
            <p className="text-body font-medium text-text-primary">{t("settings.ai.noServices")}</p>
            <p className="mt-1 text-caption text-text-muted">{t("settings.ai.noServicesHint")}</p>
          </div>
        ) : (
          <AiModelList
            services={services}
            rolesOf={rolesOf}
            expandedServiceKey={expandedServiceKey}
            expandedModelId={expandedId}
            onToggleService={(key) => setExpandedServiceKey((current) => (current === key ? null : key))}
            onToggleModel={(id) => setExpandedId((current) => (current === id ? null : id))}
            topUpUrl={topUpUrlOf}
            onOpenUrl={(url) => { openUrl(url).catch(() => {}); }}
            onReorder={(next) => void reorder(next)}
            dragDisabled={busy}
            renderServiceDetail={(service) => (
              <AiServiceDetail
                key={service.key}
                service={service}
                name={serviceName(service, t)}
                defaultName={serviceDefaultName(service, t)}
                busy={busy}
                oauthStatus={oauthStatus}
                oauthLoading={oauthLoading}
                topUpUrl={topUpUrlOf(service)}
                onRename={(label) => renameService(service, label)}
                onChange={(patch) => changeService(service, patch)}
                onSetKey={(value) => setServiceKey(service, value)}
                onAddModel={() => openAdd({ serviceKey: service.key })}
                onDelete={() => deleteService(service)}
                onOAuthLogin={() => void loginWithOpenAi()}
                onOAuthLogout={() => void logoutFromOpenAi()}
                onOpenUrl={(url) => { openUrl(url).catch(() => {}); }}
              />
            )}
            renderModelNotice={(profile) => {
              // A model with an edit not yet saved is about to change name.
              const notice = dirtyIds.has(profile.id) ? null : modelNoticeFor(profile, modelChecks[profile.id]);
              return notice ? (
                <ModelCheckNotice
                  notice={notice}
                  disabled={busy}
                  onSwitch={(model) => void switchModel(profile, model)}
                  className="!my-0"
                />
              ) : null;
            }}
            renderModelDetail={(profile, service) => (
              <AiModelDetail
                profile={profile}
                connected={
                  isLocalModelServerProvider(profile.provider)
                    || (profile.auth_mode === "oauth" ? oauthStatus.connected : service.credentials.length > 0)
                }
                learnedEfforts={effortHints[profile.id] ?? NO_EFFORT_HINTS}
                testResult={testResults[profile.id]}
                healthStale={staleHealthIds.has(profile.id)}
                hasFallback={usable.some((other) => other.id !== profile.id)}
                testing={testingId === profile.id}
                busy={busy}
                onChange={(patch) => updateProfile(profile.id, patch)}
                onToggleEnabled={(enabled) => void toggleProfile(profile.id, enabled)}
                onTest={() => void testProfile(profile)}
                onDelete={() => void deleteProfile(profile.id)}
                onForgetEffortOptions={() => void forgetEffortOptions(profile)}
              />
            )}
          />
        )}
      </SettingsGroup>

      {/* Below the list rather than inside a model: the model says it is not
          connected, and this says why the key it was configured with is not
          here. An open service already shows the key field. */}
      {missingKeyProfiles
        .filter((profile) => serviceOfProfile.get(profile.id)?.key !== expandedServiceKey)
        .map((profile) => (
          <MissingKeyNotice
            key={profile.id}
            name={fullNameOf(profile)}
            state={missingKeyState({
              missing: true,
              pairedSync: platform.syncMethod === "icloud",
              peers,
              observedSince: firstSeenMissing[profile.id] ?? graceNow,
              now: graceNow,
            })}
            rechecking={recheckingId === profile.id}
            onEnterKey={() => setExpandedServiceKey(serviceOfProfile.get(profile.id)?.key ?? null)}
            onRecheck={() => void recheckCredentials(profile.id)}
          />
        ))}

      {services.length > 0 && (
        <AiRoleRows
          services={services}
          profiles={shownProfiles}
          usable={usable}
          settings={settings}
          onChoose={(key, value) => void saveSetting(key, value)}
          onAddLuna={() => openAdd(lunaStart())}
        />
      )}

      <AddModelDialog
        key={addNonce}
        open={addStart != null}
        onClose={closeAdd}
        services={services}
        initial={addStart ?? undefined}
        listModels={listServiceModels}
        onAdd={addModels}
      />

      <AiConfigSyncSection />

      <AiRequestCountsSection />
    </div>
  );
}

