import type { PageTurnAnimation } from "./ReaderSettings";
import { PAGE_TURN_ANIMATIONS } from "../pages/reader/useReaderSettingsSync";

type Translate = (key: string) => string;

/** The page-turn effects, in the order both pickers list them. */
export function pageTurnAnimationOptions(t: Translate) {
  const labels: Record<PageTurnAnimation, string> = {
    slide: t("readerSettings.animationSlide"),
    cover: t("readerSettings.animationCover"),
    book: t("readerSettings.animationBook"),
    vertical: t("readerSettings.animationVertical"),
    fade: t("readerSettings.animationFade"),
    none: t("readerSettings.animationNone"),
  };
  return PAGE_TURN_ANIMATIONS.map((value) => ({ value, label: labels[value] }));
}

export function scrollChapterJoinOptions(t: Translate) {
  return [
    { value: "continuous", label: t("readerSettings.chapterJoinContinuous") },
    { value: "pause", label: t("readerSettings.chapterJoinPause") },
  ];
}
