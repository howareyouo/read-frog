import type { Config } from "@/types/config/config"
import type { ProviderConfig } from "@/types/config/provider"
import { toError } from "@/utils/error/message"
import { classifyCredentialFailureOrThrow } from "@/utils/providers/credential-rotation"
import {
  getUsableFeatureProviderIds,
  getUsableLLMFeatureProviderIds,
  resolveRotatingProviderRefForFeature,
} from "@/utils/providers/feature-provider-resolver"
import {
  clearProviderCooldown,
  isProviderCoolingDown,
  markProviderCoolingDown,
  soonestCooldownRecoveryMs,
} from "@/utils/providers/provider-cooldown"
import type { SerializableProviderRef } from "@/utils/providers/provider-ref"
import { attachRequestErrorMeta, rateLimitRequestError } from "@/utils/request/retry-policy"

export type QueuedTranslationProvider = ProviderConfig | SerializableProviderRef

export function getLocalProviderConfig(provider: QueuedTranslationProvider): ProviderConfig {
  return "kind" in provider ? provider.config : provider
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
