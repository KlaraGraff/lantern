import { createContext, useContext, useEffect, useId, type MutableRefObject } from "react";

/**
 * A settings form whose fields only count together — a book source's name and
 * address, an exam's scores, a cloud drive's address, account and password.
 * One field alone saves nothing, so these keep their 保存; what they get
 * instead is a question before the reader leaves with something half filled
 * in: save it, drop it, or keep going. Fields that stand alone save
 * themselves and never get here.
 *
 * The settings window asks (`SettingsModal.tsx`) when it is closed or another
 * pane is opened while a form is registered. The custom action editor has its
 * own, older version of the same question.
 */
export interface UnsavedForm {
  /** What the question names: 「找书网站」, the source's own name… */
  name: string;
  /** Whether what is filled in can be saved as it is. */
  canSave: boolean;
  /** The form's own word for saving, when it is not 保存 (连接 for a sign-in). */
  saveLabel?: string;
  /** Save it; resolves `false` when it could not be, which keeps the reader here. */
  save: () => boolean | Promise<boolean>;
  /** Drop what was filled in. */
  discard: () => void;
}

export type UnsavedForms = MutableRefObject<Map<string, UnsavedForm>>;

export const UnsavedFormsContext = createContext<UnsavedForms | null>(null);

/**
 * Register `form` while it holds input that has not been saved; `null` when
 * it holds none. Outside the settings window this does nothing.
 */
export function useUnsavedForm(form: UnsavedForm | null): void {
  const forms = useContext(UnsavedFormsContext);
  const id = useId();
  useEffect(() => {
    if (!forms) return;
    if (form) forms.current.set(id, form);
    else forms.current.delete(id);
  });
  useEffect(() => () => {
    forms?.current.delete(id);
  }, [forms, id]);
}

/** The first form that is waiting, if any. */
export function waitingForm(forms: UnsavedForms): UnsavedForm | null {
  return forms.current.values().next().value ?? null;
}
