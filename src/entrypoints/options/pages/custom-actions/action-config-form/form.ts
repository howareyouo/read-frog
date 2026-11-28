import { formOptions } from "@tanstack/react-form"
import { selectionToolbarCustomActionSchema } from "@/types/config/selection-toolbar"
import {
  getSelectionToolbarCustomActionTokenCellText,
  SELECTION_TOOLBAR_CUSTOM_ACTION_TOKENS,
} from "@/utils/constants/custom-action"
import { i18n } from "@/utils/i18n"

export { useAppForm, withForm } from "@/components/form/config-form-hook"

export const formOpts = formOptions({
  validators: {
    onChange: selectionToolbarCustomActionSchema,
  },
})

/**
 * Token insert cells for the prompt textareas. Called at render time (not
 * module scope) so a runtime UI-language switch re-reads translations.
 */
export function getCustomActionInsertCells() {
  return SELECTION_TOOLBAR_CUSTOM_ACTION_TOKENS.map((token) => ({
    text: getSelectionToolbarCustomActionTokenCellText(token),
    description: i18n.t(`options.selectionToolbar.customActions.form.tokens.${token}`),
  }))
}
