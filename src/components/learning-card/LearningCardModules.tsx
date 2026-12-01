import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { useTranslation } from "react-i18next";
import AiMarkdown, { AlertStrip } from "../ai-markdown/AiMarkdown";
import { leadingAlertTag } from "../ai-markdown/plugins";
import { getEffectiveDensity, MODULE_DEFINITIONS } from "./config";
import { isRedundantHeading } from "./heading";
import type {
  CardKindConfig,
  CardModuleConfig,
  ContentDensity,
  LearningContentItem,
  LearningModuleContent,
  LearningModuleId,
} from "./types";

interface LearningCardModulesProps {
  card: CardKindConfig;
  kind: "word" | "phrase" | "passage";
  content: Partial<Record<LearningModuleId, LearningModuleContent>>;
  loading?: boolean;
  highlightedModuleId?: string | null;
  animateChanges?: boolean;
}

interface RenderedModule {
  config: CardModuleConfig;
  labelKey: string;
  content?: LearningModuleContent;
  visible: boolean;
  animateEntrance: boolean;
}

function hasContent(content: LearningModuleContent | undefined) {
  return Boolean(
    content?.heading
    || content?.summary
    || content?.quote
    || content?.meta?.length
    || content?.details?.length
    || content?.items?.length,
  );
}

function Item({
  item,
  density,
  exampleCount,
}: {
  item: LearningContentItem;
  density: ContentDensity;
  exampleCount: number;
}) {
  return (
    <li className="break-words">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <AiMarkdown size="compact" inline className="text-caption font-semibold text-text-primary">
          {item.title}
        </AiMarkdown>
        {item.meta && density !== "compact" && (
          <span className="text-caption text-text-muted">{item.meta.join(" · ")}</span>
        )}
      </div>
      {item.text && (
        <AiMarkdown size="compact" inline className="mt-0.5 text-caption text-text-secondary">
          {item.text}
        </AiMarkdown>
      )}
      {density !== "compact" && item.examples?.slice(0, exampleCount).map((example, index) => (
        <div key={`${example.source}:${index}`} className="mt-1 border-l-2 border-border pl-2 text-caption leading-[1.5]">
          <p className="text-text-secondary">{example.source}</p>
          {example.target && <p className="text-text-muted">{example.target}</p>}
        </div>
      ))}
    </li>
  );
}

/**
 * Details entries with a leading `[!warning]`-style tag break out of the
 * bullet list as alert strips; the rest stay ordinary bullets. Rendered as a
 * sequence so a strip is never nested inside a `<ul>`.
 */
function DetailEntries({ details }: { details: string[] }) {
  const blocks: ReactNode[] = [];
  let bullets: string[] = [];
  const flush = () => {
    if (!bullets.length) return;
    blocks.push(
      <ul key={`bullets:${blocks.length}`} className="mt-1.5 list-disc space-y-1 pl-4 text-text-secondary">
        {bullets.map((detail) => (
          <li key={detail}>
            <AiMarkdown size="compact" inline>{detail}</AiMarkdown>
          </li>
        ))}
      </ul>,
    );
    bullets = [];
  };
  for (const detail of details) {
    const tagged = leadingAlertTag(detail);
    if (!tagged) {
      bullets.push(detail);
      continue;
    }
    flush();
    blocks.push(
      <AlertStrip key={detail} tag={tagged.tag}>
        <AiMarkdown size="compact" inline className="text-text-secondary">
          {tagged.rest}
        </AiMarkdown>
      </AlertStrip>,
    );
  }
  flush();
  return <>{blocks}</>;
}

/**
 * One module's body. Exported because the saved-card snapshot in the
 * vocabulary panel draws the same modules from the same shape, and a second
 * copy of these rules would drift the two apart. It takes the two counts it
 * needs rather than a whole `CardKindConfig`, since a snapshot read back
 * months later has no live card config behind it.
 */
