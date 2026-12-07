/**
 * A per-key round-robin cursor. Translation requests run on the same JS thread,
 * so advancing the counter is atomic with respect to dispatch — no locking is
 * needed to spread load across a rotating pool.
 *
 * One module for the three places that used to hand-roll `(prev + 1) % length`:
 * the feature-provider rotation, the intra-provider credential rotation (keys and
 * models), and the segmentation provider router. Each caller keeps its own key
 * space; the cursor only remembers where each key left off.
 */
export interface KeyedCursor<K> {
  /** Advance the cursor for `key` and return the next index in `[0, length)`, or -1 for an empty pool. */
  nextIndex(key: K, length: number): number
}

export function createKeyedCursor<K = string>(): KeyedCursor<K> {
  const counters = new Map<K, number>()
  return {
    nextIndex(key: K, length: number): number {
      if (length <= 0) return -1
      const prev = counters.get(key) ?? -1
      const next = (prev + 1) % length
      counters.set(key, next)
      return next
    },
  }
}
