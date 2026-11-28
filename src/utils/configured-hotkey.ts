import type { Hotkey } from "@tanstack/hotkeys"
import { HotkeyManager } from "@tanstack/hotkeys"
import {
  isPageTranslationShortcutEmpty,
  isValidConfiguredPageTranslationShortcut,
} from "./page-translation-shortcut"

/**
 * Register a user-configured shortcut with the standard trigger options, or
 * return a no-op cleanup when the shortcut is empty or fails validation.
 * Shared by every bind-a-shortcut site so the guard → register → unregister
 * skeleton exists once.
 */
export function tryRegisterConfiguredHotkey(
  shortcut: string | null | undefined,
  onTrigger: () => void,
): () => void {
  if (shortcut == null || isPageTranslationShortcutEmpty(shortcut)) {
    return () => {}
  }
  if (!isValidConfiguredPageTranslationShortcut(shortcut)) {
    return () => {}
  }

  const registration = HotkeyManager.getInstance().register(shortcut as Hotkey, onTrigger, {
    ignoreInputs: true,
    preventDefault: true,
    stopPropagation: true,
  })

  return () => {
    registration.unregister()
  }
}
