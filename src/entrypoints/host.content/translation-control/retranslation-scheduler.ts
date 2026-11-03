import debounce from "debounce"

type DebouncedRetry = (() => void) & { clear: () => void }

interface RetranslationBudget {
  windowStart: number
  passes: number
}

export interface RetranslationSchedulerOptions {
  /** Rolling budget window per source, in ms. */
  windowMs: number
  /** Max retranslation passes of one source per window. */
  maxPassesPerWindow: number
  /** Debounce applied to a deferred follow-up retranslation. */
  retryDebounceMs: number
  /** Injectable clock so budget windows are testable without fake timers. */
  now?: () => number
}

/**
 * The retranslation budgeting and liveness bookkeeping behind the page
 * translation manager: which translated sources have pending staleness (the
 * mutation versions), how many repair passes each source may run per rolling
 * window (#1831), and the debounced follow-up retries a budget-exhausted or
 * pass-capped source converges with later. The manager keeps the wiring —
 * what a pass actually does — while rate limiting and staleness tracking
 * live here, where they can be tested without a DOM harness.
 */
export class RetranslationScheduler {
  private readonly windowMs: number
  private readonly maxPassesPerWindow: number
  private readonly retryDebounceMs: number
  private readonly now: () => number
  private budgets = new WeakMap<HTMLElement, RetranslationBudget>()
  // Strong and enumerable so stop() can cancel in-flight retries; entries are
  // removed when a retry fires, so the set only holds armed timers.
  private pendingRetries = new Set<DebouncedRetry>()
  private retries = new WeakMap<HTMLElement, DebouncedRetry>()
  private mutationVersions = new WeakMap<HTMLElement, number>()

  constructor(options: RetranslationSchedulerOptions) {
    this.windowMs = options.windowMs
    this.maxPassesPerWindow = options.maxPassesPerWindow
    this.retryDebounceMs = options.retryDebounceMs
    this.now = options.now ?? Date.now
  }

  /** A stale source's mutation version: how many staleness reports it has pending. */
  versionOf(source: HTMLElement): number | undefined {
    return this.mutationVersions.get(source)
  }

  markStale(source: HTMLElement): void {
    const nextVersion = (this.mutationVersions.get(source) ?? 0) + 1
    this.mutationVersions.set(source, nextVersion)
  }

  clearVersion(source: HTMLElement): void {
    this.mutationVersions.delete(source)
  }

  consumeBudget(source: HTMLElement): boolean {
    const now = this.now()
    const budget = this.budgets.get(source)
    if (!budget || now - budget.windowStart > this.windowMs) {
      this.budgets.set(source, { windowStart: now, passes: 1 })
      return true
    }
    if (budget.passes >= this.maxPassesPerWindow) return false
    budget.passes += 1
    return true
  }

  /** Arm (or re-arm) the source's debounced follow-up; `run` fires after the debounce. */
  scheduleRetry(source: HTMLElement, run: () => void): void {
    let retry = this.retries.get(source)
    if (!retry) {
      const debounced = debounce(() => {
        this.pendingRetries.delete(debounced)
        run()
      }, this.retryDebounceMs) as unknown as DebouncedRetry
      retry = debounced
      this.retries.set(source, retry)
    }
    this.pendingRetries.add(retry)
    retry()
  }

  hasPendingRetries(): boolean {
    return this.pendingRetries.size > 0
  }

  /** Session teardown: cancel armed retries, then drop budgets and staleness versions. */
  reset(): void {
    this.pendingRetries.forEach((retry) => {
      retry.clear()
    })
    this.pendingRetries.clear()
    this.budgets = new WeakMap()
    this.retries = new WeakMap()
    this.mutationVersions = new WeakMap()
  }
}
