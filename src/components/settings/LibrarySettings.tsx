import { useTranslation } from "react-i18next";
import BookSourcesSettings from "./BookSourcesSettings";
import LibrarySyncSettings from "./LibrarySyncSettings";
import LibraryBackupSection from "./LibraryBackupSection";
import TransferSection from "./TransferSection";
import { platform } from "../../services/platform";
import type { SettingsProps } from "./types";

/**
 * 书库与同步 — two blocks that used to be two sibling sections: where books
 * come from, and how the library moves between this device and the others
 * signed into the same iCloud account. `LibrarySyncSettings` still gates
 * itself off entirely on a platform with no shared-folder sync (Windows) —
 * that gate used to live in `SettingsModal`'s `isSectionAvailable`, keyed
 * off a whole section; now it hides only its own block, and 书籍来源, which
 * has no such dependency, stays visible either way.
 */
export default function LibrarySettings(props: SettingsProps) {
  const { t } = useTranslation();

  return (
    <div>
      <div className="mb-2 text-caption font-medium uppercase tracking-[0.5px] text-text-muted">
        {t("settings.library.sourcesGroupHeader")}
      </div>
      <div className="settings-divider h-px bg-border-light" />
      <BookSourcesSettings {...props} />

      {platform.hasFolderSync && (
        <>
          <div className="mt-8 mb-2 text-caption font-medium uppercase tracking-[0.5px] text-text-muted">
            {t("settings.library.syncGroupHeader")}
          </div>
          <div className="settings-divider h-px bg-border-light" />
          <LibrarySyncSettings {...props} />
        </>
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
          <div className="mt-8 mb-2 text-caption font-medium uppercase tracking-[0.5px] text-text-muted">
            {t("settings.library.backupGroupHeader")}
          </div>
          <div className="settings-divider h-px bg-border-light" />
          <LibraryBackupSection />
        </>
      )}
    </div>
  );
}
