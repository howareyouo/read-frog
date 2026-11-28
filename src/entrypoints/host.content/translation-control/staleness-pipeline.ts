import type { Config } from "@/types/config/config"
import { REACT_SHADOW_HOST_CLASS, SPINNER_CLASS } from "@/utils/constants/dom-labels"
import { isHTMLElement } from "@/utils/host/dom/filter"
import { walkAndLabelElement } from "@/utils/host/dom/traversal"
import {
  translateNodes,
  translateNodesBilingualMode,
} from "@/utils/host/translate/core/translation-modes"
import {
  findStaleBilingualLayoutSource,
  findStaleTranslationOnlyAnchor,
  wasNodeRemovedByExtension,
} from "@/utils/host/translate/core/translation-state"
import { cancelSpinnerAnimation } from "@/utils/host/translate/ui/spinner"
import { logger } from "@/utils/logger"
import { removeReactShadowHost } from "@/utils/react-shadow-host/create-shadow-host"
import {
  isSelfInflictedRecord,
  isWalkabilityAttributeMutation,
  WALKABILITY_ATTRIBUTES,
} from "./mutation-classifier"
import { RetranslationScheduler } from "./retranslation-scheduler"

/** Max synchronous passes of the retranslation loop per invocation. */
const MAX_REFRESH_PASSES = 3
/** Rolling budget: at most MAX_PASSES_PER_WINDOW passes per source per window. */
const RETRANSLATE_WINDOW_MS = 10_000
const MAX_PASSES_PER_WINDOW = 6
const RETRANSLATE_RETRY_DEBOUNCE_MS = 1_000

/**
 * The MutationObserver init the manager must observe with: this pipeline's
 * walkability classifier (`isWalkabilityAttributeMutation`) keys on exactly
 * these attributes, so the filter is DERIVED from the classifier's set instead
 * of being kept in sync by a comment.
 */
export const MUTATION_OBSERVER_OPTIONS: MutationObserverInit = {
  childList: true,
  subtree: true,
  characterData: true,
  attributes: true,
  attributeFilter: [...WALKABILITY_ATTRIBUTES].filter(
    (attribute): attribute is string => attribute !== null,
  ),
}

/**
 * The facts and reactions only the page manager knows: session identity, the
 * live walk, config, and the traversal side of mutation handling (new subtrees
 * and walkability flips feed viewport observation, which stays manager-owned).
 * Everything about INTERPRETING records — artifact hygiene, self-inflicted
 * classification, staleness detection and the budgeted retranslation loop —
 * lives in this module, so the rules that must judge alike can never drift
 * across files.
 */
export interface StalenessPipelineDeps {
  /**
   * Snapshot the manager's session identity. A callback whose snapshot stops
   * being `isCurrent` after any await is stale and must abort — the manager
   * bumps its session version on every start/stop.
   */
  captureSession(): { isCurrent(): boolean }
  /** The live session's walk id; null when no walk is active. */
  getWalkId(): string | null
  getConfig(): Promise<Config | null>
  /** The pending initial chunked walk, if any; record handling serializes behind it. */
  getInitialWalkDone(): Promise<void> | null
  /** An SPA-style batch inserted subtrees: register roots and walkability, then label them. */
  handleAddedSubtrees(record: MutationRecord, config: Config): void
  /** A walkability attribute flipped; the manager judges blocked→walkable and re-walks. */
  handleWalkabilityFlip(target: Node, config: Config): void
}

/**
 * The staleness → retranslation pipeline for page translation: the one place
 * that turns raw host MutationRecords into (a) detached-artifact cleanup,
 * (b) self-inflicted-vs-host classification, (c) stale-source marking, and
 * (d) budgeted, pass-capped, debounced retranslation of exactly those sources.
 * The manager keeps observer wiring and viewport/traversal reactions; every
 * rule that decides "did the host change something we translated" lives here.
 *
 * Tests drive this class through `handleRecords` with synthetic records — the
 * same interface the MutationObserver callback uses.
 */
export class StalenessPipeline {
  private readonly scheduler: RetranslationScheduler
  /** Sources with a retranslation pass in flight; guards concurrent loops. */
  private refreshingSources = new WeakSet<HTMLElement>()

  constructor(
    private readonly deps: StalenessPipelineDeps,
    scheduler: RetranslationScheduler = new RetranslationScheduler({
      windowMs: RETRANSLATE_WINDOW_MS,
      maxPassesPerWindow: MAX_PASSES_PER_WINDOW,
      retryDebounceMs: RETRANSLATE_RETRY_DEBOUNCE_MS,
    }),
  ) {
    this.scheduler = scheduler
  }

