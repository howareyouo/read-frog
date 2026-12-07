import type { Config } from "@/types/config/config"
import type { WebPagePromptContext } from "@/types/content"
import { getCachedConfig } from "@/utils/config/storage"
import { parseHtmlAttributeMarkers } from "@/utils/host/translate/html-attribute-markers"
import { DEFAULT_CONFIG } from "../constants/config"
import {
  BUILT_IN_PAGE_TRANSLATE_PROMPTS,
  INPUT,
  TARGET_LANGUAGE,
  WEB_CONTENT,
  WEB_DESCRIPTION,
  WEB_SUMMARY,
  WEB_TITLE,
} from "../constants/prompt"
import type { PromptSurface } from "./template"
import {
  buildTranslatePrompt,
  resolvePromptReplacementValue,
  type TranslatePromptOptions,
  type TranslatePromptResult,
} from "./template"

export type { TranslatePromptOptions, TranslatePromptResult }

const webPagePromptSurface: PromptSurface<WebPagePromptContext> = {
  builtInPrompts: BUILT_IN_PAGE_TRANSLATE_PROMPTS,
  appendSentinelRule: true,
  appendHtmlMarkerRules: (input) => parseHtmlAttributeMarkers(input).length > 0,
  buildTokenValues: ({ targetLang, input, context }) => ({
    [TARGET_LANGUAGE]: targetLang,
    [INPUT]: input,
    [WEB_TITLE]: resolvePromptReplacementValue(context?.webTitle, "No title available"),
    [WEB_DESCRIPTION]: resolvePromptReplacementValue(
      context?.webDescription,
      "No description available",
    ),
    [WEB_CONTENT]: resolvePromptReplacementValue(context?.webContent, "No content available"),
    [WEB_SUMMARY]: resolvePromptReplacementValue(context?.webSummary, "No summary available"),
  }),
}

export function getTranslatePromptFromConfig(
  translateConfig: Pick<Config["pageTranslation"], "customPromptsConfig">,
  targetLang: string,
  input: string,
  options?: TranslatePromptOptions<WebPagePromptContext>,
): TranslatePromptResult {
  return buildTranslatePrompt(
    webPagePromptSurface,
    translateConfig.customPromptsConfig,
    targetLang,
    input,
    options,
  )
}

export async function getTranslatePrompt(
  targetLang: string,
  input: string,
  options?: TranslatePromptOptions<WebPagePromptContext>,
): Promise<TranslatePromptResult> {
  const config = (await getCachedConfig()) ?? DEFAULT_CONFIG
  return getTranslatePromptFromConfig(config.pageTranslation, targetLang, input, options)
}
