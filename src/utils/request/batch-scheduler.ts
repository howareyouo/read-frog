/**
 * The pure scheduling policy behind BatchQueue. Given a snapshot of the pending
 * batches, the current time and the dispatch gate's ETA, it decides which
 * batches to flush now and how long to sleep before looking again — with no
 * timers, no maps, no provider calls. The stateful parts (the round-trip EWMA
 * that sizes a margin, the pending map, the timer) stay in BatchQueue; this
 * module only owns the decision, so it can be exercised directly.
 */

// While the dispatch gate reports no free slot, re-poll it at least this often
// (the ETA shrinks as tokens refill downstream).
const MAX_GATE_POLL_MS = 1000
// Cap on a single schedule() sleep. A below-min batch with no dispatch slot to
// take may hold past its window for composition, but only up to
// MAX_COMPOSITION_HOLD_MS — the cap just keeps the timer short enough to be
// reliable across service-worker suspensions.
const MAX_HOLD_WAKE_MS = 30_000
// How long a below-min batch may keep composing past its window while the
// dispatch gate is backed up, even though its earliest item is far from due.
// Without a cap the hold lasts the whole remaining lead time, so a look-ahead
// prefetch of minutes sat untranslated until playback nearly reached it — the
// user's configured look-ahead silently did nothing whenever the provider was
// busy. Past the cap the batch flushes below-min (ignoring the gate); the
// RequestQueue still orders it by dueAt, so near cues keep their priority and
// the only cost is a smaller batch.
const MAX_COMPOSITION_HOLD_MS = 10_000

export interface SchedulerBatch {
  /** Batch identity — the Map key the caller uses to flush it. */
  key: string
  itemCount: number
  totalCharacters: number
  createdAt: number
  /** Refreshed on every arrival; the rolling-window anchor for min-count queues. */
  lastArrivalAtMs: number
  /**
   * Absolute deadline of this batch's earliest-due item, or undefined when the
   * queue carries no deadlines. The margin is applied here so every batch is
   * judged by the same round-trip reservation.
   */
  earliestDueAt?: number
}

export interface SchedulerConfig {
  maxCharactersPerBatch: number
  maxItemsPerBatch: number
  /** Effective (already clamped to maxItemsPerBatch) minimum item floor. */
  minItemsPerBatch: number
  batchDelay: number
  dispatchAtMinCount: boolean
}

export interface SchedulerInput {
  now: number
  /** ms until the downstream dispatcher could start one more request. */
  gateEtaMs: number
  batches: readonly SchedulerBatch[]
  config: SchedulerConfig
  /** Round-trip margin (ms) to reserve for a batch key (stateful in the caller). */
  getDueMarginMs: (batchKey: string) => number
}

export interface SchedulerDecision {
  flushKeys: string[]
  /** ms until the next check; may be Infinity when nothing is pending. */
  nextWakeMs: number
}

/**
 * Whether reaching minItemsPerBatch is itself a dispatch trigger. A minimum of
 * 1 is satisfied by the very first arrival, so treating it as a trigger would
 * dispatch every item alone; a floor above 1 short-circuits the window.
 */
function minCountDispatches(config: SchedulerConfig): boolean {
  return config.dispatchAtMinCount && config.minItemsPerBatch > 1
}

/**
 * The moment a batch stops composing: the batchDelay window closes, or — when
 * an item's deadline is closer — the deadline minus the round-trip margin.
 *
 * `holdForComposition` (a below-min batch with no dispatch slot to take) is the
 * only case where a far deadline keeps the batch open past its window;
 * everywhere else a deadline can only cut the wait short — and a deadline
 * already missed at batch creation cannot even do that.
 */
