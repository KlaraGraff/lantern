import { useTranslation } from "react-i18next";
import BookSourcesSettings from "./BookSourcesSettings";
import LibrarySyncSettings from "./LibrarySyncSettings";
import CloudDriveSyncSettings from "./CloudDriveSyncSettings";
import LibraryBackupSection from "./LibraryBackupSection";
import TransferSection from "./TransferSection";
import { platform } from "../../services/platform";
import type { SettingsProps } from "./types";

/**
 * 书库与同步 — two blocks that used to be two sibling sections: where books
 * come from, and how the library moves between this device and the others
 * signed into the same iCloud account or the same cloud drive (坚果云 or
 * another WebDAV server). Each channel this platform offers has its own
 * switch (macOS and iOS: both; Windows: the drive); 书籍来源 stays visible
 * either way.
 */
export default function LibrarySettings(props: SettingsProps) {
  const { t } = useTranslation();

  return (
    <div>
      <h3 className="mb-1 text-callout font-semibold text-text-primary">{t("settings.library.sourcesGroupHeader")}</h3>
      <BookSourcesSettings {...props} />

      {/* One switch per channel this platform offers. On an Apple device
          both show under one heading, iCloud first; Windows has the cloud
          drive alone (docs/impls/sync-channel-switches.md). */}
      {platform.syncChannels.length > 0 && (
        <h3 className="mt-8 mb-1 text-callout font-semibold text-text-primary">
          {t(platform.syncChannels.includes("icloud") ? "settings.library.syncGroupHeader" : "settings.library.cloudSyncGroupHeader")}
        </h3>
      )}
      {platform.syncChannels.includes("icloud") && <LibrarySyncSettings {...props} />}
      {platform.syncChannels.includes("webdav") && (
        <div className={platform.syncChannels.length > 1 ? "mt-6" : undefined}>
          <CloudDriveSyncSettings switchRow={platform.syncChannels.length > 1} />
        </div>
      )}

      {/* Export / import: merges between devices that share no sync. Desktop
          for now, like backup, since it saves and opens files with the native
          dialogs; the phone gets the share sheet with the Android work. */}
      {platform.hasFileReveal && (
        <>
          <div className="mt-8 mb-2 text-caption font-medium uppercase tracking-[0.5px] text-text-muted">
            {t("settings.library.transferGroupHeader")}
          </div>
          <div className="settings-divider h-px bg-border-light" />
          <TransferSection />
        </>
      )}

      {/* A one-way copy to a folder the user picks. Desktop only (Windows
          included, which has no folder sync): it needs a native folder
          chooser and a folder the user owns. */}
      {platform.hasFileReveal && (
        <>
          <h3 className="mt-8 mb-1 text-callout font-semibold text-text-primary">{t("settings.library.backupGroupHeader")}</h3>
          <LibraryBackupSection />
        </>
      )}
    </div>
  );
}
