import { toastManager } from "@/components/ui/base-ui/toast"
import type { TranslationMode } from "@/types/config/translate"
import { getLocalConfig, setLocalConfig } from "@/utils/config/storage"
import { tryRegisterConfiguredHotkey } from "@/utils/configured-hotkey"
import { i18n } from "@/utils/i18n"
import { canEnterTranslationOnlyMode } from "@/utils/providers/translation-only-gate"

const NEXT_MODE: Record<TranslationMode, TranslationMode> = {
  bilingual: "translationOnly",
  translationOnly: "bilingual",
}

export async function bindTranslationModeShortcutKey() {
  const config = await getLocalConfig()
  if (!config) {
    return () => {}
  }

  return tryRegisterConfiguredHotkey(config.pageTranslation.modeShortcut, async () => {
    const currentConfig = await getLocalConfig()
    if (!currentConfig) return

    const currentMode = currentConfig.pageTranslation.mode
    const nextMode = NEXT_MODE[currentMode]

    // Entering translationOnly is blocked while the page-translate provider
    // has no markup support (translation-only-gate.ts) — keep the mode and
    // surface the reason instead.
    if (nextMode === "translationOnly" && !canEnterTranslationOnlyMode(currentConfig)) {
      toastManager.add({
        type: "info",
        title: i18n.t("options.translation.preference.translationMode.microsoftNotSupported"),
      })
      return
    }

    await setLocalConfig({
      ...currentConfig,
      pageTranslation: {
        ...currentConfig.pageTranslation,
        mode: nextMode,
      },
    })

    const modeName = i18n.t(`options.translation.preference.translationMode.mode.${nextMode}`)
    toastManager.add({
      type: "info",
      title: i18n.t("options.translation.preference.translationMode.switched", [modeName]),
    })
  })
}
