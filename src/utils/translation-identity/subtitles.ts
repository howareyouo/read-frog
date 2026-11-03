import { LANG_CODE_TO_EN_NAME } from "@read-frog/definitions"
import type { Config } from "@/types/config/config"
import type { SubtitlePromptContext } from "@/types/content"
import { cleanText } from "@/utils/content/utils"
import { Sha256Hex } from "@/utils/hash"
import { prepareTranslationText } from "@/utils/host/translate/text-preparation"
import { getSubtitlesTranslatePrompt } from "@/utils/prompts/subtitles"
import type { SerializableProviderRef } from "@/utils/providers/provider-ref"
import { getProviderCacheIdentity } from "@/utils/providers/provider-ref"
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
  // Deliberately NOT a component: the provider identity. Batches are composed
  // provider-agnostically (the provider is picked once per batch at flush
  // time), so keys must not depend on which provider ends up serving the cue —
  // that also lets translations stay shared across rotated providers.
  const hashComponents = [preparedText, partialLangConfig.sourceCode, partialLangConfig.targetCode]

  // Pure translate providers take no prompt; local LLMs do, so they contribute
  // the prompt to the cache key.
  if (!isLLM) {
    return hashComponents
  }

  const targetLangName = LANG_CODE_TO_EN_NAME[partialLangConfig.targetCode]
  const promptContext = enableAIContentAware
    ? subtitlePromptContext
    : { ...subtitlePromptContext, videoSummary: undefined }
  const { systemPrompt, prompt } = await getSubtitlesTranslatePrompt(targetLangName, preparedText, {
    isBatch: true,
    context: promptContext,
  })
  hashComponents.push(systemPrompt, prompt)
  hashComponents.push(
    enableAIContentAware ? "enableAIContentAware=true" : "enableAIContentAware=false",
  )

  if (subtitlePromptContext.webTitle) {
    hashComponents.push(`webTitle:${subtitlePromptContext.webTitle}`)
  }
  if (subtitlePromptContext.webDescription) {
    hashComponents.push(`webDescription:${subtitlePromptContext.webDescription}`)
  }
  if (enableAIContentAware && normalizedSubtitlesTextContent) {
    hashComponents.push(`subtitlesTextContent:${normalizedSubtitlesTextContent.slice(0, 1000)}`)
  }

  // Deliberately NOT in the key: the video summary. It is derived from the
  // transcript, whose first 1000 characters already contribute above, and it
  // only exists a few seconds into playback. Keying on it meant every cue
  // translated before the summary landed was re-translated once it did — the
  // whole opening of the video missed the cache exactly once, at the moment
  // the user was waiting on it.
  return hashComponents
}

/** Cache key for one cue: everything that can change its translation. */
export async function buildSubtitleHash(
  text: string,
  isLLM: boolean,
  partialLangConfig: {
    sourceCode: Config["language"]["sourceCode"]
    targetCode: Config["language"]["targetCode"]
  },
  enableAIContentAware: boolean,
  subtitlePromptContext: SubtitlePromptContext,
  subtitlesTextContent: string,
): Promise<string> {
  const hashComponents = await buildSubtitleHashComponents(
    text,
    isLLM,
    partialLangConfig,
    enableAIContentAware,
    subtitlePromptContext,
    subtitlesTextContent,
  )
  return Sha256Hex(...hashComponents)
}
