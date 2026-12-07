import { HTML_ATTRIBUTE_MARKER } from "@/utils/host/translate/html-attribute-markers"
import {
  DEFAULT_BATCH_TRANSLATE_PROMPT,
  DEFAULT_SENTINEL_TRANSLATE_PROMPT,
  DEFAULT_TRANSLATE_PROMPT_ID,
  getTokenCellText,
} from "../constants/prompt"

const HTML_ATTRIBUTE_MARKER_SYSTEM_PROMPT = `## Protected HTML Marker Rules
These mandatory rules override any conflicting instructions above:
1. Within each input segment (segments are opened by a line-initial \`[seg N]\` anchor when present), preserve every \`${HTML_ATTRIBUTE_MARKER}\` attribute occurrence and its value exactly once in that segment's output.
2. Never add, remove, change, duplicate, rename, renumber, or move a marker to another segment.
3. Keep each marker on its original HTML element.
4. The HTML element carrying a marker may move within its segment to follow the target-language word order.`

export interface TranslatePromptOptions<TContext = unknown> {
  isBatch?: boolean
  context?: TContext
}

export interface TranslatePromptResult {
  systemPrompt: string
  prompt: string
}

/** The minimal shape of a translatable prompt, shared by built-in and custom prompts. */
export interface TranslatePromptTemplate {
  systemPrompt: string
  prompt: string
}

export interface CustomPromptsConfigLike {
  promptId: string
  patterns: ReadonlyArray<TranslatePromptTemplate & { id: string }>
}

/**
 * Describes one translation surface (webpage or subtitles): which built-in
 * prompt table to select from, how to turn a typed context into token
 * replacements, and which extra system-prompt blocks this surface appends.
 *
 * The two surfaces share the batch-rules block and differ in exactly two ways
 * the flags below make explicit: only the webpage pipeline appends the
 * already-translated sentinel rule and the protected-HTML-marker rules.
 */
export interface PromptSurface<TContext> {
  builtInPrompts: Record<string, TranslatePromptTemplate>
  buildTokenValues(args: {
    targetLang: string
    input: string
    context: TContext | undefined
  }): Record<string, string>
  /** Append DEFAULT_SENTINEL_TRANSLATE_PROMPT in batch mode (webpage only). */
  appendSentinelRule?: boolean
  /** Whether to append the protected-HTML-marker rules for this input (webpage only). */
  appendHtmlMarkerRules?: (input: string) => boolean
}

export function resolvePromptReplacementValue(
  value: string | null | undefined,
  fallback: string,
): string {
  return typeof value === "string" && value.trim() !== "" ? value : fallback
}

/**
 * Selects the prompt for the configured id, appends the surface's extra
 * system-prompt blocks, and substitutes every `{{token}}` in both prompts.
 * Byte-for-byte the same output the two hand-written builders produced before;
 * this is the single seam where prompt assembly lives.
 */
export function buildTranslatePrompt<TContext>(
  surface: PromptSurface<TContext>,
  customPromptsConfig: CustomPromptsConfigLike,
  targetLang: string,
  input: string,
  options?: TranslatePromptOptions<TContext>,
): TranslatePromptResult {
  const { patterns, promptId } = customPromptsConfig

  const resolvedPromptId = promptId || DEFAULT_TRANSLATE_PROMPT_ID
  const builtInPrompt = Object.hasOwn(surface.builtInPrompts, resolvedPromptId)
    ? surface.builtInPrompts[resolvedPromptId]
    : undefined
  const customPrompt = patterns.find((pattern) => pattern.id === resolvedPromptId)
  const selectedPrompt =
    builtInPrompt ?? customPrompt ?? surface.builtInPrompts[DEFAULT_TRANSLATE_PROMPT_ID]
  if (!selectedPrompt) {
    throw new Error(`No translation prompt found for id "${resolvedPromptId}"`)
  }

  let { systemPrompt, prompt } = selectedPrompt

  // The batch block is identical across surfaces. The sentinel rule that
  // follows it is webpage-only: batch prompts are built for the background
  // pipeline, whose results return through translateTextCore where the marker
  // is mapped; the subtitles pipeline never consumes it.
  if (options?.isBatch) {
    systemPrompt = `${systemPrompt}

${DEFAULT_BATCH_TRANSLATE_PROMPT}`
    if (surface.appendSentinelRule) {
      systemPrompt = `${systemPrompt}

${DEFAULT_SENTINEL_TRANSLATE_PROMPT}`
    }
  }

  if (surface.appendHtmlMarkerRules?.(input)) {
    systemPrompt = `${systemPrompt}

${HTML_ATTRIBUTE_MARKER_SYSTEM_PROMPT}`
  }

  const tokenValues = surface.buildTokenValues({
    targetLang,
    input,
    context: options?.context,
  })
  const replaceTokens = (text: string) => {
    let result = text
    for (const [token, value] of Object.entries(tokenValues)) {
      result = result.replaceAll(getTokenCellText(token), value)
    }
    return result
  }

  return {
    systemPrompt: replaceTokens(systemPrompt),
    prompt: replaceTokens(prompt),
  }
}
