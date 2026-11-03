import type { Config } from "@/types/config/config"
import { Sha256Hex } from "@/utils/hash"

/**
 * Minimal shape of a queued translation item that determines its batch bucket.
 * A structural twin of the background queue's `TranslateBatchData` — kept local
 * so the identity module carries no background wiring.
 */
export interface TranslationBatchKeyData<TContext = unknown> {
  langConfig: Config["language"]
  context?: TContext
}

/**
 * The bucket an item composes in: the language pair plus the prompt context,
 * i.e. everything that makes two requests meaningfully the same request.
 *
 * The provider is deliberately NOT part of it. Page translation rotates across
 * the feature's providers paragraph by paragraph, so a provider-scoped key
 * splits one page's paragraphs into one bucket per provider: with
 * `minItemsPerBatch` above 1 no bucket ever reaches the floor, and every
 * paragraph ships as its own request. Mixing is safe because the page hash is
 * built from the provider SET identity, not from the rotating instance, so a
 * batch's result is cached under the same key whichever provider it went to;
 * the batch's first item supplies the provider.
 */
export function buildTranslationBatchKey<TContext>(
  data: TranslationBatchKeyData<TContext>,
): string {
  return Sha256Hex(
    `${data.langConfig.sourceCode}-${data.langConfig.targetCode}`,
    data.context ? JSON.stringify(data.context) : "",
  )
}
