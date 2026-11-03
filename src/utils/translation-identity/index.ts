/**
 * Request identity: the canonical hash keys that decide whether two
 * translation requests are "the same request" for caching and batching.
 *
 * Three surfaces hash here — webpage paragraphs, subtitle cues, and the
 * provider-agnostic batch bucket — each with its own deliberate invariants
 * (which inputs are included, which are excluded, and why). The component
 * ORDER in every builder is load-bearing: it decides cache keys already
 * persisted in storage, so components are never reordered, only appended.
 */

export type { TranslationBatchKeyData } from "./batch-key"
export { buildTranslationBatchKey } from "./batch-key"
export {
  normalizePromptContextValue,
  normalizeWebPagePromptContext,
} from "./prompt-context"
export {
  buildSubtitleHash,
  buildSubtitleHashComponents,
  buildSubtitlesSummaryContextHash,
} from "./subtitles"
export {
  buildInMemoryTranslationCacheKey,
  buildWebPageHashComponents,
} from "./webpage"
