import type { LangCodeISO6393 } from "@read-frog/definitions"
import { LANG_CODE_TO_EN_NAME } from "@read-frog/definitions"
import { isLLMProviderConfig } from "@/types/config/provider"
import type { TranslationTextFormat } from "@/types/config/translate"
import type { WebPagePromptContext } from "@/types/content"
import { Sha256Hex } from "@/utils/hash"
import { prepareTranslationText } from "@/utils/host/translate/text-preparation"
import { getTranslatePrompt } from "@/utils/prompts/translate"
import type { SerializableProviderRef } from "@/utils/providers/provider-ref"
import { getProviderCacheIdentity } from "@/utils/providers/provider-ref"
import { buildHashComponents } from "./build-hash-components"
import { normalizeWebPagePromptContext } from "./prompt-context"

export async function buildWebPageHashComponents(
  text: string,
  providerRef: SerializableProviderRef,
  partialLangConfig: { sourceCode: LangCodeISO6393 | "auto"; targetCode: LangCodeISO6393 },
  enableAIContentAware: boolean,
  textFormat: TranslationTextFormat,
  preserveLineBreaks: boolean,
  webPageContext?: WebPagePromptContext,
  providerCacheIdentity?: string,
): Promise<string[]> {
  const providerConfig = providerRef.config
  // Rotation-stable surfaces pass the provider-SET identity here; the fallback
  // keeps per-provider invalidation for single-dispatch callers.
  const providerIdentity = providerCacheIdentity ?? getProviderCacheIdentity(providerRef)
  const preparedText = prepareTranslationText(text)

  if (!isLLMProviderConfig(providerConfig)) {
    return buildHashComponents({
      text,
      langConfig: partialLangConfig,
      providerIdentity,
      isLlm: false,
      enableAIContentAware,
      buildNonLlmComponents: () => {
        const components = [`textFormat:${textFormat}`]
        // Pushed only when the flag actually changes the provider request —
        // today that is Google alone — so cache entries written before the flag
        // existed stay valid and identical Microsoft/DeepL requests are not
        // fragmented.
        if (preserveLineBreaks && providerConfig.provider === "google-translate") {
          components.push("preserveLineBreaks:true")
        }
        return components
      },
    })
  }

  const normalizedWebPageContext = normalizeWebPagePromptContext(webPageContext)

  return buildHashComponents({
    text,
    langConfig: partialLangConfig,
    providerIdentity,
    isLlm: true,
    enableAIContentAware,
    buildPrompt: () =>
      getTranslatePrompt(LANG_CODE_TO_EN_NAME[partialLangConfig.targetCode], preparedText, {
        isBatch: true,
        context: normalizedWebPageContext,
      }),
    buildContentComponents: () => {
      const components: string[] = []
      if (enableAIContentAware && normalizedWebPageContext) {
        if (normalizedWebPageContext.webTitle) {
          components.push(`webTitle:${normalizedWebPageContext.webTitle}`)
        }
        if (normalizedWebPageContext.webDescription) {
          components.push(`webDescription:${normalizedWebPageContext.webDescription}`)
        }
        if (normalizedWebPageContext.webContent) {
          // Use a substring hash to avoid huge hash inputs while still
          // differentiating contexts.
          components.push(`webContent:${normalizedWebPageContext.webContent.slice(0, 1000)}`)
        }
        if (normalizedWebPageContext.webSummary) {
          components.push(`webSummary:${normalizedWebPageContext.webSummary}`)
        }
      }
      return components
    },
  })
}

/**
 * Key for the in-tab memory tier (see in-memory-translation-cache). This is
 * NOT the background's storage key — the background owns that one and
 * recomputes it from the wire's semantic fields. The memory tier only needs
 * enough identity to answer "did this tab already render this paragraph":
 * text, language pair, format, line-break protection and the caller's extra
 * tags. Deliberately excluded: provider identity and the prompt context.
 * Provider swaps and a late-arriving webSummary change what the background
 * would compute, but within one tab both read as "same paragraph, already
 * translated" — which is exactly what this tier is for.
 */
export function buildInMemoryTranslationCacheKey(
  preparedText: string,
  langConfig: { sourceCode: LangCodeISO6393 | "auto"; targetCode: LangCodeISO6393 },
  textFormat: TranslationTextFormat,
  preserveLineBreaks: boolean,
  extraHashTags: string[],
): string {
  return Sha256Hex(
    preparedText,
    `${langConfig.sourceCode}-${langConfig.targetCode}`,
    `textFormat:${textFormat}`,
    preserveLineBreaks ? "preserveLineBreaks:true" : "preserveLineBreaks:false",
    ...extraHashTags,
  )
}
