import type { SubtitlePromptContext } from "@/types/content"
import { getCachedConfig } from "@/utils/config/storage"
import { DEFAULT_CONFIG } from "../constants/config"
import {
  BUILT_IN_SUBTITLE_TRANSLATE_PROMPTS,
  SUBTITLE_INPUT,
  SUBTITLE_TARGET_LANGUAGE,
  SUBTITLE_WEB_DESCRIPTION,
  SUBTITLE_WEB_TITLE,
  VIDEO_SUMMARY,
} from "../constants/prompt"
import type { PromptSurface } from "./template"
import {
  buildTranslatePrompt,
  resolvePromptReplacementValue,
  type TranslatePromptOptions,
  type TranslatePromptResult,
} from "./template"

const subtitlePromptSurface: PromptSurface<SubtitlePromptContext> = {
  builtInPrompts: BUILT_IN_SUBTITLE_TRANSLATE_PROMPTS,
  // Subtitles deliberately exclude the sentinel rule and HTML-marker rules;
  // only the batch-rules block is shared with the webpage surface.
  buildTokenValues: ({ targetLang, input, context }) => ({
    [SUBTITLE_TARGET_LANGUAGE]: targetLang,
    [SUBTITLE_INPUT]: input,
    [SUBTITLE_WEB_TITLE]: resolvePromptReplacementValue(context?.webTitle, "No title available"),
    [SUBTITLE_WEB_DESCRIPTION]: resolvePromptReplacementValue(
      context?.webDescription,
      "No description available",
    ),
    [VIDEO_SUMMARY]: resolvePromptReplacementValue(context?.videoSummary, "No summary available"),
  }),
}

export async function getSubtitlesTranslatePrompt(
  targetLang: string,
  input: string,
  options?: TranslatePromptOptions<SubtitlePromptContext>,
): Promise<TranslatePromptResult> {
  // Cached variant: the cache-key builder calls this once per subtitle cue, so
  // an uncached storage read + full config schema parse per cue would dominate
  // the cost of hashing a look-ahead window (and a whole-video export).
  const config = (await getCachedConfig()) ?? DEFAULT_CONFIG
  return buildTranslatePrompt(
    subtitlePromptSurface,
    config.videoSubtitles.customPromptsConfig,
    targetLang,
    input,
    options,
  )
}
