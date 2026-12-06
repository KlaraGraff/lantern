import { useCallback, useEffect, useState } from "react";
import {
  MODEL_CHECKS_CHANGED,
  checkModel,
  checkModelsDue,
  loadModelChecks,
  type ModelCheck,
} from "../utils/modelCheck";

/**
 * Each service's last model-list check, keyed by profile id, kept current
 * while a settings page is open: read on mount, after every save (`refresh`,
 * a cache read), after a passing test (`recheck`, which reads the service's
 * list), and whenever the daily pass finishes.
 */
export function useModelChecks() {
  const [checks, setChecks] = useState<Record<string, ModelCheck>>({});

  const apply = useCallback((list: ModelCheck[]) => {
    setChecks(Object.fromEntries(list.map((check) => [check.profileId, check])));
  }, []);

  const refresh = useCallback(async () => {
    try {
      apply(await loadModelChecks());
    } catch (error) {
      console.warn("Failed to read model checks:", error);
    }
  }, [apply]);

  useEffect(() => {
    void refresh();
    const onChanged = (event: Event) => apply((event as CustomEvent<ModelCheck[]>).detail ?? []);
    window.addEventListener(MODEL_CHECKS_CHANGED, onChanged);
    return () => window.removeEventListener(MODEL_CHECKS_CHANGED, onChanged);
  }, [apply, refresh]);

  /** Read one service's list now. A list that cannot be read changes nothing. */
  const recheck = useCallback(async (profileId: string): Promise<ModelCheck | null> => {
    try {
      const check = await checkModel(profileId);
      setChecks((current) => {
        const next = { ...current };
        if (check) next[profileId] = check;
        else delete next[profileId];
        return next;
      });
      return check;
    } catch (error) {
      console.warn("Model check failed:", error);
      return null;
    }
  }, []);

  return { checks, refresh, recheck };
}

/** First pass a couple of minutes after launch, out of the startup rush. */
const FIRST_PASS_MS = 2 * 60 * 1000;
/** The backend re-reads only lists a day old, so a pass this often is cheap. */
const PASS_INTERVAL_MS = 6 * 60 * 60 * 1000;

/**
 * The daily model-list check, run by one window. Lists are free to read and
 * the backend skips every service checked in the last day, so the cost is a
 * handful of small requests a day, and none for a service without a key.
 */
export function useDailyModelCheck(active: boolean) {
  useEffect(() => {
    if (!active) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    const pass = () => {
      const next = () => {
        if (!stopped) timer = setTimeout(pass, PASS_INTERVAL_MS);
      };
      if (typeof navigator !== "undefined" && navigator.onLine === false) {
        next();
        return;
      }
      checkModelsDue()
        .catch((error) => console.warn("Daily model check failed:", error))
        .finally(next);
    };
    timer = setTimeout(pass, FIRST_PASS_MS);
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [active]);
}
