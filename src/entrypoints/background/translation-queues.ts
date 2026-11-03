import { browser, storage } from "#imports"
import type { Config } from "@/types/config/config"
import { isLLMProviderConfig } from "@/types/config/provider"
import type { BatchQueueConfig, RequestQueueConfig } from "@/types/config/translate"
import { batchQueueConfigSchema } from "@/types/config/translate"
import type { SubtitlePromptContext, WebPagePromptContext } from "@/types/content"
import { putBatchRequestRecord } from "@/utils/batch-request-record"
import { CONFIG_STORAGE_ITEM, getCachedConfig } from "@/utils/config/storage"
import { DEFAULT_CONFIG } from "@/utils/constants/config"
import { joinBatchSegments } from "@/utils/constants/prompt"
import {
  BATCH_TIMEOUT_PER_CHAR_MS,
  DEFAULT_BATCH_CONFIG,
  MAX_BATCH_TIMEOUT_MS,
} from "@/utils/constants/translate"
import { getOrGenerateSummary } from "@/utils/content/summary"
import { cleanText } from "@/utils/content/utils"
import { db } from "@/utils/db/dexie/db"
import { getCachedValue, putCachedValue } from "@/utils/db/dexie/validated-cache"
import { Sha256Hex } from "@/utils/hash"
import type { PromptResolver } from "@/utils/host/translate/api/ai"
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
import {
  hasUsableLLMFeatureProvider,
  resolveRotatingProviderRefForFeature,
} from "@/utils/providers/feature-provider-resolver"
import {
  executeWithProviderFailover,
  getLocalProviderConfig,
  type QueuedTranslationProvider,
} from "@/utils/providers/provider-failover"
import type { SerializableProviderRef } from "@/utils/providers/provider-ref"
import { canProviderRefGenerateText } from "@/utils/providers/provider-ref"
import { parseBatchResult } from "@/utils/request/batch-parsing"
import { BatchQueue } from "@/utils/request/batch-queue"
import { CancelledScopeRegistry } from "@/utils/request/cancellation"
import { RequestQueue } from "@/utils/request/request-queue"
import { toFriendlyTranslationErrorMessage } from "@/utils/subtitles/processor/friendly-error"
import {
  buildSubtitleHashComponents,
  buildTranslationBatchKey,
  buildWebPageHashComponents,
  normalizePromptContextValue,
} from "@/utils/translation-identity"
import { generateTextForProviderRef } from "./background-stream"
import { ensureInitializedConfig } from "./config"
import { buildTranslationScopeKey, intakeTranslationRequest } from "./translation-intake"

async function executeQueuedTranslation<TContext>(
  text: string,
  langConfig: Config["language"],
  provider: QueuedTranslationProvider,
  promptResolver: PromptResolver<TContext>,
  options: {
    isBatch?: boolean
    context?: TContext
    textFormat?: import("@/types/config/translate").TranslationTextFormat
    preserveLineBreaks?: boolean
    signal?: AbortSignal
  } = {},
): Promise<string> {
  return executeTranslate(
    text,
    langConfig,
    getLocalProviderConfig(provider),
    promptResolver,
    options,
  )
}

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

async function executeBatchTranslation<TContext>(
  dataList: TranslateBatchData<TContext>[],
  provider: QueuedTranslationProvider,
  promptResolver: PromptResolver<TContext>,
  signal?: AbortSignal,
): Promise<string[]> {
  const { langConfig, context } = dataList[0]!
  const texts = dataList.map((d) => d.text)

  const batchText = joinBatchSegments(texts)
  const result = await executeQueuedTranslation(batchText, langConfig, provider, promptResolver, {
    isBatch: true,
    context,
    signal,
  })
  return parseBatchResult(result, dataList.length)
}

