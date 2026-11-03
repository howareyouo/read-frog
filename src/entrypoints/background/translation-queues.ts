import { browser, storage } from "#imports"
import type { Config } from "@/types/config/config"
import type { ProviderConfig } from "@/types/config/provider"
import { isLLMProviderConfig } from "@/types/config/provider"
import type { BatchQueueConfig, RequestQueueConfig } from "@/types/config/translate"
import { batchQueueConfigSchema } from "@/types/config/translate"
import type { SubtitlePromptContext, WebPagePromptContext } from "@/types/content"
import { putBatchRequestRecord } from "@/utils/batch-request-record"
import { CONFIG_STORAGE_ITEM, getCachedConfig } from "@/utils/config/storage"
import { DEFAULT_CONFIG } from "@/utils/constants/config"
import {
  BATCH_SEGMENT_LINE_PATTERN,
  joinBatchSegments,
  normalizeSegmentAnchorEscapes,
} from "@/utils/constants/prompt"
import {
  BATCH_TIMEOUT_PER_CHAR_MS,
  DEFAULT_BATCH_CONFIG,
  MAX_BATCH_TIMEOUT_MS,
} from "@/utils/constants/translate"
import { generateArticleSummary } from "@/utils/content/summary"
import { cleanText } from "@/utils/content/utils"
import { db } from "@/utils/db/dexie/db"
import { getCachedValue, putCachedValue } from "@/utils/db/dexie/validated-cache"
import { toError } from "@/utils/error/message"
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
import {
  apiKeyCooldownId,
  classifyCredentialFailureOrThrow,
  listProviderApiKeys,
  listProviderModelIds,
  modelIdCooldownId,
} from "@/utils/providers/credential-rotation"
import {
  getUsableFeatureProviderIds,
  getUsableLLMFeatureProviderIds,
  hasUsableLLMFeatureProvider,
  resolveRotatingProviderRefForFeature,
} from "@/utils/providers/feature-provider-resolver"
import {
  clearProviderCooldown,
  isProviderCoolingDown,
  markProviderCoolingDown,
  soonestCooldownRecoveryMs,
} from "@/utils/providers/provider-cooldown"
import type { SerializableProviderRef } from "@/utils/providers/provider-ref"
import {
  canProviderRefGenerateText,
  getProviderCacheIdentity,
} from "@/utils/providers/provider-ref"
import { BatchCountMismatchError, BatchQueue } from "@/utils/request/batch-queue"
import { CancelledScopeRegistry, TranslationCancelledError } from "@/utils/request/cancellation"
import { RequestQueue } from "@/utils/request/request-queue"
import { attachRequestErrorMeta, rateLimitRequestError } from "@/utils/request/retry-policy"
import { toFriendlyTranslationErrorMessage } from "@/utils/subtitles/processor/friendly-error"
import {
  buildSubtitleHashComponents,
  buildTranslationBatchKey,
  buildWebPageHashComponents,
  normalizePromptContextValue,
} from "@/utils/translation-identity"
import { generateTextForProviderRef } from "./background-stream"
import { ensureInitializedConfig } from "./config"

export type QueuedTranslationProvider = ProviderConfig | SerializableProviderRef

function getLocalProviderConfig(provider: QueuedTranslationProvider): ProviderConfig {
  return "kind" in provider ? provider.config : provider
}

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

/**
 * Parse a batch response back to per-segment translations by matching each
 * line-initial `[seg N]` anchor and realigning by N (not by position), so a
 * model that reorders or echoes anchors cannot silently shift translations
 * onto the wrong source texts.
 *
 * - No anchors at all → the model answered a single unanchored input (or
 *   dropped every anchor): return one trimmed segment and let the caller's
 *   count check turn a wrong count into a retry/per-item fallback.
 * - Anchors present but ids are not exactly 0..expectedCount-1 (missing,
 *   duplicated, out-of-range, reordered) → BatchCountMismatchError, same
 *   retry/fallback budget as a count mismatch. A contiguous in-order prefix
 *   (0..k-1) rides along as the error's `partialResults` salvage: the queue
 *   resolves those tasks directly and only re-requests the missing tail.
 */
