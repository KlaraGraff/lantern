import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  GripVertical,
  Plus,
  RotateCcw,
  Trash2,
} from "../icons.ts";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { createUuid } from "../../utils/randomUuid";
import Button from "../ui/Button";
import Toggle from "../ui/Toggle";
import SortableList, { type SortableHandleProps } from "../ui/SortableList";
import {
  MENU_ACTION_DEFINITIONS,
  MAX_CUSTOM_MENU_ACTIONS,
  removeMenuAction,
  reorderArray,
  restoreDefaultMenuActions,
  type BuiltInSelectionMenuActionId,
  type SelectionMenuActionId,
  type SelectionMenuItemConfig,
  type SelectionMenuKind,
  type CustomLearningDefinition,
  type CustomLearningId,
} from "../learning-card";
import ConfirmDialog from "./ConfirmDialog";
import { presetDeleteConfirm, type PresetDeleteConfirmation } from "./presetDeletion";
import CustomActionEditor, {
  type CustomImportSource,
  type UnsavedEditorController,
} from "./CustomActionEditor";

interface SelectionMenuSettingsProps {
  kind: SelectionMenuKind;
  value: SelectionMenuItemConfig[];
  removed: BuiltInSelectionMenuActionId[];
  onChange: (value: SelectionMenuItemConfig[], removed?: BuiltInSelectionMenuActionId[]) => void;
  onTouched?: (id: string) => void;
  importSources: CustomImportSource[];
  onTest: (text: string, draft: CustomLearningDefinition, id: CustomLearningId) => void;
  requestNavigation: (action: () => void) => void;
  onEditorGuardChange: (controller: UnsavedEditorController | null) => void;
}

interface NewActionDraft {
  item: SelectionMenuItemConfig;
  definition: CustomLearningDefinition;
}

