import type { LangCodeISO6393, LangLevel } from "@read-frog/definitions"
import { toastManager } from "@/components/ui/base-ui/toast"
import type { Config } from "@/types/config/config"
import { isAPIProviderConfig } from "@/types/config/provider"
import type { TranslationTextFormat } from "@/types/config/translate"
import type { WebPagePromptContext } from "@/types/content"
import { isNoTranslationSentinel } from "@/utils/constants/prompt"
import { detectLanguage } from "@/utils/content/language"
import { i18n } from "@/utils/i18n"
import { logger } from "@/utils/logger"
import type { SerializableProviderRef, UnwrappedProviderRef } from "@/utils/providers/provider-ref"
import { serializeProviderRef } from "@/utils/providers/provider-ref"
import { resolveProviderRefForCapability } from "@/utils/providers/provider-registry"
import { TranslationCancelledError } from "@/utils/request/cancellation"
import {
  buildInMemoryTranslationCacheKey,
  normalizeWebPagePromptContext,
} from "@/utils/translation-identity"
import { sendMessage } from "../../message"
import { getInMemoryTranslation, storeInMemoryTranslation } from "./in-memory-translation-cache"
import { prepareTranslationText } from "./text-preparation"
import { getPageTranslationSessionId } from "./translation-session"

/**
 * Minimum text length before a skip decision is attempted at all. Deliberately
 * below the general threshold, to catch short phrases like "Bonjour!" or
 * "こんにちは".
 *
 * Left at 10 even though detection is now CLD-only. Raising it looks right
 * for Latin script — CLD on ten characters is close to a coin flip there —
 * but this counts characters, and ten characters of Han, kana or Hangul is
 * plenty for CLD precisely because the script alone is near-decisive. A flat
 * character count cannot express that difference, so tuning it needs a
 * script-aware rule rather than a bigger number.
 */
export const MIN_LENGTH_FOR_SKIP_LANGUAGE_DETECTION = 10

/**
 * Check if text should be skipped based on language detection.
 *
 * Deliberately CLD-only. This runs once per paragraph, so routing it through
 * an LLM cost one hosted call per paragraph — hundreds per article, against the
 * same weekly pool that funds page translation and subtitles, and against a
 * BYOK user's own budget. The whole-page source language is detected once and
 * cached; this second, uncached, per-paragraph pass existed only for pages that
 * mix languages, and the value of a right answer here (avoid one redundant
 * translation) never justified the per-paragraph price of getting it.
 *
 * `languageDetection.mode` still governs the once-per-page source detection,
 * where a wrong answer corrupts the prompt for every paragraph.
 */
export async function shouldSkipByLanguage(
  text: string,
  skipLanguages: LangCodeISO6393[],
): Promise<boolean> {
  const detectedLang = await detectLanguage(text, {
    minLength: MIN_LENGTH_FOR_SKIP_LANGUAGE_DETECTION,
    enableLLM: false,
  })

  if (!detectedLang) {
    return false
  }

  return skipLanguages.includes(detectedLang)
}

export interface TranslateTextOptions {
  text: string
  langConfig: {
    sourceCode: LangCodeISO6393 | "auto"
    targetCode: LangCodeISO6393
    level: LangLevel
  }
  providerConfig: UnwrappedProviderRef
  /**
   * Passed through on the wire; the background uses it INSTEAD OF the
   * per-provider cache identity (`JSON.stringify(providerConfig)`) when it
   * composes the request identity. The page path passes the feature's
   * provider-SET identity so the round-robin rotation cannot fragment the
   * caches: the specific rotating instance is a load-distribution detail, not
   * part of the request's meaning — any selected provider's translation is
   * acceptable. Per-provider identity remains the default for single-dispatch
   * surfaces.
   */
  providerCacheIdentity?: string
  enableAIContentAware?: boolean
  extraHashTags?: string[]
  webPageContext?: WebPagePromptContext
  textFormat?: TranslationTextFormat
  // Source line breaks are semantic — see the enqueueTranslateRequest field.
  preserveLineBreaks?: boolean
  // Page-translation session id used for cancellation scoping. Deliberately
  // NOT part of the cache hash — cache identity must not vary per session.
  sessionId?: string
  forceRetranslation?: boolean
}

/**
 * Core translation function — pure, zero config fetching.
 * All dependencies must be provided explicitly.
 */
