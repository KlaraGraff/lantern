import { useTranslation } from "react-i18next";
import BookSourcesSettings from "./BookSourcesSettings";
import LibrarySyncSettings from "./LibrarySyncSettings";
import LibraryBackupSection from "./LibraryBackupSection";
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
      <h3 className="mb-1 text-callout font-semibold text-text-primary">{t("settings.library.sourcesGroupHeader")}</h3>
      <BookSourcesSettings {...props} />

      {platform.syncMethod === "icloud" && (
        <>
          <h3 className="mt-8 mb-1 text-callout font-semibold text-text-primary">{t("settings.library.syncGroupHeader")}</h3>
          <LibrarySyncSettings {...props} />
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
