import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import Button from "../ui/Button";
import Select from "../ui/Select";
import { SettingsNotice } from "./SettingsRow";
import { retirementDateLabel, type ModelNotice } from "../../utils/modelCheck";

/** `text` with each model name kept on one line: `claude-sonnet-5-5` must not break at a hyphen. */
function keepNamesWhole(text: string, names: string[]): ReactNode[] {
  let parts: ReactNode[] = [text];
  names.filter(Boolean).forEach((name, nameIndex) => {
    parts = parts.flatMap((part, partIndex): ReactNode[] => (
      typeof part !== "string"
        ? [part]
        : part.split(name).flatMap((piece, index, pieces): ReactNode[] => (
          index < pieces.length - 1
            ? [piece, <span key={`${nameIndex}-${partIndex}-${index}`} className="whitespace-nowrap">{name}</span>]
            : [piece]
        ))
    ));
  });
  return parts;
}

/**
 * The line a service's card carries when its model is gone, going, or renamed
 * (`modelNoticeFor` in `utils/modelCheck.ts` decides which). One sentence and
 * one way to act on it: a button for the named replacement, or the service's
 * own list with the suggestion first. Picking saves through the card's usual
 * path; nothing is switched without the reader.
 */
export default function ModelCheckNotice({
  notice,
  disabled = false,
  onSwitch,
  className = "",
}: {
  notice: ModelNotice;
  disabled?: boolean;
  onSwitch: (model: string) => void;
  className?: string;
}) {
  const { t } = useTranslation();

  if (notice.kind === "missing") {
    const options = notice.choices.map((model) => ({
      value: model,
      label: model,
      group: notice.recommended == null
        ? undefined
        : model === notice.recommended
          ? t("settings.ai.modelCheck.recommended")
          : t("settings.ai.modelGroupFetched"),
    }));
    return (
      <SettingsNotice
        tone="warn"
        // A phone has no room for the sentence and a 180px field side by side:
        // the field takes its own line under it (S3's stacked control).
        className={`flex-wrap sm:flex-nowrap ${className}`}
        action={options.length > 0 && !disabled ? (
          <Select
            // The field's own fill is the strip's tint; a lighter one keeps it a control.
            className="w-full shrink-0 sm:w-[180px] [&>button]:bg-bg-surface"
            value=""
            placeholder={t("settings.ai.modelCheck.choose")}
            options={options}
            menuMinWidth={240}
            onChange={onSwitch}
          />
        ) : undefined}
      >
        {keepNamesWhole(t("settings.ai.modelCheck.missing", { model: notice.model }), [notice.model])}
      </SettingsNotice>
    );
  }

  const text = notice.kind === "renamed" || notice.kind === "signInGone"
    ? t(`settings.ai.modelCheck.${notice.kind}`, { model: notice.model, replacement: notice.replacement })
    : t(`settings.ai.modelCheck.${notice.kind}`, {
      date: retirementDateLabel(notice.date, t),
      replacement: notice.replacement,
    });
  return (
    <SettingsNotice
      tone={notice.kind === "retired" || notice.kind === "signInGone" ? "danger" : "warn"}
      className={className}
      action={(
        <Button
          variant="secondary"
          size="sm"
          className="shrink-0"
          disabled={disabled}
          onClick={() => onSwitch(notice.replacement)}
        >
          {notice.kind === "renamed" ? t("settings.ai.modelCheck.useNewName") : t("settings.ai.modelCheck.switch")}
        </Button>
      )}
    >
      {keepNamesWhole(text, [notice.model, notice.replacement])}
    </SettingsNotice>
  );
}
