import { getLocalConfig } from "@/utils/config/storage"
import { tryRegisterConfiguredHotkey } from "@/utils/configured-hotkey"
import type { PageTranslationManager } from "./page-translation"

/**
 * Binds page translation shortcut key from the given config.
 * Uses sync cached config inside the hotkey callback to avoid async overhead.
 */
export async function bindTranslationShortcutKey(pageTranslationManager: PageTranslationManager) {
  const config = await getLocalConfig()
  if (!config) {
    return () => {}
  }

  return tryRegisterConfiguredHotkey(config.pageTranslation.page.shortcut, () => {
    if (pageTranslationManager.isActive) {
      pageTranslationManager.stop({ userInitiated: true })
    } else {
      void pageTranslationManager.start()
    }
  })
}
