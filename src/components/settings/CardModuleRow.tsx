import type { ReactNode } from "react";
import { ArrowDown, ArrowUp, ChevronDown, ChevronRight, GripVertical, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import Select from "../ui/Select";
import Toggle from "../ui/Toggle";
import type { SortableHandleProps } from "../ui/SortableList";
import type { CardModuleConfig, LearningModuleDefinition, ModuleDensity } from "../learning-card";
import { ROW_CONTROL_WIDTH_CARD } from "./types";

interface CardModuleRowProps {
  definition: LearningModuleDefinition;
  value: CardModuleConfig;
  index: number;
  total: number;
  onChange: (value: CardModuleConfig) => void;
  onMove: (from: number, to: number) => void;
  open: boolean;
  onToggleOpen: () => void;
  onDelete?: () => void;
  unsaved?: boolean;
  editor?: ReactNode;
  dragHandle?: SortableHandleProps;
}

export default function CardModuleRow({
  definition,
  value,
  index,
  total,
  onChange,
  onMove,
  open,
  onToggleOpen,
  onDelete,
  unsaved = false,
  editor,
  dragHandle,
}: CardModuleRowProps) {
  const { t } = useTranslation();
  const label = definition.custom ? definition.labelKey : t(definition.labelKey);

  return (
    <div className="border-t border-border-light first:border-t-0">
      <div className="group flex min-h-12 items-center gap-1 py-1.5">
        {/* The only part of the row a finger may drag from. Everywhere else the
            press belongs to the scroller — see `SortableList`. */}
        <span
          {...dragHandle}
          title={t("settings.tools.reorder")}
          aria-label={t("settings.tools.reorderModule", { name: label })}
          className={`flex size-8 shrink-0 cursor-grab items-center justify-center text-text-muted active:cursor-grabbing touch:size-11 ${value.enabled ? "" : "opacity-50"}`}
        >
          <GripVertical size={14} />
        </span>
        <button
          type="button"
          aria-expanded={open}
          onClick={onToggleOpen}
          // A switched-off module is dimmed as inactive, which WCAG exempts.
          data-contrast-exempt={value.enabled ? undefined : "module switched off"}
          className={`flex min-w-0 flex-1 items-center gap-2 text-left ${value.enabled ? "" : "opacity-50"}`}
        >
          {open ? <ChevronDown size={14} className="shrink-0 text-text-muted" /> : <ChevronRight size={14} className="shrink-0 text-text-muted" />}
          <span className="min-w-0 flex-1 break-words text-caption font-medium text-text-primary">
            {label}
          </span>
          {unsaved && (
            <span
              className="size-1.5 shrink-0 rounded-full bg-accent"
              title={t("settings.tools.custom.unsaved")}
              aria-label={t("settings.tools.custom.unsaved")}
            />
          )}
        </button>
        <button
          type="button"
          disabled={index === 0}
          onClick={() => onMove(index, index - 1)}
          title={t("settings.tools.moveUp")}
          aria-label={t("settings.tools.moveModuleUp", { name: label })}
          className="flex size-7 shrink-0 items-center justify-center rounded-full text-text-muted hover:bg-bg-input disabled:opacity-25 touch:size-11"
        >
          <ArrowUp size={12} />
        </button>
        <button
          type="button"
          disabled={index === total - 1}
          onClick={() => onMove(index, index + 1)}
          title={t("settings.tools.moveDown")}
          aria-label={t("settings.tools.moveModuleDown", { name: label })}
          className="flex size-7 shrink-0 items-center justify-center rounded-full text-text-muted hover:bg-bg-input disabled:opacity-25 touch:size-11"
        >
          <ArrowDown size={12} />
        </button>
        <Toggle
          checked={value.enabled}
          label={t("settings.tools.toggleModule", { name: label })}
          onChange={(enabled) => onChange({ ...value, enabled })}
        />
        {onDelete && !unsaved && (
          <button
            type="button"
            aria-label={t("common.delete")}
            title={t("common.delete")}
            onClick={onDelete}
            // focus-visible keeps the button from being a target the keyboard
            // can reach but nobody can see. touch:opacity-100 does the same for
            // a finger, which never triggers `group-hover:` at all.
            className="flex size-7 shrink-0 items-center justify-center rounded-full text-text-muted opacity-0 transition-opacity hover:bg-danger-bg hover:text-danger-text focus-visible:opacity-100 group-hover:opacity-100 touch:size-11 touch:opacity-100"
          >
            <Trash2 size={13} />
          </button>
        )}
      </div>

      {open && (
        <div className="ml-8 space-y-2 pb-3 pl-5">
          <p className="break-words text-caption leading-[1.5] text-text-muted">{t(definition.descriptionKey)}</p>
          <div className="flex min-h-9 items-center justify-between gap-3">
            <span className="text-caption text-text-secondary">{t("settings.tools.expandedByDefault")}</span>
            <Toggle
              checked={value.defaultExpanded}
              label={t("settings.tools.toggleExpanded", { name: label })}
              onChange={(defaultExpanded) => onChange({ ...value, defaultExpanded })}
            />
          </div>
          <div className="flex min-h-9 items-center justify-between gap-3">
            <span className="text-caption text-text-secondary">{t("settings.tools.moduleDensity")}</span>
            <Select
              className={ROW_CONTROL_WIDTH_CARD}
              value={value.density}
              onChange={(density) => onChange({ ...value, density: density as ModuleDensity })}
              options={[
                { value: "inherit", label: t("settings.tools.density.inherit") },
                { value: "compact", label: t("settings.tools.density.compact") },
                { value: "standard", label: t("settings.tools.density.standard") },
                { value: "detailed", label: t("settings.tools.density.detailed") },
              ]}
            />
          </div>
          {editor}
        </div>
      )}
    </div>
  );
}