export async function translateTextCore(options: TranslateTextOptions): Promise<string> {
  const {
    text,
    langConfig,
    providerConfig,
    providerCacheIdentity,
    enableAIContentAware = false,
    extraHashTags = [],
    webPageContext,
    textFormat = "plain",
    preserveLineBreaks = false,
    sessionId,
    forceRetranslation = false,
  } = options

  const preparedText = prepareTranslationText(text)
  if (preparedText === "") {
    return ""
  }

  // Early cancellation gate: a session stopped while this paragraph was still
  // preparing must not keep doing work only to throw at the final gate.
  if (sessionId !== undefined && getPageTranslationSessionId() !== sessionId) {
    throw new TranslationCancelledError(sessionId)
  }

  const normalizedWebPageContext = normalizeWebPagePromptContext(webPageContext)
  const providerRef = serializeProviderRef(providerConfig)

  // Final gate before dispatch: if the page-translation session that owned
  // this request has ended (or been replaced) while we were preparing it,
  // abort instead of enqueueing. Sending now would either be unscoped (if the
  // id had gone null) or re-populate the queue AFTER the session's cancel
  // message already drained it — both defeat cancellation (#1881). Callers on
  // the page path swallow this error; input/selection requests carry no
  // sessionId and skip the gate entirely. The gate must also precede the
  // memory-tier read below: a cancelled session must not keep painting
  // translations out of memory.
  if (sessionId !== undefined && getPageTranslationSessionId() !== sessionId) {
    throw new TranslationCancelledError(sessionId)
  }

  // In-tab memory tier over the background cache, keyed by the lightweight
  // in-tab key — NOT the background's storage key (that one is recomputed
  // behind the wire from the semantic fields sent below, and is heavier:
  // provider identity and prompt context live in it).
  // Virtualized pages (X articles/timelines) destroy and recreate paragraph
  // nodes on scroll; the recreated nodes re-enter this pipeline for text the
  // tab already translated, and paying the message round trip again makes the
  // page visibly re-translate paragraph by paragraph. Scoped to
  // page-translation runs (sessionId) so input/selection behavior is
  // untouched; forceRetranslation bypasses the read exactly like it bypasses
  // the background cache, but its fresh result still lands in the store below.
  const memoryKey = buildInMemoryTranslationCacheKey(
    preparedText,
    langConfig,
    textFormat,
    preserveLineBreaks,
    extraHashTags,
  )
  if (sessionId !== undefined && !forceRetranslation) {
    const memoryHit = getInMemoryTranslation(memoryKey)
    if (memoryHit !== undefined) {
      return isNoTranslationSentinel(memoryHit) ? "" : memoryHit
    }
  }

  const result = await sendMessage("enqueueTranslateRequest", {
    text: preparedText,
    langConfig,
    providerRef,
    scheduleAt: Date.now(),
    textFormat,
    preserveLineBreaks,
    enableAIContentAware,
    extraHashTags,
    providerCacheIdentity,
    webTitle: normalizedWebPageContext?.webTitle,
    webDescription: normalizedWebPageContext?.webDescription,
    webContent: normalizedWebPageContext?.webContent,
    webSummary: normalizedWebPageContext?.webSummary,
    sessionId,
    forceRetranslation,
  })
  if (sessionId !== undefined) {
    // Raw result, sentinel included, so a "no translation needed" verdict is
    // remembered too; the mapping below stays the single mapping point.
    storeInMemoryTranslation(memoryKey, result)
  }
  // The sentinel must be mapped here and only here: every batch-pipeline
  // consumer (page paragraphs, document title, input translation, selection
  // toolbar standard path) routes through this function and already handles
  // "" gracefully. Mapping earlier — in the background — would fall out of
  // the truthy-only cache write and re-hit the provider on every request.
  return isNoTranslationSentinel(result) ? "" : result
}

export function validateTranslationConfigAndToast(
  config: Pick<Config, "providersConfig" | "pageTranslation" | "language">,
): boolean {
  const { providersConfig, pageTranslation: translateConfig, language: languageConfig } = config
  const provider = resolveProviderRefForCapability(
    "pageTranslation",
    providersConfig,
    translateConfig.providers[0] ?? "",
  )
  if (!provider) {
    return false
  }

  if (languageConfig.sourceCode === languageConfig.targetCode) {
    toastManager.add({ type: "error", title: i18n.t("translation.sameLanguage") })
    logger.info("validateTranslationConfig: returning false (same language)")
    return false
  }

  // check if the API key is configured
  if (
    provider.kind === "local" &&
    isAPIProviderConfig(provider.config) &&
    !provider.config.apiKey?.trim() &&
    !["deeplx"].includes(provider.config.provider)
  ) {
    toastManager.add({ type: "error", title: i18n.t("noAPIKeyConfig.warning") })
    logger.info("validateTranslationConfig: returning false (no API key)")
    return false
  }

  return true
}
