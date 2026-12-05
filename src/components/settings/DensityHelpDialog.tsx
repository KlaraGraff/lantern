import { useState } from "react";
import { useTranslation } from "react-i18next";
import Dialog from "../ui/Dialog";
import Segmented from "../ui/Segmented";
import { useIsNarrow } from "../../hooks/useIsNarrow";
import type { LearningCardKind, LearningModuleId } from "../learning-card";

const DENSITIES = ["compact", "standard", "detailed"] as const;

interface DensityHelpDialogProps {
  initialKind: LearningCardKind;
  onClose: () => void;
}

const rows: Record<LearningCardKind, LearningModuleId[]> = {
  word: ["word_info", "context_meaning", "common_senses", "morphology", "grammar_role"],
  phrase: ["context_meaning", "common_senses", "collocations", "grammar_analysis", "idioms"],
  passage: ["context_meaning", "grammar_analysis", "key_terms", "idioms", "references", "tone"],
};

export default function DensityHelpDialog({ initialKind, onClose }: DensityHelpDialogProps) {
  const { t } = useTranslation();
  const [kind, setKind] = useState(initialKind);
  const narrow = useIsNarrow();

  return (
    <Dialog
      size="lg"
      onClose={onClose}
      title={t("settings.tools.densityHelp.title")}
      description={t("settings.tools.densityHelp.subtitle")}
    >
        <div className="pb-3">
          <Segmented
            label={t("settings.tools.cardKindLabel")}
            value={kind}
            onChange={setKind}
            options={(["word", "phrase", "passage"] as LearningCardKind[]).map((item) => ({
              value: item,
              label: t(`settings.tools.cardKind.${item}`),
            }))}
          />
        </div>

        {/* Four columns need 680px, so on a phone the table scrolls sideways —
            and the module column, the one thing that says which row you are
            reading, scrolls away with it. Stacked, each module keeps its name
            over its own three densities and nothing moves horizontally. */}
        {narrow ? (
          <div>
            {rows[kind].map((moduleId) => (
              <section key={moduleId} className="border-b border-border-light py-3 last:border-b-0">
                <h3 className="text-caption font-semibold text-text-primary">
                  {t(`settings.tools.modules.${moduleId}`)}
                </h3>
                <dl className="mt-1.5 flex flex-col gap-1.5">
                  {DENSITIES.map((density) => (
                    <div key={density} className="flex gap-2">
                      <dt className="w-14 shrink-0 text-caption font-medium text-text-muted">
                        {t(`settings.tools.density.${density}`)}
                      </dt>
                      <dd className="min-w-0 flex-1 text-caption leading-[1.5] text-text-secondary">
                        {t(`settings.tools.densityHelp.examples.${moduleId}.${density}`)}
                      </dd>
                    </div>
                  ))}
                </dl>
              </section>
            ))}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[680px] table-fixed border-collapse text-left">
              <thead>
                <tr className="border-b border-border">
                  <th scope="col" className="w-[18%] px-2 py-2 text-caption font-semibold text-text-muted">{t("settings.tools.densityHelp.module")}</th>
                  {DENSITIES.map((density) => (
                    <th key={density} scope="col" className="px-2 py-2 text-caption font-semibold text-text-muted">
                      {t(`settings.tools.density.${density}`)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows[kind].map((moduleId) => (
                  <tr key={moduleId} className="border-b border-border-light align-top last:border-b-0">
                    <th scope="row" className="break-words px-2 py-3 text-caption font-semibold text-text-primary">
                      {t(`settings.tools.modules.${moduleId}`)}
                    </th>
                    {DENSITIES.map((density) => (
                      <td key={density} className="break-words px-2 py-3 text-caption leading-[1.5] text-text-secondary">
                        {t(`settings.tools.densityHelp.examples.${moduleId}.${density}`)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
    </Dialog>
  );
}
