import { useTranslation } from "react-i18next";
import { Check } from "../icons.ts";
import { DISCUSSION_TURN, estimateYuan, formatYuan, knownModel } from "./ai-prices";

interface ModelPickListProps {
  /** The models to offer, in the order to show them. */
  models: string[];
  picked: ReadonlySet<string>;
  /** Models this service already has; shown ticked and greyed. */
  already?: ReadonlySet<string>;
  onToggle: (id: string) => void;
}

/**
 * The models a service offers, ticked to add (添加模型 and onboarding step 3).
 * A model Lantern can price says what 100 discussions cost at its list price;
 * one it cannot says nothing.
 */
export default function ModelPickList({ models, picked, already, onToggle }: ModelPickListProps) {
  const { t } = useTranslation();
  return (
    <ul className="max-h-[248px] overflow-y-auto rounded-field bg-bg-muted p-1 touch:max-h-none" data-model-pick-list="">
      {models.map((id) => {
        const added = already?.has(id) ?? false;
        const on = added || picked.has(id);
        const known = knownModel(id);
        const yuan = estimateYuan(id, DISCUSSION_TURN, 100);
        const note = added ? t("settings.models.alreadyAdded") : yuan != null ? t("settings.models.priceShort", { yuan: formatYuan(yuan) }) : "";
        return (
          <li key={id}>
            <button
              type="button"
              aria-pressed={on}
              disabled={added}
              onClick={() => onToggle(id)}
              className={`flex min-h-10 w-full items-center gap-2.5 rounded-item px-2.5 py-1.5 text-left transition-colors touch:min-h-12 ${
                added ? "cursor-default" : picked.has(id) ? "cursor-pointer bg-accent-bg" : "cursor-pointer hover:bg-bg-input"
              }`}
            >
              <Check
                size={14}
                strokeWidth={2.4}
                className={`shrink-0 ${added ? "text-text-muted" : "text-accent-text"} ${on ? "" : "opacity-0"}`}
                aria-hidden="true"
              />
              <span className="flex min-w-0 flex-1 flex-col sm:flex-row sm:items-baseline sm:gap-2">
                <span className={`truncate text-body ${added ? "text-text-muted" : on ? "font-medium text-accent-text" : "text-text-primary"}`}>
                  {known ? known.name : id}
                </span>
                {known && <span className="hidden truncate text-caption text-text-muted sm:inline">{id}</span>}
                {/* On a phone the price goes under the name, so the name is never cut short. */}
                {note && <span className="truncate text-caption text-text-muted sm:hidden">{note}</span>}
              </span>
              {note && <span className="hidden shrink-0 text-caption text-text-muted sm:inline">{note}</span>}
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/** Models Lantern can price first, cheapest first; then the rest as the service listed them. */
export function sortForPicking(ids: string[]): string[] {
  const priced = ids.filter((id) => knownModel(id)).sort((left, right) =>
    (estimateYuan(left, DISCUSSION_TURN, 1) ?? 0) - (estimateYuan(right, DISCUSSION_TURN, 1) ?? 0));
  const rest = ids.filter((id) => !knownModel(id));
  return [...priced, ...rest];
}