function parseBatchResult(result: string, expectedCount: number): string[] {
  const trimmed = normalizeSegmentAnchorEscapes(result).trim()
  const anchorMatches = [...trimmed.matchAll(BATCH_SEGMENT_LINE_PATTERN)]
  if (anchorMatches.length === 0) {
    return [trimmed]
  }

  const byId = new Map<number, string>()
  anchorMatches.forEach((match, index) => {
    const id = Number(match[1])
    if (byId.has(id)) {
      throw new BatchCountMismatchError(expectedCount, anchorMatches.length, [...byId.values()])
    }
    const start = (match.index ?? 0) + match[0].length
    const nextAnchor = anchorMatches[index + 1]
    const end = nextAnchor?.index ?? trimmed.length
    byId.set(id, trimmed.slice(start, end).trim())
  })

  const ids = [...byId.keys()]
  if (ids.length === expectedCount && ids.every((id, index) => id === index)) {
    return Array.from({ length: expectedCount }, (_, id) => byId.get(id)!)
  }

  // Contiguous in-order prefix (seg 0..k-1, k < expected): the common failure
  // is a model merging the last two subtitle cues, which are mid-sentence
  // fragments, into one segment. Those k ids are still correctly aligned, so
  // salvage them and let the queue's fallback re-request only the missing
  // tail — instead of discarding k good translations and re-paying all
  // expectedCount as individual requests. Interior gaps or reordering shift
  // every later segment, so nothing is salvageable there.
  if (ids.length > 0 && ids.length < expectedCount && ids.every((id, index) => id === index)) {
    const salvaged = ids.map((id) => byId.get(id)!)
    throw new BatchCountMismatchError(expectedCount, ids.length, salvaged, salvaged)
  }

  throw new BatchCountMismatchError(
    expectedCount,
    ids.length,
    ids.map((id) => byId.get(id)!),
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

/**
 * Send one subtitles request across the feature's provider list.
 *
 * The user selected several providers so that one running out of quota is not
 * all of them running out. Until now a 429 only paused the queue and retried
 * the *same* provider — the healthy ones beside it never got a turn, and the
 * video stalled on one key's cooldown. Each refusal parks its provider for a
 * while (see `provider-cooldown`), so every retry lands somewhere else, and
 * only once the whole list has refused does the error reach the queue and pause
 * it — widened to the first recovery in the fleet rather than the last
 * provider's own guess.
 *
 * `seed` is the provider the batch was assigned at flush time; it keeps the
 * "one provider per batch" property for the common (successful) case.
 */
export async function executeWithProviderFailover<T>(args: {
  config: Config
  requireLLM: boolean
  seed?: QueuedTranslationProvider | null
  signal?: AbortSignal
  run: (provider: QueuedTranslationProvider) => Promise<T>
}): Promise<T> {
  const { config, requireLLM, signal, run } = args
  const candidates = requireLLM
    ? getUsableLLMFeatureProviderIds(config, "videoSubtitles")
    : getUsableFeatureProviderIds(config, "videoSubtitles")
  const tried = new Set<string>()
  let seed = args.seed ?? null
  let lastError: unknown

  for (;;) {
    let provider: QueuedTranslationProvider | null = null
    if (seed) {
      const seedId = getLocalProviderConfig(seed).id
      if (!tried.has(seedId) && !isProviderCoolingDown(seedId)) {
        provider = seed
      }
      seed = null
    }
    provider ??= resolveRotatingProviderRefForFeature("videoSubtitles", config, {
      requireLLM,
      excludeIds: tried,
    })
    if (!provider) break

    const providerId = getLocalProviderConfig(provider).id
    tried.add(providerId)
    try {
      const result = await run(provider)
      // Proof of recovery: drop the backoff this provider accumulated earlier.
      clearProviderCooldown(providerId)
      return result
    } catch (error) {
      const { reason, retryAfterMs } = classifyCredentialFailureOrThrow(error)
      markProviderCoolingDown(providerId, reason, retryAfterMs)
      lastError = error
    }

    // A cancelled or aborted round must not spend another provider.
    if (signal?.aborted) throw lastError
  }

  if (lastError === undefined) {
    const recoveryMs = soonestCooldownRecoveryMs(candidates)
    if (candidates.length > 0 && recoveryMs > 0) {
      // Nothing selectable, but only because the fleet is cooling: hand the
      // queue a rate-limit error so it waits for the first recovery instead of
      // failing the batch (and, for 401s, draining everything behind it).
      throw rateLimitRequestError("All subtitles providers are cooling down", recoveryMs)
    }
    throw new Error("No subtitles translation provider available")
  }

  // Widened over the whole candidate list, not just the providers this request
  // happened to burn: if another one is free in 2s, the queue should be back to
  // work in 2s.
  const recoveryMs = soonestCooldownRecoveryMs(candidates)
  if (recoveryMs > 0) {
    // The first recovery in the fleet, not the last provider's own window: the
    // retry that follows the pause will be routed to whichever one is back.
    throw attachRequestErrorMeta(toError(lastError), { retryAfterMs: recoveryMs })
  }
  throw lastError
}

/**
 * One cached, queued summary generation for both the page summary and the
 * video summary. The two were byte-for-byte identical apart from which parts
 * went into the cache key, so the key parts are the parameter and everything
 * else — the double-check inside the thunk, the empty-string sentinel that
 * keeps a failed generation from being cached as a hit, the queue admission —
 * is shared.
 */
async function getOrGenerateSummary(args: {
  title: string
  textContent: string
  providerRef: SerializableProviderRef
  cacheKeyParts: string[]
  requestQueue: RequestQueue
}): Promise<string | null> {
  const { title, textContent, providerRef, cacheKeyParts, requestQueue } = args
  const preparedText = cleanText(textContent)
  if (!preparedText) {
    return null
  }

  const cacheKey = Sha256Hex(...cacheKeyParts, getProviderCacheIdentity(providerRef))

  const cached = await getCachedValue(db.articleSummaryCache, cacheKey, (record) => record.summary)
  if (cached) {
    logger.info("Using cached summary")
    return cached
  }

  const thunk = async (signal?: AbortSignal) => {
    const cachedAgain = await getCachedValue(
      db.articleSummaryCache,
      cacheKey,
      (record) => record.summary,
    )
    if (cachedAgain) {
      return cachedAgain
    }

    const summary = await generateArticleSummary(title, textContent, providerRef, {
      signal,
      generate: (payload, runOptions) => generateTextForProviderRef(payload, runOptions),
    })
    if (!summary) {
      return ""
    }

    await putCachedValue(db.articleSummaryCache, { key: cacheKey, summary })

    logger.info("Generated and cached new summary")
    return summary
  }

  try {
    const summary = await requestQueue.enqueue(thunk, Date.now(), cacheKey)
    return summary || null
  } catch (error) {
    logger.warn("Failed to get/generate summary:", error)
    return null
  }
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

/**
 * Compose the cancellation scope from the message sender and the content
 * script's session id. Building it background-side from `sender.tab.id` makes
 * cross-tab cancellation impossible by construction.
 */
function buildTranslationScopeKey(
  sender: { tab?: { id?: number } } | undefined,
  sessionId: string | undefined,
): string | undefined {
  const tabId = sender?.tab?.id
  return typeof tabId === "number" && sessionId ? `${tabId}:${sessionId}` : undefined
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
    const hashComponents = await buildWebPageHashComponents(
      text,
      providerRef,
      { sourceCode: langConfig.sourceCode, targetCode: langConfig.targetCode },
      enableAIContentAware ?? false,
      textFormat ?? "plain",
      preserveLineBreaks ?? false,
      context,
      providerCacheIdentity,
    )
    hashComponents.push(...extraHashTags)
    const hash = Sha256Hex(...hashComponents)

    // Check cache first — unless the user asked for a fresh translation. The
    // existing entry is left untouched unless the fresh request succeeds below.
    if (!forceRetranslation) {
      const cachedTranslation = await getValidatedCachedTranslation(
        hash,
        text,
        validateHtmlAttributeMarkers,
      )
      if (cachedTranslation !== undefined) return cachedTranslation
    }

    // The cache lookup above yielded — the session's cancel may have drained
    // the queues while this handler was suspended. Enqueueing now would park
    // an undraininable task on a dead scope, so abort instead (the content
    // side swallows this error).
    if (scope && cancelledScopes.has(scope)) {
      throw new TranslationCancelledError(scope)
    }

    let result: string

    if (shouldUseBatchQueue(providerRef)) {
      const data = {
        text,
        langConfig,
        provider: providerRef,
        hash,
        scheduleAt,
        context,
        scope,
      }
      result = await batchQueue.enqueue(data)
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

    // Cache the translation result if successful
    if (result) {
      await putCachedValue(db.translationCache, { key: hash, translation: result })
    }

    return result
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

/**
 * A provider the user just edited — new key, new model, new endpoint — is a
 * different service as far as a cooldown is concerned. Without this, fixing a
 * typo'd key would still cost up to a minute of being skipped, which reads as
 * "the extension ignores what I just changed".
 *
 * Only EDITED rows are invalidated (an earlier version cleared every provider
 * on any providersConfig change, discarding cooldowns untouched rows had
 * earned). A row's entries live under its plain id AND under the composite
 * credential ids its keys/models can occupy — both the previous and the next
 * values, so a removed key's parked entry is dropped too (see
 * credential-rotation for the composite id scheme).
 */
function clearProviderCooldownEntries(
  providerId: string,
  previous: ProviderConfig | undefined,
  next: ProviderConfig | undefined,
): void {
  clearProviderCooldown(providerId)
  for (const providerConfig of [previous, next]) {
    if (!providerConfig || !isLLMProviderConfig(providerConfig)) continue
    for (const apiKey of listProviderApiKeys(providerConfig)) {
      clearProviderCooldown(apiKeyCooldownId(providerId, apiKey))
    }
    for (const modelId of listProviderModelIds(providerConfig)) {
      clearProviderCooldown(modelIdCooldownId(providerId, modelId))
    }
  }
}

function watchProviderConfigForCooldownReset(): void {
  let lastProvidersConfig: ProviderConfig[] | null = null
  storage.watch<Config>(CONFIG_STORAGE_ITEM, (newConfig) => {
    if (!newConfig?.providersConfig) return
    const nextProvidersConfig = newConfig.providersConfig
    if (lastProvidersConfig !== null) {
      const lastById = new Map(lastProvidersConfig.map((provider) => [provider.id, provider]))
      const nextById = new Map(nextProvidersConfig.map((provider) => [provider.id, provider]))
      for (const [id, lastProvider] of lastById) {
        const nextProvider = nextById.get(id)
        if (nextProvider && JSON.stringify(nextProvider) === JSON.stringify(lastProvider)) {
          continue
        }
        clearProviderCooldownEntries(id, lastProvider, nextProvider)
      }
      for (const [id, nextProvider] of nextById) {
        if (!lastById.has(id)) {
          clearProviderCooldownEntries(id, undefined, nextProvider)
        }
      }
    }
    lastProvidersConfig = nextProvidersConfig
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
    const hashComponents = await buildSubtitleHashComponents(
      text,
      useBatchQueue,
      { sourceCode: langConfig.sourceCode, targetCode: langConfig.targetCode },
      enableAIContentAware,
      context,
      subtitlesTextContent ?? "",
    )
    const hash = Sha256Hex(...hashComponents)

    const cached = await getCachedValue(db.translationCache, hash, (record) => record.translation)
    if (cached) {
      return { translation: cached }
    }

    // Anchor the urgency deadline at receive time, pulled ahead by the
    // translate lead, so the batch's hold window reflects how long the cue
    // actually has before playback minus the head start the request needs to
    // land in time.
    const dueAt = typeof startsInMs === "number" ? Date.now() + startsInMs : undefined

    try {
      let result: string
      if (useBatchQueue) {
        // Same context for the whole look-ahead window → same
        // (provider-agnostic) batchKey → the batch queue composes every
        // uncached cue in this window — and in later windows, until it fills
        // or a cue comes due — into ONE request (P4). The provider is chosen
        // per batch by resolveBatchProvider above.
        result = await batchQueue.enqueue({ text, langConfig, hash, scheduleAt, dueAt, context })
      } else {
        // Resolved INSIDE the thunk, per attempt: a provider picked at enqueue
        // time would be baked into the closure and re-tried on every retry,
        // which is the same bug the batch path had. The rotation skips
        // providers that are cooling, so a retry lands on a fresh one.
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
        result = await requestQueue.enqueue(thunk, scheduleAt, hash, undefined, { dueAt })
      }
      await putCachedValue(db.translationCache, { key: hash, translation: result })
      return { translation: result }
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
    })
  })
}