export interface TranslateBatchData<TContext = unknown> {
  text: string
  langConfig: Config["language"]
  /**
   * Absent for subtitles: those items are enqueued provider-agnostically and
   * the provider is picked once per batch at flush time (`meta.provider`),
   * so a batch composes across look-ahead windows instead of being split per
   * provider. Webpage items still resolve their provider up front.
   */
  provider?: QueuedTranslationProvider
  hash: string
  scheduleAt: number
  context?: TContext
  // Cancellation scope (`${tabId}:${sessionId}`); absent = uncancellable.
  scope?: string
  // Absolute ms timestamp when the content is needed (subtitle cues: playback
  // start). Only subtitles set it; a below-min batch holds until its earliest
  // deadline nears instead of force-flushing at batchDelay.
  dueAt?: number
}

interface TranslationQueueSetupConfig<TContext = unknown> {
  requestQueueConfig: RequestQueueConfig
  batchQueueConfig: BatchQueueConfig
  promptResolver: PromptResolver<TContext>
  // Present only for queues whose requests carry cancellation scopes.
  isScopeCancelled?: (scopeKey: string) => boolean
  queueName: "webpage" | "subtitles"
  // "default" means the user's stored config could not be loaded — the queue
  // is running on DEFAULT_CONFIG values (rate 8 / capacity 20), NOT what the
  // options page shows. Logged loudly so support reports are diagnosable.
  configSource: "user" | "default"
  // Batch-level retry budget for count-mismatch (LLM returned the wrong number
  // of lines). Subtitles run a tighter budget than page translation so a bad
  // batch falls back to per-cue sends (or blanks just its window) instead of
  // burning 1+2+4s of backoff in the user's face (P5).
  maxRetries?: number
}

/**
 * The BatchQueue runs with `batchDelay` in milliseconds; the config/UI layer
 * carries it in seconds. Raw storage values reach this boundary unparsed, so
 * validate before trusting them.
 */
interface BatchQueueRuntimeConfig {
  maxCharactersPerBatch: number
  maxItemsPerBatch: number
  minItemsPerBatch: number
  batchDelay: number
}

function toBatchQueueRuntimeConfig(config: BatchQueueConfig): BatchQueueRuntimeConfig {
  const parsed = batchQueueConfigSchema.safeParse(config)
  if (!parsed.success) {
    logger.error(
      "[translation-queues] invalid batchQueueConfig, falling back to defaults",
      parsed.error.issues,
    )
    return {
      ...DEFAULT_BATCH_CONFIG,
      batchDelay: DEFAULT_BATCH_CONFIG.batchDelay * 1000,
    }
  }
  const { batchDelay, ...rest } = parsed.data
  return { ...rest, batchDelay: batchDelay * 1000 }
}

