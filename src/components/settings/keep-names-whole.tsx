import type { ReactNode } from "react";

/** `text` with each model name kept on one line: `claude-sonnet-5-5` must not break at a hyphen. */
export function keepNamesWhole(text: string, names: string[]): ReactNode[] {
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