function batchReadyAtMs(
  batch: SchedulerBatch,
  config: SchedulerConfig,
  rollingWindow: boolean,
  dueMarginMs: number,
  holdForComposition: boolean,
): number {
  // Min-count-dispatching queues run a ROLLING compose window: it closes
  // batchDelay after the LATEST arrival, so a trickle keeps one batch
  // composing (up to the floor / size caps) instead of shipping a small
  // fragment every window. Every other queue keeps the fixed age-based window.
  const windowAnchorMs = rollingWindow ? batch.lastArrivalAtMs : batch.createdAt
  const byWindow = windowAnchorMs + config.batchDelay
  const dueDispatchMs = batch.earliestDueAt === undefined ? null : batch.earliestDueAt - dueMarginMs

  if (dueDispatchMs === null) {
    return byWindow
  }
  if (holdForComposition) {
    // Composing past the window is worth at most MAX_COMPOSITION_HOLD_MS of
    // batch age: a far deadline must not pin the batch until playback nears, or
    // the look-ahead prefetch it serves silently never happens while the
    // dispatcher is busy. The window itself still wins if it is longer.
    const holdCapMs = Math.max(byWindow, batch.createdAt + MAX_COMPOSITION_HOLD_MS)
    return Math.min(Math.max(byWindow, dueDispatchMs), holdCapMs)
  }
  // A deadline already missed at batch creation can no longer be met, so it
  // must NOT preempt the window: the cue is late either way, and waiting it out
  // lets a burst of arrivals compose into full batches. A deadline still ahead
  // of the batch keeps preempting it, to exactly the time left.
  return dueDispatchMs <= batch.createdAt ? byWindow : Math.min(byWindow, dueDispatchMs)
}

/**
 * The whole flush decision for one scheduling pass. Mirrors the previous
 * in-class loop: size-full batches always go, min-count queues send a satisfied
 * batch at the first near slot, and otherwise a batch goes once its ready time
 * passes (deadline permitting); the returned wake time is the soonest moment
 * any un-flushed batch could change status.
 */
export function decideFlushes(input: SchedulerInput): SchedulerDecision {
  const { now, gateEtaMs, batches, config, getDueMarginMs } = input
  const gateHasSlot = gateEtaMs <= config.batchDelay
  const rollingWindow = minCountDispatches(config)
  const flushKeys: string[] = []
  let nextWakeMs = Infinity

  for (const batch of batches) {
    const underMin = batch.itemCount < config.minItemsPerBatch
    const sizeFull =
      batch.itemCount >= config.maxItemsPerBatch ||
      batch.totalCharacters >= config.maxCharactersPerBatch

    // Size-full: always flush — the batch's composition is already maximal.
    // Exception: below the floor on a min-count-dispatching queue the size caps
    // never flush, because honoring the character cap would cap the batch below
    // the floor and minItemsPerBatch would never be reached.
    if (sizeFull && !(rollingWindow && underMin)) {
      flushKeys.push(batch.key)
      continue
    }

    // Min-count dispatch: a batch that reached minItemsPerBatch goes at the
    // first near dispatch slot without waiting out the rest of its window.
    if (rollingWindow && !underMin && gateHasSlot) {
      flushKeys.push(batch.key)
      continue
    }

    // A below-min batch may hold past its window for its deadline only while
    // dispatch is contended. With a free slot the hold buys nothing but late
    // subtitles.
    const holdForComposition = underMin && !gateHasSlot
    const readyAtMs = batchReadyAtMs(
      batch,
      config,
      rollingWindow,
      getDueMarginMs(batch.key),
      holdForComposition,
    )

    if (now >= readyAtMs && (underMin || gateHasSlot)) {
      flushKeys.push(batch.key)
      continue
    }

    // When to look again. A batch whose window elapsed waits on the limiter; a
    // batch held for its deadline — or holding to compose while a
    // dispatchAtMinCount dispatch waits for a slot — must wake the moment a
    // slot appears, or it sleeps through the idle capacity that makes
    // prefetching free.
    let wakeMs: number
    if (now >= readyAtMs) {
      wakeMs = Math.min(gateEtaMs - config.batchDelay, MAX_GATE_POLL_MS)
    } else if (holdForComposition || (rollingWindow && !underMin)) {
      wakeMs = Math.min(
        readyAtMs - now,
        Math.max(0, gateEtaMs - config.batchDelay),
        MAX_GATE_POLL_MS,
      )
    } else {
      wakeMs = readyAtMs - now
    }
    nextWakeMs = Math.min(nextWakeMs, Math.max(wakeMs, 0), MAX_HOLD_WAKE_MS)
  }

  return { flushKeys, nextWakeMs }
}