export function LearningModuleBody({
  moduleId,
  content,
  density,
  exampleCount,
  keyTermCount,
  title,
}: {
  moduleId: LearningModuleId;
  content: LearningModuleContent;
  density: ContentDensity;
  exampleCount: number;
  keyTermCount: number;
  /** The module title already drawn above this body, so a heading that only repeats it can be dropped. */
  title?: string;
}) {
  const meta = density === "compact" ? content.meta?.slice(0, 2) : content.meta;
  const details = density === "compact"
    ? []
    : density === "standard"
      ? content.details?.slice(0, 1)
      : content.details;
  const itemLimit = moduleId === "key_terms"
    ? keyTermCount
    : density === "compact"
      ? 3
      : undefined;
  const items = itemLimit === undefined ? content.items : content.items?.slice(0, itemLimit);
  const heading = isRedundantHeading(content.heading, title) ? undefined : content.heading;

  return (
    <div className="break-words text-caption leading-[1.55]">
      {heading && (
        <AiMarkdown size="compact" inline className="mb-1 font-semibold text-text-primary">
          {heading}
        </AiMarkdown>
      )}
      {meta && meta.length > 0 && (
        <p className="mb-1 flex flex-wrap gap-x-2 gap-y-0.5 text-caption text-text-muted">
          {meta.map((value) => <span key={value}>{value}</span>)}
        </p>
      )}
      {content.summary && (
        <AiMarkdown size="compact" inline className="text-text-primary">
          {content.summary}
        </AiMarkdown>
      )}
      {details && details.length > 0 && <DetailEntries details={details} />}
      {items && items.length > 0 && (
        <ul className="mt-2 space-y-2">
          {items.map((item, index) => (
            <Item
              key={`${item.title}:${index}`}
              item={item}
              density={density}
              exampleCount={exampleCount}
            />
          ))}
        </ul>
      )}
      {/* The book's own words, on the shared excerpt surface: serif on the
          muted fill, not italic — fake italics mangle CJK. Literal text, so
          no markdown pass. */}
      {content.quote && (
        <blockquote className="mt-1.5 rounded-md border-l-2 border-lavender bg-bg-muted px-3 py-2 font-serif text-text-secondary">
          {content.quote}
        </blockquote>
      )}
    </div>
  );
}

function ModuleSection({
  config,
  card,
  labelKey,
  content,
  loading,
  highlighted,
}: {
  config: CardModuleConfig;
  card: CardKindConfig;
  labelKey: string;
  content?: LearningModuleContent;
  loading: boolean;
  highlighted: boolean;
}) {
  const { t } = useTranslation();
  const panelId = useId();
  const [expanded, setExpanded] = useState(config.defaultExpanded);

  useEffect(() => {
    setExpanded(config.defaultExpanded);
  }, [config.defaultExpanded]);

  if (!loading && !hasContent(content)) return null;
  const density = getEffectiveDensity(config, card);
  const title = config.id.startsWith("custom_") ? labelKey : t(labelKey);

  return (
    <section
      data-module-id={config.id}
      className={`px-4 py-3 transition-colors duration-300 ${highlighted ? "bg-accent-bg ring-2 ring-inset ring-accent/50" : ""}`}
    >
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={panelId}
        onClick={() => setExpanded((value) => !value)}
        className="flex min-h-6 w-full items-start gap-2 text-left"
      >
        {expanded
          ? <ChevronDown size={14} className="mt-0.5 shrink-0 text-text-muted" />
          : <ChevronRight size={14} className="mt-0.5 shrink-0 text-text-muted" />}
        <span className="min-w-0 flex-1 break-words text-caption font-semibold text-text-primary">
          {title}
        </span>
        <span className="shrink-0 text-micro text-text-muted">{t(`settings.tools.density.${density}`)}</span>
      </button>
      {expanded && (
        <div id={panelId} className="pt-2 pl-[22px]">
          {loading && !content ? (
            <div className="space-y-2" aria-hidden="true">
              <div className="h-3 w-4/5 animate-pulse rounded-sm bg-bg-input" />
              <div className="h-3 w-3/5 animate-pulse rounded-sm bg-bg-input" />
            </div>
          ) : content ? (
            <LearningModuleBody
              moduleId={config.id}
              content={content}
              density={density}
              exampleCount={card.exampleCount}
              keyTermCount={card.keyTermCount}
              title={title}
            />
          ) : null}
        </div>
      )}
    </section>
  );
}

