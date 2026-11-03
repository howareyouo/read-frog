import { storage } from "#imports"
import type { Config } from "@/types/config/config"
import type { ProviderConfig } from "@/types/config/provider"
import { isLLMProviderConfig } from "@/types/config/provider"
import { CONFIG_STORAGE_ITEM } from "@/utils/config/storage"
import {
  apiKeyCooldownId,
  listProviderApiKeys,
  listProviderModelIds,
  modelIdCooldownId,
} from "@/utils/providers/credential-rotation"
import { clearProviderCooldown } from "@/utils/providers/provider-cooldown"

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

export function watchProviderConfigForCooldownReset(): void {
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
