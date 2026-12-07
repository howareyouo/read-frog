import { LANG_CODE_TO_EN_NAME } from "@read-frog/definitions"
import type { Config } from "@/types/config/config"
import type { SubtitlePromptContext } from "@/types/content"
import { cleanText } from "@/utils/content/utils"
import { Sha256Hex } from "@/utils/hash"
import { prepareTranslationText } from "@/utils/host/translate/text-preparation"
import { getSubtitlesTranslatePrompt } from "@/utils/prompts/subtitles"
import type { SerializableProviderRef } from "@/utils/providers/provider-ref"
import { getProviderCacheIdentity } from "@/utils/providers/provider-ref"
import { buildHashComponents } from "./build-hash-components"
import { normalizePromptContextValue } from "./prompt-context"

export function buildSubtitlesSummaryContextHash(
  videoContext: Pick<{ subtitlesTextContent: string }, "subtitlesTextContent">,
  providerRef?: SerializableProviderRef,
): string | undefined {
  const preparedText = cleanText(videoContext.subtitlesTextContent)
  if (!preparedText) {
    return undefined
  }

  const textHash = Sha256Hex(preparedText)
  return Sha256Hex(textHash, providerRef ? getProviderCacheIdentity(providerRef) : "")
}

export async function buildSubtitleHashComponents(
  text: string,
  isLLM: boolean,
  partialLangConfig: {
    sourceCode: Config["language"]["sourceCode"]
    targetCode: Config["language"]["targetCode"]
  },
  enableAIContentAware: boolean,
  subtitlePromptContext: SubtitlePromptContext,
  subtitlesTextContent: string,
): Promise<string[]> {
  const preparedText = prepareTranslationText(text)
  const normalizedSubtitlesTextContent = normalizePromptContextValue(subtitlesTextContent)

  if (!isLLM) {
    // Provider and prompt context are deliberately absent: batches compose
    // provider-agnostically (the provider is picked once per batch at flush
    // time), so keys must not depend on which provider serves the cue.
    return buildHashComponents({
      text,
      langConfig: partialLangConfig,
      isLlm: false,
      enableAIContentAware,
    })
  }

  return buildHashComponents({
    text,
    langConfig: partialLangConfig,
    isLlm: true,
    enableAIContentAware,
    buildPrompt: () =>
      getSubtitlesTranslatePrompt(
        LANG_CODE_TO_EN_NAME[partialLangConfig.targetCode],
        preparedText,
        {
          isBatch: true,
          context: enableAIContentAware
            ? subtitlePromptContext
            : { ...subtitlePromptContext, videoSummary: undefined },
        },
      ),
    buildContentComponents: () => {
      const components: string[] = []
      if (subtitlePromptContext.webTitle) {
        components.push(`webTitle:${subtitlePromptContext.webTitle}`)
      }
      if (subtitlePromptContext.webDescription) {
        components.push(`webDescription:${subtitlePromptContext.webDescription}`)
      }
      if (enableAIContentAware && normalizedSubtitlesTextContent) {
        components.push(`subtitlesTextContent:${normalizedSubtitlesTextContent.slice(0, 1000)}`)
      }
      // Deliberately NOT in the key: the video summary. It is derived from the
      // transcript, whose first 1000 characters already contribute above, and
      // it only exists a few seconds into playback. Keying on it re-translated
      // the whole opening of every video once it landed.
      return components
    },
  })
}
