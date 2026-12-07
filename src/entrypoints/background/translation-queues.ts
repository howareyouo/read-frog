import { browser } from "#imports"
import type { Config } from "@/types/config/config"
import { isLLMProviderConfig } from "@/types/config/provider"
import type { SubtitlePromptContext, WebPagePromptContext } from "@/types/content"
import { getCachedConfig } from "@/utils/config/storage"
import { getOrGenerateSummary } from "@/utils/content/summary"
import { cleanText } from "@/utils/content/utils"
import { db } from "@/utils/db/dexie/db"
import { getCachedValue, putCachedValue } from "@/utils/db/dexie/validated-cache"
import { Sha256Hex } from "@/utils/hash"
import { executeTranslate } from "@/utils/host/translate/execute-translate"
import {
  assertHtmlAttributeMarkerIntegrity,
  hasHtmlAttributeMarkerProtocol,
  isHtmlAttributeMarkerIntegrityError,
} from "@/utils/host/translate/html-attribute-markers"
import { logger } from "@/utils/logger"
import { onMessage } from "@/utils/message"
import { getSubtitlesTranslatePrompt } from "@/utils/prompts/subtitles"
import { getTranslatePrompt } from "@/utils/prompts/translate"
import { watchProviderConfigForCooldownReset } from "@/utils/providers/cooldown-config-watch"
import { hasUsableLLMFeatureProvider } from "@/utils/providers/feature-provider-resolver"
import {
  executeWithProviderFailover,
  getLocalProviderConfig,
  type QueuedTranslationProvider,
} from "@/utils/providers/provider-failover"
import { canProviderRefGenerateText } from "@/utils/providers/provider-ref"
import { toFriendlyTranslationErrorMessage } from "@/utils/subtitles/processor/friendly-error"
import {
  buildSubtitleHashComponents,
  buildWebPageHashComponents,
  normalizePromptContextValue,
} from "@/utils/translation-identity"
import { generateTextForProviderRef } from "./background-stream"
import { buildTranslationScopeKey, intakeTranslationRequest } from "./translation-intake"
import {
  executeQueuedTranslation,
  type QueueConfigSelection,
  TranslationQueueHost,
} from "./translation-queue-host"

function shouldUseBatchQueue(provider: QueuedTranslationProvider): boolean {
  return isLLMProviderConfig(getLocalProviderConfig(provider))
}

async function getValidatedCachedTranslation(
  hash: string,
  sourceText: string,
  validateHtmlAttributeMarkers: boolean,
): Promise<string | undefined> {
  return getCachedValue(
    db.translationCache,
    hash,
    (record) => record.translation,
    validateHtmlAttributeMarkers
      ? (translation) => {
          try {
            assertHtmlAttributeMarkerIntegrity(sourceText, translation)
            return true
          } catch (error) {
            if (!isHtmlAttributeMarkerIntegrityError(error)) throw error
            logger.warn("Deleted cached translation with invalid HTML attribute markers", error)
            return false
          }
        }
      : undefined,
  )
}

const selectWebPageQueueConfig = (config: Config): QueueConfigSelection => ({
  requestQueueConfig: config.pageTranslation.requestQueueConfig,
  batchQueueConfig: config.pageTranslation.batchQueueConfig,
})