async function createTranslationQueues<TContext>(config: TranslationQueueSetupConfig<TContext>) {
  const { rate, capacity } = config.requestQueueConfig
  const batchQueueRuntimeConfig = toBatchQueueRuntimeConfig(config.batchQueueConfig)
  const { promptResolver, isScopeCancelled, queueName, configSource, maxRetries } = config

  logger.info(`[translation-queues] ${queueName} queue init`, {
    rate,
    capacity,
    ...batchQueueRuntimeConfig,
    configSource,
  })
  if (configSource === "default") {
    logger.error(
      `[translation-queues] ${queueName} queue running on DEFAULT config (rate ${rate}, capacity ${capacity}) — user config unavailable at init`,
    )
  }

  const requestQueue = new RequestQueue({
    rate,
    capacity,
    timeoutMs: 30_000,
    maxRetries: 2,
    baseRetryDelayMs: 1_000,
  })

  /**
   * Send one queued translation: webpage requests go straight to the per-item
   * provider the content script resolved (the one its cache hashes were built
   * for), while subtitles requests fail over across the feature's provider
   * list — seeded with the batch's flush-time provider — parking each refuser
   * (see executeWithProviderFailover). Shared by the batch and per-item
   * fallback paths, which differ only in what `send` does per provider and
   * how many requests the batch record counts.
   */
  async function runWithSubtitleFailover<T>(
    seedProvider: QueuedTranslationProvider | undefined,
    originalRequestCount: number,
    send: (provider: QueuedTranslationProvider, signal?: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const recordAndSend = async (provider: QueuedTranslationProvider): Promise<T> => {
      await putBatchRequestRecord({
        originalRequestCount,
        providerConfig: getLocalProviderConfig(provider),
      })
      return await send(provider, signal)
    }
    if (queueName !== "subtitles") {
      // Webpage items always carry their own provider (the batch key and the
      // cache hashes are built from it); only subtitles can arrive seedless.
      return await recordAndSend(seedProvider!)
    }
    const config = await ensureInitializedConfig()
    if (!config) {
      throw new Error("Config unavailable for subtitles translation")
    }
    return await executeWithProviderFailover({
      config,
      requireLLM: true,
      seed: seedProvider,
      signal,
      run: recordAndSend,
    })
  }

  const batchQueue = new BatchQueue<
    TranslateBatchData<TContext>,
    string,
    // The resolved provider may be nullish when nothing is selectable (the
    // `?? data.provider` fallbacks in executeBatch/executeIndividual handle
    // that), so the slot type carries it.
    QueuedTranslationProvider | null | undefined
  >({
    ...batchQueueRuntimeConfig,
    maxRetries: maxRetries ?? 3,
    enableFallbackToIndividual: true,
    // Narrow port, not the whole queue: batches that reached minItemsPerBatch
    // keep filling to maxItems/maxChars while the limiter has no free slot
    // (flushing early would only freeze their composition); below-min batches
    // ignore the gate and flush at batchDelay.
    dispatchGate: { nextDispatchEtaMs: () => requestQueue.nextDispatchEtaMs() },
    // Webpage: the min count is the dispatch trigger — a batch that reached
    // minItemsPerBatch goes at the first near dispatch slot even with window
    // left ("满足了再发", matching the queue settings' description). Subtitles
    // keep the window as their burst-compose window (see
    // DEFAULT_BATCH_DELAY_SECONDS): a look-ahead tick's cues land back to back,
    // and dispatching each at-min batch on arrival would turn every idle gate
    // into per-cue requests.
    dispatchAtMinCount: queueName === "webpage",
    getBatchKey: buildTranslationBatchKey,
    getCharacters: (data) => data.text.length,
    getDedupKey: (data) => data.hash,
    getScope: (data) => data.scope,
    // Webpage tasks never set dueAt (undefined here) — only the subtitles
    // queue's below-min batches get the deadline-based hold.
    getBatchDueAt: (data) => data.dueAt,
    isScopeCancelled,
    resolveBatchProvider:
      queueName === "subtitles"
        ? async () => {
            const config = await ensureInitializedConfig()
            if (!config) {
              return undefined
            }
            return resolveRotatingProviderRefForFeature("videoSubtitles", config, {
              requireLLM: true,
            })
          }
        : undefined,
    executeBatch: async (dataList, meta) => {
      // Subtitles: picked per batch at flush time as the *seed*, so the whole
      // batch (and its per-item fallbacks) normally goes to ONE provider — and
      // moves to the next one in the list when that provider refuses.
      // Webpage: falls through to the per-item provider the content script
      // resolved, which its cache key was built for, so it never rotates.
      const seedProvider = (await meta.provider) ?? dataList[0]!.provider
      if (queueName !== "subtitles" && !seedProvider) {
        throw new Error("No translation provider available for batch")
      }
      const hash = Sha256Hex(...dataList.map((d) => d.hash))
      const earliestScheduleAt = Math.min(...dataList.map((d) => d.scheduleAt))
      const totalCharacters = dataList.reduce((sum, d) => sum + d.text.length, 0)
      const timeoutMs = Math.min(
        30_000 + totalCharacters * BATCH_TIMEOUT_PER_CHAR_MS,
        MAX_BATCH_TIMEOUT_MS,
      )

      const batchThunk = async (signal?: AbortSignal): Promise<string[]> =>
        runWithSubtitleFailover(
          seedProvider,
          dataList.length,
          (provider, signal) => executeBatchTranslation(dataList, provider, promptResolver, signal),
          signal,
        )

      // Earliest cue deadline → request-queue priority, so a batch whose cues
      // are about to play jumps ahead of far-future prefetched batches (P7).
      const dueAts = dataList
        .map((d) => d.dueAt)
        .filter((value): value is number => value !== undefined)
      const earliestDueAt = dueAts.length > 0 ? Math.min(...dueAts) : undefined

      return requestQueue.enqueue(batchThunk, earliestScheduleAt, hash, meta.scopes, {
        timeoutMs,
        dueAt: earliestDueAt,
      })
    },
    executeIndividual: async (data, meta) => {
      const { text, langConfig, hash, scheduleAt, context, scope } = data
      const seedProvider = (await meta.provider) ?? data.provider
      const thunk = async (signal?: AbortSignal) =>
        runWithSubtitleFailover(
          seedProvider,
          1,
          (provider, signal) =>
            executeQueuedTranslation(text, langConfig, provider, promptResolver, {
              context,
              signal,
            }),
          signal,
        )
      return requestQueue.enqueue(thunk, scheduleAt, hash, scope ? [scope] : undefined)
    },
    onError: (error, context) => {
      const errorType = context.isFallback ? "Individual request" : "Batch request"
      logger.error(
        `${errorType} failed (batchKey: ${context.batchKey}, retry: ${context.retryCount}):`,
        error.message,
      )
    },
  })

  return { requestQueue, batchQueue }
}

/**
 * Load the persisted config and build the queues. Never rejects: a broken
 * storage layer degrades to DEFAULT_CONFIG (loudly logged) instead of leaving
 * every translation message rejected.
 */
async function loadQueueSetupConfig(
  queueName: "webpage" | "subtitles",
  selectConfig: (config: Config) => {
    requestQueueConfig: RequestQueueConfig
    batchQueueConfig: BatchQueueConfig
  },
): Promise<{
  requestQueueConfig: RequestQueueConfig
  batchQueueConfig: BatchQueueConfig
  configSource: "user" | "default"
}> {
  let config: Config | null = null
  try {
    config = await ensureInitializedConfig()
  } catch (error) {
    logger.error(`[translation-queues] failed to load config for ${queueName} queue`, error)
  }
  return {
    ...selectConfig(config ?? DEFAULT_CONFIG),
    configSource: config ? "user" : "default",
  }
}

/**
 * Re-apply queue config from storage on every persisted change. This replaces
 * the per-field set*QueueConfig messages: those could be dropped while the SW
 * was cold-starting (handlers used to register only after awaits), silently
 * leaving the live queue on stale values.
 */
function watchQueueConfig(
  queueName: "webpage" | "subtitles",
  queuesPromise: Promise<{
    requestQueue: RequestQueue
    batchQueue: { setBatchConfig: (config: Partial<BatchQueueRuntimeConfig>) => void }
  }>,
  selectConfig: (config: Config) => {
    requestQueueConfig: RequestQueueConfig
    batchQueueConfig: BatchQueueConfig
  },
) {
  let lastAppliedJson: string | null = null
  storage.watch<Config>(CONFIG_STORAGE_ITEM, (newConfig) => {
    if (!newConfig) return
    void queuesPromise.then(({ requestQueue, batchQueue }) => {
      try {
        const selected = selectConfig(newConfig)
        const json = JSON.stringify(selected)
        if (json === lastAppliedJson) return
        requestQueue.setQueueOptions(selected.requestQueueConfig)
        batchQueue.setBatchConfig(toBatchQueueRuntimeConfig(selected.batchQueueConfig))
        lastAppliedJson = json
        logger.info(`[translation-queues] ${queueName} queue config updated`, selected)
      } catch (error) {
        logger.error(`[translation-queues] failed to apply ${queueName} queue config change`, error)
      }
    })
  })
}

const selectWebPageQueueConfig = (config: Config) => ({
  requestQueueConfig: config.pageTranslation.requestQueueConfig,
  batchQueueConfig: config.pageTranslation.batchQueueConfig,
})

export function setUpWebPageTranslationQueue(): void {
  // Scopes whose cancel already drained the queues. Consulted by (a) the
  // enqueue handler after its cache-lookup await and (b) the batch queue's
  // retry/fallback path after its backoff sleep — both are windows where a
  // request lives in NO cancellable structure, so a cancel arriving there
  // would otherwise be lost (#1881).
  const cancelledScopes = new CancelledScopeRegistry()

  type WebTranslationPromptContext = WebPagePromptContext

  const webPromptResolver: PromptResolver<WebTranslationPromptContext> = getTranslatePrompt

  const queuesPromise = loadQueueSetupConfig("webpage", selectWebPageQueueConfig).then(
    ({ requestQueueConfig, batchQueueConfig, configSource }) =>
      createTranslationQueues<WebTranslationPromptContext>({
        requestQueueConfig,
        batchQueueConfig,
        promptResolver: webPromptResolver,
        isScopeCancelled: (scopeKey) => cancelledScopes.has(scopeKey),
        queueName: "webpage",
        configSource,
      }),
  )

  // Everything below registers in the FIRST synchronous turn of the SW: an
  // MV3 wake-triggering message can no longer be dropped while init awaits.
  watchQueueConfig("webpage", queuesPromise, selectWebPageQueueConfig)

  onMessage("enqueueTranslateRequest", async (message) => {
    const { requestQueue, batchQueue } = await queuesPromise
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
    const context: WebTranslationPromptContext = {
      webTitle: normalizePromptContextValue(webTitle),
      webDescription: normalizePromptContextValue(webDescription),
      webContent: normalizePromptContextValue(webContent),
      webSummary: normalizePromptContextValue(webSummary),
    }

    return await intakeTranslationRequest<WebTranslationPromptContext, string>({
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
      isScopeCancelled: (scopeKey) => cancelledScopes.has(scopeKey),
      readCache: (hash) => getValidatedCachedTranslation(hash, text, validateHtmlAttributeMarkers),
      route: async ({ hash, context, scope }) => {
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
          // Create thunk based on type and params
          const thunk = (signal?: AbortSignal) =>
            executeTranslate(
              text,
              langConfig,
              getLocalProviderConfig(providerRef),
              getTranslatePrompt,
              {
                textFormat,
                preserveLineBreaks,
                signal,
              },
            )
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
    const { requestQueue } = await queuesPromise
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
    cancelledScopes.markScope(scope)
    const { requestQueue, batchQueue } = await queuesPromise
    // Batch queue first so pending batches cannot flush new request-queue
    // tasks between the two drains.
    const cancelledBatch = batchQueue.cancelByScope(scope)
    const cancelledRequests = requestQueue.cancelByScope(scope)
    if (cancelledBatch + cancelledRequests > 0) {
      logger.info(
        `Cancelled ${cancelledBatch + cancelledRequests} page-translation requests (scope: ${scope})`,
      )
    }
  })

  // A closed tab can never send its cancel message — sweep every scope the
  // tab ever registered (#1881).
  browser.tabs.onRemoved.addListener((tabId) => {
    const prefix = `${tabId}:`
    cancelledScopes.markPrefix(prefix)
    void queuesPromise.then(({ requestQueue, batchQueue }) => {
      batchQueue.cancelWhere((scope) => scope.startsWith(prefix))
      requestQueue.cancelWhere((scope) => scope.startsWith(prefix))
    })
  })
}

const selectSubtitlesQueueConfig = (config: Config) => ({
  requestQueueConfig: config.videoSubtitles.requestQueueConfig,
  batchQueueConfig: config.videoSubtitles.batchQueueConfig,
})

/**
 * Set up subtitles translation queue and message handlers
 */
export function setUpSubtitlesTranslationQueue(): void {
  const queuesPromise = loadQueueSetupConfig("subtitles", selectSubtitlesQueueConfig).then(
    ({ requestQueueConfig, batchQueueConfig, configSource }) =>
      createTranslationQueues({
        requestQueueConfig,
        batchQueueConfig,
        promptResolver: getSubtitlesTranslatePrompt,
        queueName: "subtitles",
        maxRetries: 1,
        configSource,
      }),
  )

  watchQueueConfig("subtitles", queuesPromise, selectSubtitlesQueueConfig)
  watchProviderConfigForCooldownReset()

  onMessage("enqueueSubtitlesTranslation", async (message) => {
    const { requestQueue, batchQueue } = await queuesPromise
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
    const { requestQueue } = await queuesPromise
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