export default function SelectionMenuSettings({
  kind,
  value,
  removed,
  onChange,
  onTouched,
  importSources,
  onTest,
  requestNavigation,
  onEditorGuardChange,
}: SelectionMenuSettingsProps) {
  const { t } = useTranslation();
  const [openId, setOpenId] = useState<string | null>(null);
  const [newAction, setNewAction] = useState<NewActionDraft | null>(null);
  const [pendingDelete, setPendingDelete] = useState<
    { id: SelectionMenuActionId; confirmation: PresetDeleteConfirmation } | null
  >(null);
  const definitions = new Map(MENU_ACTION_DEFINITIONS[kind].map((item) => [item.id, item]));
  const deleteAction = (id: SelectionMenuActionId) => {
    setPendingDelete(null);
    if (openId === id) setOpenId(null);
    const next = removeMenuAction(value, removed, id);
    onChange(next.items, next.removed);
  };
  const requestDelete = (id: SelectionMenuActionId, label: string) => {
    const confirmation = presetDeleteConfirm(
      id.startsWith("custom_") ? "custom" : "builtin",
      value.length <= 1,
      "menu",
      label,
    );
    if (!confirmation) {
      deleteAction(id);
      return;
    }
    setPendingDelete({ id, confirmation });
  };
  const restoreDefaults = () => {
    const next = restoreDefaultMenuActions(kind, value);
    onChange(next.items, next.removed);
  };
  const move = (from: number, to: number) => {
    const next = reorderArray(value, from, to);
    if (next !== value) onChange(next);
    if (next !== value && value[from]) onTouched?.(value[from].id);
  };
  const toggleOpen = (id: string) => {
    const nextId = openId === id ? null : id;
    requestNavigation(() => {
      if (newAction && openId === newAction.item.id && nextId !== newAction.item.id) {
        setNewAction(null);
      }
      setOpenId(nextId);
    });
  };

  const renderAction = (
    item: SelectionMenuItemConfig,
    index: number,
    draftDefinition?: CustomLearningDefinition,
    dragHandle?: SortableHandleProps,
  ) => {
    const isDraft = Boolean(draftDefinition);
    const custom = draftDefinition ?? (item.id.startsWith("custom_") && item.name && item.prompt ? {
      name: item.name,
      prompt: item.prompt,
      sourceRef: item.sourceRef,
      follow: item.follow,
      dirtySinceImport: item.dirtySinceImport,
      createdAt: item.createdAt ?? 0,
      updatedAt: item.updatedAt ?? item.createdAt ?? 0,
    } satisfies CustomLearningDefinition : null);
    const definition = definitions.get(item.id);
    if (!definition && !custom) return null;
    const label = isDraft
      ? t("settings.tools.custom.newAction")
      : custom?.name ?? t(definition!.labelKey);
    // The unsaved draft is rendered after the list but is not in `value`, and
    // the arrows only reorder `value` — counting it here left the last saved
    // row's down arrow enabled and inert.
    const total = value.length;
    return (
      <div className="border-t border-border-light first:border-t-0">
        <div className="group flex min-h-12 items-center gap-1 py-1">
          {/* The only part of the row a finger may drag from — see `SortableList`. */}
          <span
            {...dragHandle}
            title={t("settings.tools.reorder")}
            aria-label={t("settings.tools.reorderMenuAction", { name: label })}
            className={`flex size-8 shrink-0 cursor-grab items-center justify-center text-text-muted active:cursor-grabbing touch:size-11 ${item.enabled ? "" : "opacity-50"}`}
          >
            <GripVertical size={14} />
          </span>
          {custom && (
            <button
              type="button"
              aria-expanded={openId === item.id}
              onClick={() => toggleOpen(item.id)}
              className={`flex size-7 items-center justify-center rounded-full text-text-muted hover:bg-bg-input touch:size-11 ${item.enabled ? "" : "opacity-50"}`}
            >
              {openId === item.id ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            </button>
          )}
          <span
            // A switched-off entry is dimmed as inactive, which WCAG exempts.
            data-contrast-exempt={item.enabled ? undefined : "entry switched off"}
            className={`min-w-0 flex-1 break-words text-caption font-medium text-text-primary ${item.enabled ? "" : "opacity-50"}`}
          >
            {label}
          </span>
          {isDraft && (
            <span
              className="size-1.5 shrink-0 rounded-full bg-accent"
              title={t("settings.tools.custom.unsaved")}
              aria-label={t("settings.tools.custom.unsaved")}
            />
          )}
          <button
            type="button"
            disabled={isDraft || index === 0}
            onClick={() => move(index, index - 1)}
            title={t("settings.tools.moveUp")}
            aria-label={t("settings.tools.moveMenuActionUp", { name: label })}
            className="flex size-7 items-center justify-center rounded-full text-text-muted hover:bg-bg-input disabled:opacity-25 touch:size-11"
          >
            <ArrowUp size={12} />
          </button>
          <button
            type="button"
            disabled={isDraft || index === total - 1}
            onClick={() => move(index, index + 1)}
            title={t("settings.tools.moveDown")}
            aria-label={t("settings.tools.moveMenuActionDown", { name: label })}
            className="flex size-7 items-center justify-center rounded-full text-text-muted hover:bg-bg-input disabled:opacity-25 touch:size-11"
          >
            <ArrowDown size={12} />
          </button>
          <Toggle
            checked={item.enabled}
            label={t("settings.tools.toggleMenuAction", { name: label })}
            onChange={(enabled) => {
              if (isDraft) {
                setNewAction((current) => current ? { ...current, item: { ...current.item, enabled } } : current);
              } else {
                onChange(value.map((current, itemIndex) => itemIndex === index ? { ...current, enabled } : current));
                onTouched?.(item.id);
              }
            }}
          />
          {!isDraft && (
            <button
              type="button"
              aria-label={t("common.delete")}
              title={t("common.delete")}
              onClick={() => requestDelete(item.id, label)}
              // focus-visible keeps the button from being a target the keyboard
              // can reach but nobody can see. touch:opacity-100 does the same for
              // a finger, which never triggers `group-hover:` at all.
              className="flex size-7 shrink-0 items-center justify-center rounded-full text-text-muted opacity-0 transition-opacity hover:bg-danger-bg hover:text-danger-text focus-visible:opacity-100 group-hover:opacity-100 touch:size-11 touch:opacity-100"
            >
              <Trash2 size={14} />
            </button>
          )}
        </div>
        {custom && openId === item.id && (
          <div className="pb-3 pl-9">
            <CustomActionEditor
              value={custom}
              importSources={importSources}
              testPlaceholder={kind === "word" ? "serendipity" : kind === "phrase" ? "by and large" : "New ideas often emerge where established fields meet."}
              namePlaceholder={isDraft ? t("settings.tools.custom.namePlaceholder") : undefined}
              promptPlaceholder={isDraft ? t("settings.tools.custom.promptPlaceholder") : undefined}
              onSave={(saved) => {
                if (isDraft) {
                  onChange([...value, {
                    ...item,
                    ...saved,
                  }]);
                  setNewAction(null);
                  onTouched?.(item.id);
                } else {
                  onChange(value.map((current) => current.id === item.id ? { ...current, ...saved } : current));
                }
              }}
              deleteSurface="menu"
              deleteIsLast={value.length <= 1}
              onDelete={() => {
                if (isDraft) {
                  setNewAction(null);
                  setOpenId(null);
                } else {
                  deleteAction(item.id);
                }
              }}
              onDiscard={isDraft ? () => {
                setNewAction(null);
                setOpenId(null);
              } : undefined}
              onTest={(text, saved) => onTest(text, saved, item.id as CustomLearningId)}
              onGuardChange={onEditorGuardChange}
            />
          </div>
        )}
      </div>
    );
  };

  return (
    <section className="settings-group min-w-0">
      <div className="settings-group-label">
        <h4>{t(`settings.tools.menu.${kind}`)}</h4>
      </div>
      <div className="settings-row !px-1.5 !py-0">
      {value.length === 0 && !newAction ? (
        // A collapsed SortableList would read as two stacked borders; the empty
        // state has to look like a row that is deliberately not there.
        <p className="flex min-h-12 items-center px-1.5 py-2 text-caption leading-[1.5] text-text-muted">
          {t("settings.presets.emptyMenu")}
        </p>
      ) : (
        <SortableList
          items={value}
          getId={(item) => item.id}
          onReorder={(items) => {
            const moved = items.find((item, index) => value[index]?.id !== item.id);
            onChange(items);
            if (moved) onTouched?.(moved.id);
          }}
          renderItem={(item, index, { handleProps }) => renderAction(item, index, undefined, handleProps)}
        />
      )}
      {newAction && renderAction(newAction.item, value.length, newAction.definition)}
      </div>
      <p className="settings-footnote">{t("settings.tools.menu.hint")}</p>
      <div className="mt-2 flex items-center justify-between gap-2">
        {!newAction && value.filter((item) => item.id.startsWith("custom_")).length < MAX_CUSTOM_MENU_ACTIONS ? (
          <button
            type="button"
            onClick={() => {
              const id = `custom_${createUuid().replace(/-/g, "")}` as CustomLearningId;
              const timestamp = Date.now();
              requestNavigation(() => {
                setNewAction({
                  item: { id, enabled: true, createdAt: timestamp, updatedAt: timestamp },
                  definition: { name: "", prompt: "", createdAt: timestamp, updatedAt: timestamp },
                });
                setOpenId(id);
              });
            }}
            className="flex h-8 items-center gap-1.5 rounded-full px-2 text-caption font-medium text-accent-text hover:bg-accent-bg touch:h-11"
          ><Plus size={14} />{t("settings.tools.custom.addAction")}</button>
        ) : <span />}
        <Button
          variant="secondary"
          size="sm"
          onClick={restoreDefaults}
          title={t("settings.presets.restoreHint")}
        >
          <RotateCcw size={14} />
          {t("settings.presets.restore")}
        </Button>
      </div>
      {pendingDelete && (
        <ConfirmDialog
          title={t(pendingDelete.confirmation.titleKey, { name: pendingDelete.confirmation.nameParam })}
          description={pendingDelete.confirmation.descriptionKeys.map((key) => t(key)).join(" ")}
          primaryLabel={t("common.delete")}
          danger
          onPrimary={() => deleteAction(pendingDelete.id)}
          secondaryLabel={t("common.cancel")}
          onSecondary={() => setPendingDelete(null)}
        />
      )}
    </section>
  );
}
