import { prepareTranslationText } from "@/utils/host/translate/text-preparation"
import type { TranslatePromptResult } from "@/utils/prompts/template"

/**
 * Describes how one translation surface folds its inputs into cache-key
 * components. The shared skeleton (prepared text → optional provider identity →
 * language pair → LLM prompt + content-aware flag) is assembled by
 * buildHashComponents; a surface supplies only what genuinely differs.
 */
export interface HashComponentDescriptor {
  text: string
  /** Language pair, always two adjacent components after the provider slot. */
  langConfig: { sourceCode: string; targetCode: string }
  /**
   * Provider identity component. Omit to keep the key provider-agnostic —
   * subtitles batches rotate providers, so their keys must not name one.
   */
  providerIdentity?: string
  /** True when the provider is an LLM, so its prompt contributes to the key. */
  isLlm: boolean
  enableAIContentAware: boolean
  /** Required when isLlm: resolves the exact prompt the request will send. */
  buildPrompt?: () => Promise<TranslatePromptResult>
  /** Surface-specific components on the non-LLM path (e.g. textFormat). */
  buildNonLlmComponents?: () => string[]
  /** Surface-specific context components appended after the LLM prompt + flag. */
  buildContentComponents?: () => string[]
}

/**
 * The single seam where cache-key components are ordered. Component order is
 * payload: callers rely on it staying stable so cached entries are not
 * silently orphaned. Any surface-specific difference reaches this function
 * through explicit descriptor fields and closures, never by editing the order
 * here.
 */
export async function buildHashComponents(descriptor: HashComponentDescriptor): Promise<string[]> {
  const components = [prepareTranslationText(descriptor.text)]

  if (descriptor.providerIdentity !== undefined) {
    components.push(descriptor.providerIdentity)
  }
  components.push(descriptor.langConfig.sourceCode, descriptor.langConfig.targetCode)

  if (!descriptor.isLlm) {
    components.push(...(descriptor.buildNonLlmComponents?.() ?? []))
    return components
  }

  if (!descriptor.buildPrompt) {
    throw new Error("An LLM hash descriptor must provide buildPrompt")
  }
  const { systemPrompt, prompt } = await descriptor.buildPrompt()
  components.push(systemPrompt, prompt)
  components.push(
    descriptor.enableAIContentAware ? "enableAIContentAware=true" : "enableAIContentAware=false",
  )
  components.push(...(descriptor.buildContentComponents?.() ?? []))

  return components
}