function AnimatedModule({
  entry,
  card,
  loading,
  highlighted,
  onExited,
}: {
  entry: RenderedModule;
  card: CardKindConfig;
  loading: boolean;
  highlighted: boolean;
  onExited: () => void;
}) {
  const [shown, setShown] = useState(entry.visible && !entry.animateEntrance);

  useEffect(() => {
    if (!entry.visible) {
      setShown(false);
      const fallback = window.setTimeout(onExited, 300);
      return () => window.clearTimeout(fallback);
    }
    const frame = window.requestAnimationFrame(() => setShown(true));
    return () => window.cancelAnimationFrame(frame);
  }, [entry.visible, onExited]);

  return (
    <div
      data-module-exiting={entry.visible ? undefined : "true"}
      className={`grid transition-[grid-template-rows,opacity] duration-[240ms] ease-in-out ${
        shown ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0"
      }`}
      onTransitionEnd={(event) => {
        if (event.currentTarget === event.target && !entry.visible && !shown) onExited();
      }}
    >
      <div className="min-h-0 overflow-hidden">
        <ModuleSection
          config={entry.config}
          card={card}
          labelKey={entry.labelKey}
          content={entry.content}
          loading={loading}
          highlighted={highlighted}
        />
      </div>
    </div>
  );
}

export default function LearningCardModules({
  card,
  kind,
  content,
  loading = false,
  highlightedModuleId,
  animateChanges = false,
}: LearningCardModulesProps) {
  const currentModules = useMemo(() => {
    const definitions = new Map(MODULE_DEFINITIONS[kind].map((item) => [item.id, item]));
    const enabledModules = card.modules.filter((module) => module.enabled);
    const lastCompletedIndex = enabledModules.reduce(
      (last, module, index) => hasContent(content[module.id]) ? index : last,
      -1,
    );
    const visibleModules = loading
      ? enabledModules.slice(0, Math.min(enabledModules.length, Math.max(1, lastCompletedIndex + 2)))
      : enabledModules;
    return visibleModules.flatMap((module): RenderedModule[] => {
      const custom = module.id.startsWith("custom_") ? card.customModules[module.id as `custom_${string}`] : undefined;
      const definition = definitions.get(module.id) ?? (custom ? {
        id: module.id,
        labelKey: custom.name,
        descriptionKey: "",
        custom: true,
      } : undefined);
      return definition ? [{
        config: module,
        labelKey: definition.labelKey,
        content: content[module.id],
        visible: true,
        animateEntrance: false,
      }] : [];
    });
  }, [card, content, kind, loading]);
  const [animatedModules, setAnimatedModules] = useState<RenderedModule[]>(currentModules);
  const currentIdsRef = useRef(new Set(currentModules.map((entry) => entry.config.id)));

  useEffect(() => {
    currentIdsRef.current = new Set(currentModules.map((entry) => entry.config.id));
  }, [currentModules]);

  useEffect(() => {
    if (!animateChanges) return;
    setAnimatedModules((previous) => {
      const previousById = new Map(previous.map((entry) => [entry.config.id, entry]));
      const currentIds = new Set(currentModules.map((entry) => entry.config.id));
      const next = currentModules.map((entry) => ({
        ...entry,
        animateEntrance: !previousById.has(entry.config.id),
      }));
      for (const entry of previous) {
        if (!currentIds.has(entry.config.id)) next.push({ ...entry, visible: false });
      }
      return next;
    });
  }, [animateChanges, currentModules]);

  const renderedModules = animateChanges ? animatedModules : currentModules;

  return (
    <div className="divide-y divide-border/60" aria-busy={loading || undefined}>
      {renderedModules.map((entry) => animateChanges ? (
        <AnimatedModule
          key={entry.config.id}
          entry={entry}
          card={card}
          loading={loading}
          highlighted={highlightedModuleId === entry.config.id}
          onExited={() => {
            if (currentIdsRef.current.has(entry.config.id)) return;
            setAnimatedModules((current) => current.filter((item) => item.config.id !== entry.config.id));
          }}
        />
      ) : (
          <ModuleSection
            key={entry.config.id}
            config={entry.config}
            card={card}
            labelKey={entry.labelKey}
            content={entry.content}
            loading={loading}
            highlighted={highlightedModuleId === entry.config.id}
          />
      ))}
    </div>
  );
}
