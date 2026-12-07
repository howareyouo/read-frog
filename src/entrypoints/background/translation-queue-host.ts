import { storage } from "#imports"
import type { Config } from "@/types/config/config"
import type {
  BatchQueueConfig,
  RequestQueueConfig,
  TranslationTextFormat,
} from "@/types/config/translate"
import { batchQueueConfigSchema } from "@/types/config/translate"
import { putBatchRequestRecord } from "@/utils/batch-request-record"
import { CONFIG_STORAGE_ITEM } from "@/utils/config/storage"
import { DEFAULT_CONFIG } from "@/utils/constants/config"
import { joinBatchSegments } from "@/utils/constants/prompt"
import {
  BATCH_TIMEOUT_PER_CHAR_MS,
  DEFAULT_BATCH_CONFIG,
  MAX_BATCH_TIMEOUT_MS,
} from "@/utils/constants/translate"
import { Sha256Hex } from "@/utils/hash"
import type { PromptResolver } from "@/utils/host/translate/api/ai"
import { executeTranslate } from "@/utils/host/translate/execute-translate"
import { logger } from "@/utils/logger"
import { resolveRotatingProviderRefForFeature } from "@/utils/providers/feature-provider-resolver"
import {
  executeWithProviderFailover,
  getLocalProviderConfig,
  type QueuedTranslationProvider,
} from "@/utils/providers/provider-failover"
import { parseBatchResult } from "@/utils/request/batch-parsing"
import { BatchQueue } from "@/utils/request/batch-queue"
import { CancelledScopeRegistry } from "@/utils/request/cancellation"
import { RequestQueue } from "@/utils/request/request-queue"
import { buildTranslationBatchKey } from "@/utils/translation-identity"
import { ensureInitializedConfig } from "./config"

/** The config subset a surface's queue setup selects from the stored config. */
export interface QueueConfigSelection {
  requestQueueConfig: RequestQueueConfig
  batchQueueConfig: BatchQueueConfig
}

async function executeQueuedTranslation<TContext>(
  text: string,
  langConfig: Config["language"],
  provider: QueuedTranslationProvider,
  promptResolver: PromptResolver<TContext>,
  options: {
    isBatch?: boolean
    context?: TContext
    textFormat?: TranslationTextFormat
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
  // is running on DEFAULT_CONFIG values (see DEFAULT_REQUEST_RATE / _CAPACITY),
  // NOT what the options page shows. Logged loudly so support reports are
  // diagnosable.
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

export type TranslationQueues<TContext> = {
  requestQueue: RequestQueue
  batchQueue: BatchQueue<
    TranslateBatchData<TContext>,
    string,
    QueuedTranslationProvider | null | undefined
  >
}

async function createTranslationQueues<TContext>(
  config: TranslationQueueSetupConfig<TContext>,
): Promise<TranslationQueues<TContext>> {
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
  async function sendWithFailover<T>(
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
        90_000 + totalCharacters * BATCH_TIMEOUT_PER_CHAR_MS,
        MAX_BATCH_TIMEOUT_MS,
      )

      const batchThunk = async (signal?: AbortSignal): Promise<string[]> =>
        sendWithFailover(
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
        sendWithFailover(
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
  selectConfig: (config: Config) => QueueConfigSelection,
): Promise<QueueConfigSelection & { configSource: "user" | "default" }> {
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
  selectConfig: (config: Config) => QueueConfigSelection,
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

export interface TranslationQueueHostOptions<TContext> {
  queueName: "webpage" | "subtitles"
  promptResolver: PromptResolver<TContext>
  selectConfig: (config: Config) => QueueConfigSelection
  maxRetries?: number
  /**
   * Own a CancelledScopeRegistry and feed it to the batch queue's
   * isScopeCancelled port. Only the webpage queue carries cancellation scopes;
   * subtitles leave it off (undefined, exactly as before).
   */
  trackScopes?: boolean
}

/**
 * Deep module: one home for a translation queue's whole lifecycle — load config,
 * build the request/batch queues, keep them in sync with stored config, and (for
 * the webpage surface) own the cancelled-scope registry that both the enqueue
 * gate and the tab-close sweep consult. Surface setups become thin adapters:
 * they pick a prompt resolver and a config selector, then wire message handlers
 * against this host.
 */
export class TranslationQueueHost<TContext = unknown> {
  private readonly cancelledScopes = new CancelledScopeRegistry()
  private readonly queuesPromise: Promise<TranslationQueues<TContext>>

  constructor(options: TranslationQueueHostOptions<TContext>) {
    const { queueName, promptResolver, selectConfig, maxRetries, trackScopes = false } = options
    this.queuesPromise = loadQueueSetupConfig(queueName, selectConfig).then(
      ({ requestQueueConfig, batchQueueConfig, configSource }) =>
        createTranslationQueues<TContext>({
          requestQueueConfig,
          batchQueueConfig,
          promptResolver,
          isScopeCancelled: trackScopes
            ? (scopeKey) => this.cancelledScopes.has(scopeKey)
            : undefined,
          queueName,
          maxRetries,
          configSource,
        }),
    )
    watchQueueConfig(queueName, this.queuesPromise, selectConfig)
  }

  queues(): Promise<TranslationQueues<TContext>> {
    return this.queuesPromise
  }

  isScopeCancelled(scopeKey: string): boolean {
    return this.cancelledScopes.has(scopeKey)
  }

  markScope(scopeKey: string): void {
    this.cancelledScopes.markScope(scopeKey)
  }

  markPrefix(scopePrefix: string): void {
    this.cancelledScopes.markPrefix(scopePrefix)
  }

  /** Drain both queues for one scope, batch first. Returns the total cancelled. */
  async cancelScope(scopeKey: string): Promise<number> {
    const { requestQueue, batchQueue } = await this.queuesPromise
    // Batch queue first so pending batches cannot flush new request-queue
    // tasks between the two drains.
    const cancelledBatch = batchQueue.cancelByScope(scopeKey)
    const cancelledRequests = requestQueue.cancelByScope(scopeKey)
    return cancelledBatch + cancelledRequests
  }

  /** A closed tab can never send its cancel message — sweep every scope it registered. */
  async cancelPrefix(scopePrefix: string): Promise<void> {
    const { requestQueue, batchQueue } = await this.queuesPromise
    batchQueue.cancelWhere((scope) => scope.startsWith(scopePrefix))
    requestQueue.cancelWhere((scope) => scope.startsWith(scopePrefix))
  }
}

export { executeQueuedTranslation }
