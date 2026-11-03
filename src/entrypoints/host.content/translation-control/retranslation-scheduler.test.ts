import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { RetranslationScheduler } from "./retranslation-scheduler"

const source = {} as HTMLElement
const otherSource = {} as HTMLElement

function makeScheduler(overrides?: {
  windowMs?: number
  maxPassesPerWindow?: number
  retryDebounceMs?: number
  now?: () => number
}): RetranslationScheduler {
  return new RetranslationScheduler({
    windowMs: overrides?.windowMs ?? 10_000,
    maxPassesPerWindow: overrides?.maxPassesPerWindow ?? 6,
    retryDebounceMs: overrides?.retryDebounceMs ?? 1_000,
    now: overrides?.now,
  })
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe("consumeBudget", () => {
  it("allows maxPassesPerWindow passes within one window, then refuses", () => {
    const scheduler = makeScheduler({ maxPassesPerWindow: 3 })
    expect(scheduler.consumeBudget(source)).toBe(true)
    expect(scheduler.consumeBudget(source)).toBe(true)
    expect(scheduler.consumeBudget(source)).toBe(true)
    expect(scheduler.consumeBudget(source)).toBe(false)
  })

  it("opens a fresh window once the rolling window elapses", () => {
    let now = 0
    const scheduler = makeScheduler({ windowMs: 1_000, maxPassesPerWindow: 1, now: () => now })
    expect(scheduler.consumeBudget(source)).toBe(true)
    // Exactly at the window edge the budget is still spent; one ms later it resets.
    now = 1_000
    expect(scheduler.consumeBudget(source)).toBe(false)
    now = 1_001
    expect(scheduler.consumeBudget(source)).toBe(true)
  })

  it("tracks budgets per source independently", () => {
    const scheduler = makeScheduler({ maxPassesPerWindow: 1 })
    expect(scheduler.consumeBudget(source)).toBe(true)
    expect(scheduler.consumeBudget(source)).toBe(false)
    expect(scheduler.consumeBudget(otherSource)).toBe(true)
  })
})

describe("staleness versions", () => {
  it("counts staleness reports per source and clears on convergence", () => {
    const scheduler = makeScheduler()
    expect(scheduler.versionOf(source)).toBeUndefined()
    scheduler.markStale(source)
    scheduler.markStale(source)
    expect(scheduler.versionOf(source)).toBe(2)
    expect(scheduler.versionOf(otherSource)).toBeUndefined()
    scheduler.clearVersion(source)
    expect(scheduler.versionOf(source)).toBeUndefined()
  })
})

describe("scheduleRetry", () => {
  it("fires the run callback once after the debounce, coalescing re-arms", () => {
    const scheduler = makeScheduler({ retryDebounceMs: 500 })
    const run = vi.fn()
    scheduler.scheduleRetry(source, run)
    scheduler.scheduleRetry(source, run)
    expect(scheduler.hasPendingRetries()).toBe(true)
    vi.advanceTimersByTime(499)
    expect(run).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(run).toHaveBeenCalledTimes(1)
    expect(scheduler.hasPendingRetries()).toBe(false)
  })

  it("keeps different sources' retries independent", () => {
    const scheduler = makeScheduler({ retryDebounceMs: 100 })
    const runA = vi.fn()
    const runB = vi.fn()
    scheduler.scheduleRetry(source, runA)
    vi.advanceTimersByTime(100)
    expect(runA).toHaveBeenCalledTimes(1)
    expect(runB).not.toHaveBeenCalled()
  })

  it("reset cancels armed retries and drops budgets and versions", () => {
    const scheduler = makeScheduler({ retryDebounceMs: 100, maxPassesPerWindow: 1 })
    const run = vi.fn()
    scheduler.scheduleRetry(source, run)
    scheduler.consumeBudget(source)
    scheduler.markStale(source)

    scheduler.reset()
    expect(scheduler.hasPendingRetries()).toBe(false)
    vi.advanceTimersByTime(100)
    expect(run).not.toHaveBeenCalled()
    expect(scheduler.versionOf(source)).toBeUndefined()
    expect(scheduler.consumeBudget(source)).toBe(true)
  })
})