export function setUpWebPageTranslationQueue(): void {
  const host = new TranslationQueueHost<WebPagePromptContext>({
    queueName: "webpage",
    promptResolver: getTranslatePrompt,
    selectConfig: selectWebPageQueueConfig,
    trackScopes: true,
  })

  onMessage("enqueueTranslateRequest", async (message) => {
    const { requestQueue, batchQueue } = await host.queues()
    const {
      data: {
        text,
        langConfig,
        providerRef,
        scheduleAt,
        textFormat,
        preserveLineBreaks,
        enableAIContentAware,
        extraHashTags = [],
        providerCacheIdentity,
        webTitle,
        webDescription,
        webContent,
        webSummary,
        sessionId,
        forceRetranslation = false,
      },
    } = message
    const scope = buildTranslationScopeKey(message.sender, sessionId)

    const validateHtmlAttributeMarkers =
      textFormat === "html" && hasHtmlAttributeMarkerProtocol(text)
    if (validateHtmlAttributeMarkers) {
      assertHtmlAttributeMarkerIntegrity(text, text)
    }

    // The background owns the request identity: it is recomputed here from the
    // semantic fields on the wire, so the content side can never drift from
    // the cache keys already persisted in storage — a new input that changes
    // what a translation means must be added HERE (this handler and the
    // builder below), not shipped as a pre-computed hash.
    const context: WebPagePromptContext = {
      webTitle: normalizePromptContextValue(webTitle),
      webDescription: normalizePromptContextValue(webDescription),
      webContent: normalizePromptContextValue(webContent),
      webSummary: normalizePromptContextValue(webSummary),
    }

    return await intakeTranslationRequest<WebPagePromptContext, string>({
      text,
      langConfig,
      scheduleAt,
      context,
      buildHashComponents: (context) =>
        buildWebPageHashComponents(
          text,
          providerRef,
          { sourceCode: langConfig.sourceCode, targetCode: langConfig.targetCode },
          enableAIContentAware ?? false,
          textFormat ?? "plain",
          preserveLineBreaks ?? false,
          context,
          providerCacheIdentity,
        ),
      extraHashTags,
      forceRetranslation,
      scope,
      isScopeCancelled: (scopeKey) => host.isScopeCancelled(scopeKey),
      readCache: (hash) => getValidatedCachedTranslation(hash, text, validateHtmlAttributeMarkers),
      route: async ({ hash, scope }) => {
        let result: string
        if (shouldUseBatchQueue(providerRef)) {
          result = await batchQueue.enqueue({
            text,
            langConfig,
            provider: providerRef,
            hash,
            scheduleAt,
            context,
            scope,
          })
        } else {
          const thunk = (signal?: AbortSignal) =>
            executeQueuedTranslation(text, langConfig, providerRef, getTranslatePrompt, {
              textFormat,
              preserveLineBreaks,
              signal,
            })
          result = await requestQueue.enqueue(thunk, scheduleAt, hash, scope ? [scope] : undefined)
        }
        if (validateHtmlAttributeMarkers) {
          assertHtmlAttributeMarkerIntegrity(text, result)
        }
        return result
      },
      writeCache: async (hash, result) => {
        await putCachedValue(db.translationCache, { key: hash, translation: result })
      },
      // An empty-string translation is a failure, not a cacheable result.
      shouldWriteCache: (result) => result.length > 0,
    })
  })

  onMessage("getOrGenerateWebPageSummary", async (message) => {
    const { requestQueue } = await host.queues()
    const { webTitle, webContent, providerRef } = message.data

    if (!webTitle || !webContent) {
      return null
    }

    return await getOrGenerateSummary({
      title: webTitle,
      textContent: webContent,
      providerRef,
      cacheKeyParts: [webTitle, Sha256Hex(cleanText(webContent))],
      requestQueue,
      generate: generateTextForProviderRef,
    })
  })

  onMessage("cancelPageTranslationRequests", async (message) => {
    const scope = buildTranslationScopeKey(message.sender, message.data.sessionId)
    if (!scope) return
    // Remember the scope BEFORE any await so enqueue handlers suspended on
    // the cache lookup refuse to enqueue after this drain.
    host.markScope(scope)
    const cancelled = await host.cancelScope(scope)
    if (cancelled > 0) {
      logger.info(`Cancelled ${cancelled} page-translation requests (scope: ${scope})`)
    }
  })

  // A closed tab can never send its cancel message — sweep every scope the
  // tab ever registered (#1881).
  browser.tabs.onRemoved.addListener((tabId) => {
    const prefix = `${tabId}:`
    host.markPrefix(prefix)
    void host.cancelPrefix(prefix)
  })
}

const selectSubtitlesQueueConfig = (config: Config): QueueConfigSelection => ({
  requestQueueConfig: config.videoSubtitles.requestQueueConfig,
  batchQueueConfig: config.videoSubtitles.batchQueueConfig,
})

/**
 * Set up subtitles translation queue and message handlers
 */
