import { useAtom } from "jotai"
import { Switch } from "@/components/ui/base-ui/switch"
import { configFieldsAtomMap } from "@/utils/atoms/config"
import { i18n } from "@/utils/i18n"
import { deepmerge } from "@/utils/merge"
import { ConfigItem } from "../../../components/config-item"
import { ConfigSection } from "../../../components/config-section"

/** What the toolbar can do with a selection: the built-in translate button, and the save prompt. */
export function ActionsSection() {
  const [selectionToolbar, setSelectionToolbar] = useAtom(configFieldsAtomMap.selectionToolbar)
  const { features } = selectionToolbar

  const setTranslateEnabled = (enabled: boolean) => {
    void setSelectionToolbar(deepmerge(selectionToolbar, { features: { translate: { enabled } } }))
  }

  return (
    <ConfigSection
      id="selection-toolbar-actions"
      title={i18n.t("options.selectionToolbar.actions.title")}
    >
      <ConfigItem
        id="selection-toolbar-translate"
        title={i18n.t("options.selectionToolbar.actions.translate.title")}
        description={i18n.t("options.selectionToolbar.actions.translate.description")}
      >
        <Switch checked={features.translate.enabled} onCheckedChange={setTranslateEnabled} />
      </ConfigItem>
    </ConfigSection>
  )
}
