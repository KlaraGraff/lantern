import { platform } from "../../services/platform";

export type ServicesView = "models" | "discussion" | "embedding" | "speech" | "ocr";

export const SERVICES_VIEWS: ServicesView[] = ["models", "discussion", "embedding", "speech", "ocr"];

/**
 * Two of the four tabs can be unavailable on the current platform: OCR
 * downloads and spawns a runtime, which a phone cannot do (D-003), and the
 * embedding index backs chat's retrieval augmentation, which is not on the
 * phone (D-012). Speech and the chat models are everywhere. The reader and
 * other panes deep-link straight into this section, so the fallback matters as
 * much as dropping the tab.
 */
export function isServicesViewAvailable(id: ServicesView): boolean {
  if (id === "ocr") return platform.hasOcr;
  if (id === "embedding") return platform.hasEmbeddingIndex;
  return true;
}