export function setUpSubtitlesTranslationQueue(): void {
  const host = new TranslationQueueHost<SubtitlePromptContext>({
    queueName: "subtitles",
    promptResolver: getSubtitlesTranslatePrompt,
    selectConfig: selectSubtitlesQueueConfig,
    maxRetries: 1,
  })

  watchProviderConfigForCooldownReset()

  onMessage("enqueueSubtitlesTranslation", async (message) => {
    const { requestQueue, batchQueue } = await host.queues()
    const {
      data: {
        text,
        langConfig,
        scheduleAt,
        startsInMs,
        webTitle,
        webDescription,
        summary,
        subtitlesTextContent,
      },
    } = message

    // Config is loaded BEFORE the cache lookup: the request identity is
    // recomputed here (not on the wire) and the LLM prompt it folds in
    // depends on the config, so nothing downstream can run without it. A
    // config-less environment now fails here instead of after a cache miss —
    // equivalent in outcome, since such a request could never be served.
    const config = await getCachedConfig()
    if (!config) {
      throw new Error("Config unavailable for subtitles translation")
    }
    // Batch routing is decided by what the CONFIG can serve, not by a
    // per-message provider: LLM providers take the batch queue (provider picked
    // per batch at flush time), non-LLM services cannot batch and go one cue
    // per request, rotating per cue. This is also the LLM-ness of the request
    // identity below — the same predicate the content side used when the hash
    // still lived on the wire.
    const useBatchQueue = hasUsableLLMFeatureProvider(config, "videoSubtitles")
    const enableAIContentAware = config.pageTranslation.enableAIContentAware

    const context: SubtitlePromptContext = {
      webTitle: normalizePromptContextValue(webTitle),
      webDescription: normalizePromptContextValue(webDescription),
      videoSummary: normalizePromptContextValue(summary),
    }
    // Anchor the urgency deadline at receive time, pulled ahead by the
    // translate lead, so the batch's hold window reflects how long the cue
    // actually has before playback minus the head start the request needs to
    // land in time.
    const dueAt = typeof startsInMs === "number" ? Date.now() + startsInMs : undefined

    try {
      return {
        translation: await intakeTranslationRequest<SubtitlePromptContext, string>({
          text,
          langConfig,
          scheduleAt,
          context,
          buildHashComponents: (context) =>
            buildSubtitleHashComponents(
              text,
              useBatchQueue,
              { sourceCode: langConfig.sourceCode, targetCode: langConfig.targetCode },
              enableAIContentAware,
              context,
              subtitlesTextContent ?? "",
            ),
          readCache: async (hash) =>
            (await getCachedValue(db.translationCache, hash, (record) => record.translation)) ||
            undefined,
          route: async ({ hash }) => {
            if (useBatchQueue) {
              // Same context for the whole look-ahead window → same
              // (provider-agnostic) batchKey → the batch queue composes every
              // uncached cue in this window — and in later windows, until it
              // fills or a cue comes due — into ONE request (P4). The provider
              // is chosen per batch by resolveBatchProvider above.
              return await batchQueue.enqueue({
                text,
                langConfig,
                hash,
                scheduleAt,
                dueAt,
                context,
              })
            }
            // Resolved INSIDE the thunk, per attempt: a provider picked at
            // enqueue time would be baked into the closure and re-tried on
            // every retry, which is the same bug the batch path had. The
            // rotation skips providers that are cooling, so a retry lands on a
            // fresh one.
            const thunk = (signal?: AbortSignal) =>
              executeWithProviderFailover({
                config,
                requireLLM: false,
                signal,
                run: (provider) =>
                  executeTranslate(
                    text,
                    langConfig,
                    getLocalProviderConfig(provider),
                    getSubtitlesTranslatePrompt,
                    { signal },
                  ),
              })
            return await requestQueue.enqueue(thunk, scheduleAt, hash, undefined, { dueAt })
          },
          writeCache: async (hash, result) => {
            await putCachedValue(db.translationCache, { key: hash, translation: result })
          },
        }),
      }
    } catch (error) {
      // A failed cue reports null; the content side keeps every cue that
      // succeeded and only surfaces this message when none did (P5).
      return { translation: null, errorMessage: toFriendlyTranslationErrorMessage(error) }
    }
  })

  onMessage("getSubtitlesSummary", async (message) => {
    const { requestQueue } = await host.queues()
    const { videoTitle, subtitlesContext, providerRef } = message.data

    // Guarded on both sides: the content script should not send this for a
    // provider with no model to prompt, and the queue must not admit a task
    // that can only throw if it does.
    if (!videoTitle || !subtitlesContext || !canProviderRefGenerateText(providerRef)) {
      return null
    }

    return await getOrGenerateSummary({
      title: videoTitle,
      textContent: subtitlesContext,
      providerRef,
      // Deliberately without the title, matching the previous key: a video's
      // transcript identifies it, and including a title that players mutate
      // would miss the cache on every re-render.
      cacheKeyParts: [Sha256Hex(cleanText(subtitlesContext))],
      requestQueue,
      generate: generateTextForProviderRef,
    })
  })
}
