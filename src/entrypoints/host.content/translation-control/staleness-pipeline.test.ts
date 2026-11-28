// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { Config } from "@/types/config/config"
import { DEFAULT_CONFIG } from "@/utils/constants/config"
import { CONTENT_WRAPPER_CLASS, REACT_SHADOW_HOST_CLASS } from "@/utils/constants/dom-labels"
import {
  type BilingualTranslationState,
  markExtensionDrivenNodeRemoval,
  registerBilingualTranslationState,
  registerTranslationOnlyAnchorState,
} from "@/utils/host/translate/core/translation-state"
import { RetranslationScheduler } from "./retranslation-scheduler"
import { StalenessPipeline, type StalenessPipelineDeps } from "./staleness-pipeline"

vi.mock("@/utils/host/translate/core/translation-modes", () => ({
  translateNodes: vi.fn().mockResolvedValue(undefined),
  translateNodesBilingualMode: vi.fn().mockResolvedValue(undefined),
}))

vi.mock("@/utils/host/dom/traversal", () => ({
  walkAndLabelElement: vi.fn(),
}))

vi.mock("@/utils/react-shadow-host/create-shadow-host", () => ({
  removeReactShadowHost: vi.fn(),
}))

vi.mock("@/utils/host/translate/ui/spinner", () => ({
  cancelSpinnerAnimation: vi.fn(),
}))

const { translateNodes, translateNodesBilingualMode } = await import(
  "@/utils/host/translate/core/translation-modes"
)
const { walkAndLabelElement } = await import("@/utils/host/dom/traversal")
const { removeReactShadowHost } = await import("@/utils/react-shadow-host/create-shadow-host")

const mockedTranslateNodes = vi.mocked(translateNodes)
const mockedTranslateBilingual = vi.mocked(translateNodesBilingualMode)

function makeRecord(
  partial: Partial<MutationRecord> & { type: MutationRecordType; target: Node },
): MutationRecord {
  return {
    addedNodes: [],
    removedNodes: [],
    attributeName: null,
    attributeNamespace: null,
    nextSibling: null,
    previousSibling: null,
    oldValue: null,
    ...partial,
  } as MutationRecord
}

function recordWithNodes(
  type: MutationRecordType,
  target: Node,
  added: Node[],
  removed: Node[],
): MutationRecord {
  return makeRecord({
    type,
    target,
    addedNodes: added as unknown as NodeList,
    removedNodes: removed as unknown as NodeList,
  })
}

function makeConfig(mode: Config["pageTranslation"]["mode"] = "bilingual"): Config {
  return { ...DEFAULT_CONFIG, pageTranslation: { ...DEFAULT_CONFIG.pageTranslation, mode } }
}

/**
 * Register a bilingual translation whose host text the page has since
 * rewritten, so the staleness finders report the layout source.
 */
function registerStaleBilingualSource(): HTMLElement {
  const layoutSource = document.createElement("p")
  const wrapper = document.createElement("span")
  wrapper.classList.add(CONTENT_WRAPPER_CLASS)
  wrapper.textContent = "TRANSLATED"
  layoutSource.appendChild(wrapper)
  document.body.appendChild(layoutSource)
  const state: BilingualTranslationState = {
    layoutSource,
    sourceTextContent: "host text",
    status: "active",
    walkId: "walk-1",
    wrapper,
    wrapperTextContent: "TRANSLATED",
  }
  registerBilingualTranslationState(state)
  // Host rewrote the source text outside the wrapper → the state goes stale.
  const hostText = document.createTextNode("site changed me")
  layoutSource.appendChild(hostText)
  return layoutSource
}

/** The characterData record a host rewrite of the stale source emits. */
function staleSourceRecord(source: HTMLElement): MutationRecord {
  return makeRecord({ type: "characterData", target: source.lastChild! })
}

function makeDeps(
  config: Config,
  overrides: Partial<StalenessPipelineDeps> = {},
): {
  deps: StalenessPipelineDeps
  setSessionCurrent: (current: boolean) => void
} {
  let sessionCurrent = true
  const deps: StalenessPipelineDeps = {
    captureSession: () => ({
      isCurrent: () => sessionCurrent,
    }),
    getWalkId: () => "walk-1",
    getConfig: async () => config,
    getInitialWalkDone: () => null,
    handleAddedSubtrees: vi.fn(),
    handleWalkabilityFlip: vi.fn(),
    ...overrides,
  }
  return { deps, setSessionCurrent: (current) => (sessionCurrent = current) }
}

beforeEach(() => {
  vi.clearAllMocks()
  document.body.innerHTML = ""
})

