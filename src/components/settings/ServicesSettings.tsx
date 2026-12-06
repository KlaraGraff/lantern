import { useEffect } from "react";
import AiSettings from "./AiSettings";
import DiscussionSettings from "./DiscussionSettings";
import EmbeddingSettings from "./EmbeddingSettings";
import OcrSettings from "./OcrSettings";
import SpeechSettings from "./SpeechSettings";
import type { SettingsView } from "../settings-destination";
import type { SettingsProps } from "./types";

import { isServicesViewAvailable, SERVICES_VIEWS, type ServicesView } from "./services-views";

/** Deep links address views section-wide, so a view from another section lands here too. */
function availableView(id: SettingsView | undefined): ServicesView {
  const view = SERVICES_VIEWS.find((candidate) => candidate === id);
  return view && isServicesViewAvailable(view) ? view : "models";
}

interface ServicesSettingsProps extends SettingsProps {
  onSaveRef?: (save: (() => void) | null) => void;
  onDirtyChange?: (dirty: boolean) => void;
  initialView?: SettingsView;
  /** A sub-page (自定义 TTS) reports its way back, so Escape leaves it first. */
  onSubPageChange?: (back: (() => void) | null) => void;
}

/**
 * One home for every external engine the app talks to — chat models, the
 * retrieval model, speech and OCR. Reading behaviour lives in 阅读辅助; this
 * section is purely "what is plugged in and with which credentials".
 */
export default function ServicesSettings({
  onSaveRef,
  onDirtyChange,
  initialView,
  onSubPageChange,
  ...settingsProps
}: ServicesSettingsProps) {
  // The view is the pane Settings has open — 模型 and 语音 are tabs of AI,
  // 搜索模型 and OCR rows of 高级 — so this component no longer draws tabs.
  const view = availableView(initialView);

  // Only the chat-model pane has a dirty/save cycle, and it unregisters its
  // save handler on unmount. Clearing the flag keeps the modal's Save button
  // from staying lit over a pane it can no longer save.
  useEffect(() => {
    if (view !== "models") onDirtyChange?.(false);
  }, [onDirtyChange, view]);

  return (
    <div className="w-full min-w-0 pb-10">
      {view === "models" && (
        <AiSettings {...settingsProps} onDirtyChange={onDirtyChange} onSaveRef={onSaveRef} />
      )}
      {view === "discussion" && <DiscussionSettings />}
      {view === "embedding" && <EmbeddingSettings />}
      {view === "speech" && <SpeechSettings showSavedToast={settingsProps.showSavedToast} onSubPageChange={onSubPageChange} />}
      {view === "ocr" && <OcrSettings />}
    </div>
  );
}
