import { toastManager } from "@/components/ui/base-ui/toast"
import { getLocalConfig } from "@/utils/config/storage"
import { tryRegisterConfiguredHotkey } from "@/utils/configured-hotkey"
import { i18n } from "@/utils/i18n"
import { subtitlesStore, subtitlesVisibleAtom } from "./atoms"
import type { SubtitlesProvidersAdapter } from "./universal-adapter"

/**
 * Keyboard equivalent of the on/off switch in the subtitles panel: it flips the same
 * runtime visibility the player button does, so turning it off puts the site's own
 * captions back and stops translating.
 *
 * Like the other shortcuts, the key is read once at bind time - rebinding it takes
 * effect on the next page load.
 */
export async function bindSubtitlesToggleShortcut(
  adapter: SubtitlesProvidersAdapter,
): Promise<() => void> {
  const config = await getLocalConfig()

  return tryRegisterConfiguredHotkey(config?.videoSubtitles?.toggleShortcut, () => {
    const nextVisible = !subtitlesStore.get(subtitlesVisibleAtom)
    adapter.toggleSubtitlesByShortcut(nextVisible)

    toastManager.add({
      type: nextVisible ? "success" : "error",
      title: i18n.t(nextVisible ? "subtitles.toggle.enabled" : "subtitles.toggle.disabled"),
      data: { tone: nextVisible ? "success" : "error" },
    })
  })
}
