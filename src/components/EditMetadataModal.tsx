import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { open } from "@tauri-apps/plugin-dialog";
import { convertFileSrc } from "@tauri-apps/api/core";
import { ImagePlus } from "./icons.ts";
import Button from "./ui/Button";
import Dialog from "./ui/Dialog";
import Input from "./ui/Input";
import { coverImagePreview, updateBookCover, updateBookMetadata } from "../hooks/useBooks";
import { pickedFilePath } from "../utils/picked-file";
import { COVER_IMAGE_EXTENSIONS, needsConvertedPreview } from "../utils/cover-image";
import Spinner from "./ui/Spinner";

interface EditMetadataModalProps {
  bookId: string;
  currentTitle: string;
  currentAuthor: string;
  currentCover?: string | null;
  onClose: () => void;
  onSaved: () => void;
}

export default function EditMetadataModal({
  bookId,
  currentTitle,
  currentAuthor,
  currentCover,
  onClose,
  onSaved,
}: EditMetadataModalProps) {
  const { t } = useTranslation();
  const [title, setTitle] = useState(currentTitle);
  const [author, setAuthor] = useState(currentAuthor);
  const [saving, setSaving] = useState(false);
  const [coverPath, setCoverPath] = useState<string | null>(null);
  const [coverPreview, setCoverPreview] = useState<string | null>(currentCover ?? null);
  const [error, setError] = useState<string | null>(null);

  const trimmedTitle = title.trim();
  const unchanged =
    trimmedTitle === currentTitle && author.trim() === currentAuthor && !coverPath;
  const canSave = trimmedTitle.length > 0 && !unchanged && !saving;

  const titleRef = useRef<HTMLInputElement>(null);

  const handleSave = async () => {
    if (!canSave) return;
    setSaving(true);
    setError(null);
    try {
      if (trimmedTitle !== currentTitle || author.trim() !== currentAuthor) {
        await updateBookMetadata(bookId, trimmedTitle, author.trim());
      }
      if (coverPath) await updateBookCover(bookId, coverPath);
      onSaved();
    } catch (err) {
      console.error("Failed to update metadata:", err);
      setError(t("editInfo.saveFailed"));
    } finally {
      setSaving(false);
    }
  };

  const chooseCover = async () => {
    const selected = await open({
      multiple: false,
      directory: false,
      filters: [{ name: t("editInfo.cover"), extensions: COVER_IMAGE_EXTENSIONS }],
    });
    if (!selected || Array.isArray(selected)) return;
    const path = pickedFilePath(selected);
    setError(null);
    if (!needsConvertedPreview(path)) {
      setCoverPath(path);
      setCoverPreview(convertFileSrc(path));
      return;
    }
    try {
      setCoverPreview(URL.createObjectURL(new Blob([await coverImagePreview(path)])));
      setCoverPath(path);
    } catch (err) {
      console.error("Failed to preview cover:", err);
      setError(t("editInfo.saveFailed"));
    }
  };

  return (
    <Dialog
      size="md"
      title={t("editInfo.title")}
      onClose={onClose}
      dirty={!unchanged}
      dismissible={!saving}
      initialFocus={titleRef}
      onSubmit={(event) => {
        event.preventDefault();
        void handleSave();
      }}
      footer={(
        <>
          <Button type="button" variant="secondary" size="sm" onClick={onClose}>
            {t("editInfo.cancel")}
          </Button>
          <Button type="submit" variant="primary" size="sm" disabled={!canSave}>
            {saving && <Spinner size="md" />}
            {t("editInfo.save")}
          </Button>
        </>
      )}
    >
        <div className="flex flex-col gap-4">
          <div className="flex items-center gap-4">
            <div className="flex h-[132px] w-[92px] shrink-0 items-center justify-center overflow-hidden rounded-md border border-border bg-bg-muted">
              {coverPreview ? (
                <img src={coverPreview} alt="" className="h-full w-full object-cover" />
              ) : (
                <ImagePlus size={24} className="text-text-muted" />
              )}
            </div>
            <div className="min-w-0">
              <p className="mb-2 text-body font-medium text-text-secondary">{t("editInfo.cover")}</p>
              <Button type="button" variant="secondary" size="sm" onClick={() => { void chooseCover(); }}>
                <ImagePlus size={14} />
                {t("editInfo.changeCover")}
              </Button>
              <p className="mt-2 text-caption leading-4 text-text-muted">{t("editInfo.coverHint")}</p>
            </div>
          </div>
          <div>
            <label className="block text-body font-medium text-text-secondary mb-1.5">
              {t("editInfo.bookTitle")}
            </label>
            <Input
              ref={titleRef}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
          </div>
          <div>
            <label className="block text-body font-medium text-text-secondary mb-1.5">
              {t("editInfo.bookAuthor")}
            </label>
            <Input
              value={author}
              onChange={(e) => setAuthor(e.target.value)}
            />
          </div>
        </div>

        {error && <p role="alert" className="mt-3 text-caption text-danger-text">{error}</p>}
    </Dialog>
  );
}