  async handleRecords(records: MutationRecord[]): Promise<void> {
    const session = this.deps.captureSession()
    const hostRecords: MutationRecord[] = []
    for (const record of records) {
      if (record.type === "childList") {
        this.cleanupDetachedTranslationArtifacts(record.removedNodes)
      }
      if (!isSelfInflictedRecord(record)) hostRecords.push(record)
    }
    if (hostRecords.length === 0) return

    // Serialize traversal-driven handling behind the initial chunked walk so
    // a mutation-path sync walk never races the sliced startup walk over the
    // same subtree. Records are static snapshots, so deferring is safe; the
    // detached-artifact cleanup above already ran promptly.
    const initialWalkDone = this.deps.getInitialWalkDone()
    if (initialWalkDone) {
      await initialWalkDone
      if (!session.isCurrent()) return
    }

    // Staleness is config-dependent (site-rule excluded subtrees are not part
    // of the compared host text), so the budgeted retranslation path and the
    // classifier judge with the same config read, in this order.
    const config = await this.deps.getConfig()
    if (!config) {
      logger.error("Global config is not initialized")
      return
    }
    if (!session.isCurrent()) return

    const staleTranslatedSources = new Set<HTMLElement>()
    // A React re-render of a long list produces many records sharing a handful
    // of targets, and each findStale* call walks all ancestors. Dedup targets
    // first so the ancestor walk runs once per unique target, not per record.
    const targetSet = new Set<Node>()
    for (const record of hostRecords) {
      const node = record.target
      targetSet.add(node.nodeType === Node.TEXT_NODE ? (node.parentElement ?? node) : node)
    }
    for (const target of targetSet) {
      const staleSource = findStaleBilingualLayoutSource(target, config)
      if (staleSource) staleTranslatedSources.add(staleSource)
      // In-place-swapped anchors (translationOnly): host re-renders such as an
      // expand/"show more" must retranslate, not stay in the source language.
      const staleAnchor = findStaleTranslationOnlyAnchor(target)
      if (staleAnchor) staleTranslatedSources.add(staleAnchor)
    }
    staleTranslatedSources.forEach((source) => {
      this.scheduler.markStale(source)
    })

    const needsTraversalHandling = hostRecords.some((record) => record.type !== "characterData")
    if (staleTranslatedSources.size === 0 && !needsTraversalHandling) return

    for (const rec of hostRecords) {
      if (rec.type === "childList") {
        this.deps.handleAddedSubtrees(rec, config)
      } else if (isWalkabilityAttributeMutation(rec)) {
        this.deps.handleWalkabilityFlip(rec.target, config)
      }
    }

    await Promise.all(
      [...staleTranslatedSources].map((source) =>
        this.retranslateChangedSource(source, config, session),
      ),
    )
  }

  /** Session teardown: cancel armed retries and drop loop state. */
  reset(): void {
    this.scheduler.reset()
    this.refreshingSources = new WeakSet()
  }

  /**
   * When the SITE removes a subtree containing our error UI or spinners, none
   * of the extension's cleanup paths run: the React root never unmounts and
   * its window.matchMedia listener + store subscription pin the detached
   * subtree forever; infinite spinner animations likewise root their targets.
   */
  private cleanupDetachedTranslationArtifacts(removedNodes: NodeList): void {
    for (const node of removedNodes) {
      if (!isHTMLElement(node) || node.isConnected) continue
      if (wasNodeRemovedByExtension(node)) continue
      if (node.classList.contains(REACT_SHADOW_HOST_CLASS)) {
        removeReactShadowHost(node)
        continue
      }
      if (!node.firstElementChild) continue
      node.querySelectorAll<HTMLElement>(`.${REACT_SHADOW_HOST_CLASS}`).forEach((host) => {
        removeReactShadowHost(host)
      })
      node.querySelectorAll<HTMLElement>(`.${SPINNER_CLASS}`).forEach((spinner) => {
        cancelSpinnerAnimation(spinner)
      })
    }
  }

  private async retranslateChangedSource(
    source: HTMLElement,
    config: Config,
    session: { isCurrent(): boolean },
  ): Promise<void> {
    const walkId = this.deps.getWalkId()
    const refreshingSources = this.refreshingSources
    if (!session.isCurrent() || !walkId || !source.isConnected || refreshingSources.has(source)) {
      return
    }

    refreshingSources.add(source)
    let handledVersion = 0
    let passes = 0
    // The source is still ours to retranslate: the session and walk that
    // scheduled this pass are the live ones and the node is still mounted.
    const isSourceLive = () =>
      session.isCurrent() && this.deps.getWalkId() === walkId && source.isConnected
    // Staleness arrived after the pass being handled, so another pass is due.
    const hasNewerStaleness = () => this.scheduler.versionOf(source) !== handledVersion
    try {
      do {
        if (!this.scheduler.consumeBudget(source)) {
          // Budget exhausted: converge later instead of looping now (#1831).
          this.scheduleRetranslateRetry(source, session)
          return
        }
        passes += 1
        handledVersion = this.scheduler.versionOf(source) ?? 0
        if (config.pageTranslation.mode === "translationOnly") {
          // Swapped-anchor staleness: translateNodes routes to the
          // translationOnly path, which restores surviving swaps first so the
          // provider sees current host text, then re-swaps. Keyed on the MODE,
          // not on anchor-state presence — a scheduled retry must never insert
          // bilingual wrappers into a translationOnly session.
          await translateNodes([source], walkId, false, config)
        } else {
          walkAndLabelElement(source, walkId, config)
          await translateNodesBilingualMode([source], walkId, config)
        }
      } while (isSourceLive() && hasNewerStaleness() && passes < MAX_REFRESH_PASSES)
      if (isSourceLive() && hasNewerStaleness()) {
        // Still dirty after the pass cap — defer the follow-up.
        this.scheduleRetranslateRetry(source, session)
      }
    } finally {
      refreshingSources.delete(source)
      if (this.scheduler.versionOf(source) === handledVersion) {
        this.scheduler.clearVersion(source)
      }
    }
  }

  private scheduleRetranslateRetry(source: HTMLElement, session: { isCurrent(): boolean }): void {
    this.scheduler.scheduleRetry(source, () => {
      void this.runScheduledRetranslate(source, session)
    })
  }

  private async runScheduledRetranslate(
    source: HTMLElement,
    session: { isCurrent(): boolean },
  ): Promise<void> {
    if (!session.isCurrent()) return
    // No pending mutation version means the source converged in the meantime.
    if (this.scheduler.versionOf(source) === undefined) return
    const config = await this.deps.getConfig()
    if (!config) return
    if (!session.isCurrent()) return
    await this.retranslateChangedSource(source, config, session)
  }
}
