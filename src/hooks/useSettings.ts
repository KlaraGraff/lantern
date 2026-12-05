import { useState, useEffect, useCallback, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  applySettingsChange,
  listenForSettingsChanged,
  notifySettingsChanged,
} from "../components/settings-events.ts";

export function useSettings() {
  const [settings, setSettings] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const writesRef = useRef<Promise<void>>(Promise.resolve());
  const enqueue = useCallback((write: () => Promise<void>) => {
    const result = writesRef.current.catch(() => {}).then(write);
    writesRef.current = result;
    return result;
  }, []);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const result = await getAllSettings();
      setSettings(result);
    } catch (err) {
      console.error("Failed to load settings:", err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    listenForSettingsChanged((values) => {
      if (!disposed) setSettings((current) => applySettingsChange(current, values));
    }).then((stop) => {
      if (disposed) stop();
      else unlisten = stop;
    }).catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  const saveBulk = useCallback((newSettings: Record<string, string>) => enqueue(async () => {
    sharedRead = null;
    await invoke("set_settings_bulk", { settings: newSettings });
    setSettings((prev) => ({ ...prev, ...newSettings }));
    await notifySettingsChanged(newSettings).catch(() => {});
  }), [enqueue]);

  const save = useCallback((key: string, value: string) => enqueue(async () => {
    sharedRead = null;
    await invoke("set_setting", { key, value });
    setSettings((prev) => ({ ...prev, [key]: value }));
    await notifySettingsChanged({ [key]: value }).catch(() => {});
  }), [enqueue]);

  return { settings, loading, refresh, saveBulk, save };
}

let sharedRead: Promise<Record<string, string>> | null = null;
let watchingBroadcasts = false;

/**
 * Every global setting. Callers that ask while a read is already on its way
 * share that read: much of a window mounts at once and each part wants the
 * settings (six reads at startup, three when a book opens), and they all got
 * the same answer. Nothing is kept once the read lands — the next call reads
 * again — and a write through `useSettings` or a settings-changed broadcast
 * (any window) drops a read in flight, so a caller never joins a read that
 * started before a change it could know about.
 */
export function getAllSettings(): Promise<Record<string, string>> {
  if (!watchingBroadcasts) {
    watchingBroadcasts = true;
    listenForSettingsChanged(() => { sharedRead = null; }).catch(() => { watchingBroadcasts = false; });
  }
  if (sharedRead) return sharedRead;
  const read = invoke<Record<string, string>>("get_all_settings");
  sharedRead = read;
  const release = () => { if (sharedRead === read) sharedRead = null; };
  read.then(release, release);
  return read;
}

/**
 * Write global settings from outside a component (startup, a one-time
 * default): the same write and change broadcast as `useSettings().saveBulk`,
 * so every open screen sees the new values.
 */
export async function saveSettingsBulk(values: Record<string, string>): Promise<void> {
  sharedRead = null;
  await invoke("set_settings_bulk", { settings: values });
  await notifySettingsChanged(values).catch(() => {});
}

/** One global setting, `null` when unset — answered from `getAllSettings`, so it shares that read. */
export async function getSetting(key: string): Promise<string | null> {
  const settings = await getAllSettings();
  return Object.prototype.hasOwnProperty.call(settings, key) ? settings[key] : null;
}

export async function getBookSettings(bookId: string): Promise<Record<string, string>> {
  return invoke<Record<string, string>>("get_book_settings", { bookId });
}
