import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { Config } from "@/types/config/config"
import { clearProviderCooldown, markProviderCoolingDown } from "@/utils/providers/provider-cooldown"
import type { SerializableProviderRef } from "@/utils/providers/provider-ref"
import {
  __resetSegmentationRouterForTests,
  getSegmentationLatencySnapshot,
  recordSegmentationFailure,
  recordSegmentationResponseTime,
  resolveFastestSegmentationProviderRef,
} from "./segmentation-provider-router"

// The router reads only `videoSubtitles.providers`, `providersConfig[].id`,
// `.enabled`, `.provider` and `.model.model` — a structural fixture cast to
// Config keeps the test on the selection/latency logic, not the full schema.
function makeConfig(
  providers: string[],
  providerConfigs: Array<{
    id: string
    enabled: boolean
    provider: string
    model?: { model: string }
  }>,
): Config {
  return {
    videoSubtitles: { providers },
    providersConfig: providerConfigs,
  } as unknown as Config
}

const llm = (id: string, model = `${id}-model`, enabled = true) => ({
  id,
  enabled,
  provider: "openai-compatible",
  model: { model },
})
const pure = (id: string, enabled = true) => ({ id, enabled, provider: "microsoft-translate" })

function refOf(config: Config, id: string): SerializableProviderRef {
  const providerConfig = config.providersConfig.find((provider) => provider.id === id)
  return { kind: "local", config: providerConfig as unknown as SerializableProviderRef["config"] }
}

const idsOver = (config: Config, calls: number): Set<string> => {
  const seen = new Set<string>()
  for (let i = 0; i < calls; i++) {
    seen.add(resolveFastestSegmentationProviderRef(config)!.config.id)
  }
  return seen
}

beforeEach(() => {
  __resetSegmentationRouterForTests()
  clearProviderCooldown()
})
afterEach(() => {
  __resetSegmentationRouterForTests()
  clearProviderCooldown()
})

describe("resolveFastestSegmentationProviderRef", () => {
  it("rotates across every candidate until three pairs have been measured", () => {
    // Nothing has been timed yet, so it cannot rank — explore the whole set.
    const config = makeConfig(["a", "b", "c", "d"], [llm("a"), llm("b"), llm("c"), llm("d")])
    expect(idsOver(config, 8)).toEqual(new Set(["a", "b", "c", "d"]))
  })

  it("restricts rotation to the fastest three pairs once enough are measured", () => {
    const config = makeConfig(["a", "b", "c", "d"], [llm("a"), llm("b"), llm("c"), llm("d")])
    recordSegmentationResponseTime(refOf(config, "a"), 300)
    recordSegmentationResponseTime(refOf(config, "b"), 100)
    recordSegmentationResponseTime(refOf(config, "c"), 200)
    recordSegmentationResponseTime(refOf(config, "d"), 800)

    // d is the slowest of four measured pairs, so it falls out of the top three.
    expect(idsOver(config, 6)).toEqual(new Set(["a", "b", "c"]))
  })

  it("keys measurements by provider id and model id", () => {
    const config = makeConfig(["a"], [llm("a", "gpt-4o-mini")])
    recordSegmentationResponseTime(refOf(config, "a"), 120)
    expect(getSegmentationLatencySnapshot()).toEqual([
      { key: "a::gpt-4o-mini", ewmaMs: 120, samples: 1, consecutiveFailures: 0 },
    ])
  })

  it("folds new samples into an EWMA so a provider that speeds up climbs the ranking", () => {
    const config = makeConfig(["a", "b", "c", "d"], [llm("a"), llm("b"), llm("c"), llm("d")])
    recordSegmentationResponseTime(refOf(config, "a"), 100)
    recordSegmentationResponseTime(refOf(config, "b"), 110)
    recordSegmentationResponseTime(refOf(config, "c"), 120)
    recordSegmentationResponseTime(refOf(config, "d"), 1000)

    for (let i = 0; i < 10; i++) {
      recordSegmentationResponseTime(refOf(config, "d"), 50)
    }

    const dState = getSegmentationLatencySnapshot().find((state) => state.key === "d::d-model")!
    expect(dState.ewmaMs!).toBeLessThan(120)
  })

  it("drops a pair that keeps failing, routing to the rest", () => {
    const config = makeConfig(["a", "b"], [llm("a"), llm("b")])
    const a = refOf(config, "a")
    recordSegmentationFailure(a)
    recordSegmentationFailure(a)
    recordSegmentationFailure(a)

    expect(idsOver(config, 4)).toEqual(new Set(["b"]))
  })

  it("keeps failing pairs as a last resort so segmentation is not starved", () => {
    const config = makeConfig(["a"], [llm("a")])
    const a = refOf(config, "a")
    for (let i = 0; i < 5; i++) {
      recordSegmentationFailure(a)
    }
    expect(resolveFastestSegmentationProviderRef(config)?.config.id).toBe("a")
  })

  it("routes around a provider that is cooling down", () => {
    markProviderCoolingDown("a", "rate-limit")
    const config = makeConfig(["a", "b"], [llm("a"), llm("b")])
    expect(idsOver(config, 4)).toEqual(new Set(["b"]))
  })

  it("returns null when the whole fleet is cooling", () => {
    markProviderCoolingDown("a", "rate-limit")
    markProviderCoolingDown("b", "rate-limit")
    const config = makeConfig(["a", "b"], [llm("a"), llm("b")])
    expect(resolveFastestSegmentationProviderRef(config)).toBeNull()
  })

  it("returns null when only pure translators are selected", () => {
    expect(resolveFastestSegmentationProviderRef(makeConfig(["p"], [pure("p")]))).toBeNull()
  })

  it("ignores non-positive or non-finite durations", () => {
    const config = makeConfig(["a"], [llm("a")])
    recordSegmentationResponseTime(refOf(config, "a"), 0)
    recordSegmentationResponseTime(refOf(config, "a"), Number.NaN)
    expect(getSegmentationLatencySnapshot()).toEqual([])
  })
})
