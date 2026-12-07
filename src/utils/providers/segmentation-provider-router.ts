import type { Config } from "@/types/config/config"
import { isLLMProviderConfig } from "@/types/config/provider"
import { getUsableLLMFeatureProviderIds } from "@/utils/providers/feature-provider-resolver"
import { resolveModelId } from "@/utils/providers/model-id"
import { filterCoolingDownProviders } from "@/utils/providers/provider-cooldown"
import type { SerializableProviderRef } from "@/utils/providers/provider-ref"
import { serializeProviderRef } from "@/utils/providers/provider-ref"
import { resolveProviderRefForCapability } from "@/utils/providers/provider-registry"
import { createKeyedCursor } from "./keyed-cursor"

/**
 * Route Re-segment (AI subtitle segmentation) requests to the fastest models.
 *
 * Segmentation chunks are the heavy requests — the model re-times a whole
 * window of cues in one shot — so the time to first usable cut varies a lot
 * between providers and models. Rather than rotating blind, we measure how long
 * each {@link (providerId, modelId)} pair actually took, keep a per-pair EWMA,
 * and thereafter rotate only among the fastest {@link TOP_N} pairs.
 *
 * In-memory on purpose, like the cooldown registry: the selection caller runs
 * synchronously on the content thread and cannot await storage, so the samples
 * live for the video session that produced them. Until {@link TOP_N} distinct
 * pairs have been measured the router keeps rotating over the whole candidate
 * set — it cannot rank what it has not timed.
 */

/** Pairs kept in the rotation once enough of them have been measured. */
const TOP_N = 3
/** Weight of the newest sample in the latency EWMA (mirrors the batch queue). */
const EWMA_ALPHA = 0.3
/** Consecutive failures after which a pair drops out (if another can still serve). */
const MAX_CONSECUTIVE_FAILURES = 3

interface LatencyState {
  /** EWMA of observed request durations, in milliseconds. Undefined until first success. */
  ewmaMs?: number
  /** Successful samples folded into `ewmaMs`. */
  samples: number
  /** Failures in a row; reset by the next success. */
  consecutiveFailures: number
}

/** `${providerId}::${modelId}` → measured latency and failure streak. */
const latencyStates = new Map<string, LatencyState>()

/**
 * Round-robin cursor shared across selection calls. The pool it indexes into can
 * change between calls (exploring everything, then the fastest three), but a
 * single monotonically advancing cursor is enough to spread chunks across
 * whatever the current pool is.
 */
let routerCursor = createKeyedCursor<"router">()

function nextRouterIndex(length: number): number {
  return routerCursor.nextIndex("router", length)
}

/** Stable identity for a promptable provider+model pair, or null if it has no model. */
function keyOf(ref: SerializableProviderRef): string | null {
  // Defensive on `config`: callers always pass a full ref, but a caller/ test
  // that hands in a structurally-partial ref must not crash the request path.
  const config = ref?.config
  if (!config || !isLLMProviderConfig(config)) return null
  return `${config.id}::${resolveModelId(config.model)}`
}

function latencyOf(ref: SerializableProviderRef): number {
  const key = keyOf(ref)
  const state = key === null ? undefined : latencyStates.get(key)
  return state?.ewmaMs ?? Number.POSITIVE_INFINITY
}

function failureStreakOf(ref: SerializableProviderRef): number {
  const key = keyOf(ref)
  const state = key === null ? undefined : latencyStates.get(key)
  return state?.consecutiveFailures ?? 0
}

function sampleCountOf(ref: SerializableProviderRef): number {
  const key = keyOf(ref)
  const state = key === null ? undefined : latencyStates.get(key)
  return state?.samples ?? 0
}

/**
 * Pick the next AI-segmentation provider: the fastest {@link TOP_N} measured
 * `(provider, model)` pairs, rotated. While fewer than {@link TOP_N} pairs have
 * been measured, all candidates are eligible so the router can time them first.
 *
 * Candidates come from the feature's enabled LLM providers (pure translators
 * like Microsoft/Google cannot take the segmentation prompt), minus any that are
 * cooling down from a 429/denial, minus any that have failed
 * {@link MAX_CONSECUTIVE_FAILURES} times in a row. If every candidate has been
 * dropped for failures we keep them all — an attempt is better than no attempt.
 *
 * Returns null when nothing can serve segmentation right now; callers fall back
 * to rule-based segmentation.
 */
export function resolveFastestSegmentationProviderRef(
  config: Config,
): SerializableProviderRef | null {
  const ids = getUsableLLMFeatureProviderIds(config, "videoSubtitles")
  if (ids.length === 0) return null

  const available = filterCoolingDownProviders(ids)
  if (available.length === 0) return null

  const candidates: SerializableProviderRef[] = []
  for (const id of available) {
    const resolved = resolveProviderRefForCapability("videoSubtitles", config.providersConfig, id)
    if (resolved) {
      candidates.push(serializeProviderRef(resolved.config))
    }
  }
  if (candidates.length === 0) return null

  // Drop pairs that keep failing, unless that would leave nothing to try.
  const healthy = candidates.filter((ref) => failureStreakOf(ref) < MAX_CONSECUTIVE_FAILURES)
  const pool0 = healthy.length > 0 ? healthy : candidates

  // Rank only once enough pairs have a measured latency; before that, rotate the
  // whole pool so every pair gets timed.
  const measuredCount = pool0.filter((ref) => sampleCountOf(ref) > 0).length
  const pool =
    measuredCount < TOP_N
      ? pool0
      : [...pool0].sort((a, b) => latencyOf(a) - latencyOf(b)).slice(0, TOP_N)

  const index = nextRouterIndex(pool.length)
  return index < 0 ? null : (pool[index] ?? null)
}

/**
 * Feed one observed segmentation round trip into the pair's EWMA. Called after
 * the request comes back, success or not — a slow answer is still an answer.
 * Non-positive/non-finite durations are ignored so a clock hiccup cannot poison
 * the ranking.
 */
export function recordSegmentationResponseTime(
  ref: SerializableProviderRef,
  durationMs: number,
): void {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return
  const key = keyOf(ref)
  if (key === null) return

  const previous = latencyStates.get(key)
  const ewmaMs =
    previous?.ewmaMs === undefined
      ? durationMs
      : previous.ewmaMs * (1 - EWMA_ALPHA) + durationMs * EWMA_ALPHA

  latencyStates.set(key, {
    ewmaMs,
    samples: (previous?.samples ?? 0) + 1,
    consecutiveFailures: 0,
  })
}

/** Record that a segmentation call to this pair threw, so a broken one ages out. */
export function recordSegmentationFailure(ref: SerializableProviderRef): void {
  const key = keyOf(ref)
  if (key === null) return

  const previous = latencyStates.get(key)
  latencyStates.set(key, {
    ewmaMs: previous?.ewmaMs,
    samples: previous?.samples ?? 0,
    consecutiveFailures: (previous?.consecutiveFailures ?? 0) + 1,
  })
}

export interface SegmentationLatencySnapshot {
  key: string
  ewmaMs?: number
  samples: number
  consecutiveFailures: number
}

/** Read-only view of what the router has measured, for diagnostics and tests. */
export function getSegmentationLatencySnapshot(): SegmentationLatencySnapshot[] {
  return [...latencyStates.entries()].map(([key, state]) => ({ key, ...state }))
}

/** Clear all measured state and the round-robin cursor (tests only). */
export function __resetSegmentationRouterForTests(): void {
  latencyStates.clear()
  routerCursor = createKeyedCursor<"router">()
}