describe("StalenessPipeline", () => {
  describe("record routing", () => {
    it("cleans up detached extension artifacts from removed subtrees", async () => {
      const { deps } = makeDeps(makeConfig())
      const pipeline = new StalenessPipeline(deps)
      const detachedHost = document.createElement("div")
      detachedHost.classList.add(REACT_SHADOW_HOST_CLASS)

      await pipeline.handleRecords([
        recordWithNodes("childList", document.body, [], [detachedHost]),
      ])

      expect(removeReactShadowHost).toHaveBeenCalledWith(detachedHost)
    })

    it("drops records classified as self-inflicted without touching the manager", async () => {
      const { deps } = makeDeps(makeConfig())
      const pipeline = new StalenessPipeline(deps)
      const addedSpinner = document.createElement("div")
      addedSpinner.classList.add(CONTENT_WRAPPER_CLASS)
      const removedSpinner = document.createElement("div")
      removedSpinner.classList.add(CONTENT_WRAPPER_CLASS)
      markExtensionDrivenNodeRemoval(removedSpinner)

      await pipeline.handleRecords([
        recordWithNodes("childList", document.body, [addedSpinner], [removedSpinner]),
      ])

      expect(deps.handleAddedSubtrees).not.toHaveBeenCalled()
      expect(deps.handleWalkabilityFlip).not.toHaveBeenCalled()
      expect(mockedTranslateBilingual).not.toHaveBeenCalled()
    })

    it("routes added subtrees and walkability attribute flips to the manager", async () => {
      const config = makeConfig()
      const { deps } = makeDeps(config)
      const pipeline = new StalenessPipeline(deps)
      const added = document.createElement("section")
      const flipped = document.createElement("div")
      document.body.appendChild(flipped)

      await pipeline.handleRecords([
        recordWithNodes("childList", document.body, [added], []),
        makeRecord({ type: "attributes", target: flipped, attributeName: "hidden" }),
        makeRecord({ type: "characterData", target: document.createTextNode("x") }),
      ])

      expect(deps.handleAddedSubtrees).toHaveBeenCalledTimes(1)
      expect(deps.handleAddedSubtrees).toHaveBeenCalledWith(expect.anything(), config)
      expect(deps.handleWalkabilityFlip).toHaveBeenCalledWith(flipped, config)
      expect(mockedTranslateBilingual).not.toHaveBeenCalled()
    })

    it("does not route characterData-only batches to traversal handling", async () => {
      const { deps } = makeDeps(makeConfig())
      const pipeline = new StalenessPipeline(deps)

      await pipeline.handleRecords([
        makeRecord({ type: "characterData", target: document.createTextNode("x") }),
      ])

      expect(deps.handleAddedSubtrees).not.toHaveBeenCalled()
      expect(deps.handleWalkabilityFlip).not.toHaveBeenCalled()
    })
  })

  describe("staleness → retranslation", () => {
    it("retranslates a stale bilingual source through the bilingual path", async () => {
      const config = makeConfig("bilingual")
      const { deps } = makeDeps(config)
      const pipeline = new StalenessPipeline(deps)
      const source = registerStaleBilingualSource()

      await pipeline.handleRecords([staleSourceRecord(source)])

      expect(mockedTranslateBilingual).toHaveBeenCalledTimes(1)
      const [nodes, walkId, passedConfig] = mockedTranslateBilingual.mock.calls[0]!
      expect(nodes).toEqual([source])
      expect(walkId).toBe("walk-1")
      expect(passedConfig).toBe(config)
      expect(walkAndLabelElement).toHaveBeenCalledWith(source, "walk-1", config)
      expect(mockedTranslateNodes).not.toHaveBeenCalled()
    })

    it("retranslates a stale translationOnly anchor through translateNodes", async () => {
      const config = makeConfig("translationOnly")
      const { deps } = makeDeps(config)
      const pipeline = new StalenessPipeline(deps)

      const anchor = document.createElement("p")
      document.body.appendChild(anchor)
      const runNode = document.createTextNode("translated text")
      anchor.appendChild(runNode)
      registerTranslationOnlyAnchorState({
        anchor,
        attributeAdjustments: [],
        swaps: [
          {
            walkId: "walk-1",
            runNodes: [runNode],
            expectedRunText: "original text",
            items: [],
            attributeItems: [],
          },
        ],
      })
      // The host rewrote the swapped run → the record is no longer current.
      runNode.data = "host rewrote the run"

      await pipeline.handleRecords([makeRecord({ type: "characterData", target: runNode })])

      expect(mockedTranslateNodes).toHaveBeenCalledTimes(1)
      const [nodes, walkId, toggle, passedConfig] = mockedTranslateNodes.mock.calls[0]!
      expect(nodes).toEqual([anchor])
      expect(walkId).toBe("walk-1")
      expect(toggle).toBe(false)
      expect(passedConfig).toBe(config)
      expect(mockedTranslateBilingual).not.toHaveBeenCalled()
    })

    it("dedups records sharing a target into one staleness pass", async () => {
      const { deps } = makeDeps(makeConfig())
      const pipeline = new StalenessPipeline(deps)
      const source = registerStaleBilingualSource()

      await pipeline.handleRecords([staleSourceRecord(source), staleSourceRecord(source)])

      expect(mockedTranslateBilingual).toHaveBeenCalledTimes(1)
    })

    it("serializes handling behind the initial walk promise", async () => {
      const config = makeConfig()
      let resolveWalk: (() => void) | undefined
      const { deps } = makeDeps(config, {
        getInitialWalkDone: () =>
          new Promise<void>((resolve) => {
            resolveWalk = resolve
          }),
      })
      const pipeline = new StalenessPipeline(deps)
      const source = registerStaleBilingualSource()

      const handled = pipeline.handleRecords([staleSourceRecord(source)])
      expect(mockedTranslateBilingual).not.toHaveBeenCalled()

      resolveWalk?.()
      await handled
      expect(mockedTranslateBilingual).toHaveBeenCalledTimes(1)
    })

    it("aborts when the session dies while waiting for the initial walk", async () => {
      let resolveWalk: (() => void) | undefined
      const { deps, setSessionCurrent } = makeDeps(makeConfig(), {
        getInitialWalkDone: () =>
          new Promise<void>((resolve) => {
            resolveWalk = resolve
          }),
      })
      const pipeline = new StalenessPipeline(deps)
      const source = registerStaleBilingualSource()

      const handled = pipeline.handleRecords([staleSourceRecord(source)])
      setSessionCurrent(false)
      resolveWalk?.()
      await handled

      expect(mockedTranslateBilingual).not.toHaveBeenCalled()
    })

    it("aborts when the session dies during the config read", async () => {
      const config = makeConfig()
      let resolveConfig: (() => void) | undefined
      const { deps, setSessionCurrent } = makeDeps(config, {
        getConfig: () =>
          new Promise<Config>((resolve) => {
            resolveConfig = () => resolve(config)
          }),
      })
      const pipeline = new StalenessPipeline(deps)
      const source = registerStaleBilingualSource()

      const handled = pipeline.handleRecords([staleSourceRecord(source)])
      setSessionCurrent(false)
      resolveConfig?.()
      await handled

      expect(mockedTranslateBilingual).not.toHaveBeenCalled()
    })
  })

  describe("budgeting", () => {
    it("defers a second same-window staleness until the rolling budget frees up", async () => {
      const config = makeConfig()
      const { deps } = makeDeps(config)
      // One pass per 30ms window; the debounced follow-up converges once the
      // window rolls over.
      const scheduler = new RetranslationScheduler({
        windowMs: 30,
        maxPassesPerWindow: 1,
        retryDebounceMs: 5,
      })
      const pipeline = new StalenessPipeline(deps, scheduler)
      const source = registerStaleBilingualSource()

      await pipeline.handleRecords([staleSourceRecord(source)])
      expect(mockedTranslateBilingual).toHaveBeenCalledTimes(1)

      // Same rolling window: the budget is spent, so this pass is deferred.
      await pipeline.handleRecords([staleSourceRecord(source)])
      expect(mockedTranslateBilingual).toHaveBeenCalledTimes(1)

      // After the window rolls, the debounced retry converges the source.
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(mockedTranslateBilingual).toHaveBeenCalledTimes(2)
    })

    it("caps synchronous passes and defers remaining staleness", async () => {
      const config = makeConfig()
      const { deps } = makeDeps(config)
      const scheduler = new RetranslationScheduler({
        windowMs: 10_000,
        maxPassesPerWindow: 6,
        retryDebounceMs: 5,
      })
      const pipeline = new StalenessPipeline(deps, scheduler)
      const source = registerStaleBilingualSource()
      // Each pass reports fresh staleness, so the loop would run forever
      // without the pass cap (#1831).
      mockedTranslateBilingual.mockImplementation(async () => {
        scheduler.markStale(source)
      })

      await pipeline.handleRecords([staleSourceRecord(source)])

      // MAX_REFRESH_PASSES synchronous passes, then the follow-up is deferred.
      expect(mockedTranslateBilingual).toHaveBeenCalledTimes(3)
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(mockedTranslateBilingual.mock.calls.length).toBeGreaterThan(3)
    })

    it("does not run a deferred retry after the session died", async () => {
      const config = makeConfig()
      const { deps, setSessionCurrent } = makeDeps(config)
      const scheduler = new RetranslationScheduler({
        windowMs: 30,
        maxPassesPerWindow: 1,
        retryDebounceMs: 5,
      })
      const pipeline = new StalenessPipeline(deps, scheduler)
      const source = registerStaleBilingualSource()

      await pipeline.handleRecords([staleSourceRecord(source)])
      await pipeline.handleRecords([staleSourceRecord(source)])
      setSessionCurrent(false)

      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(mockedTranslateBilingual).toHaveBeenCalledTimes(1)
    })
  })
})
