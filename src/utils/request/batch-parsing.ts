import { BATCH_SEGMENT_LINE_PATTERN, normalizeSegmentAnchorEscapes } from "@/utils/constants/prompt"
import { BatchCountMismatchError } from "./batch-queue"

/**
 * Parse a batch response back to per-segment translations by matching each
 * line-initial `[seg N]` anchor and realigning by N (not by position), so a
 * model that reorders or echoes anchors cannot silently shift translations
 * onto the wrong source texts.
 *
 * - No anchors at all → the model answered a single unanchored input (or
 *   dropped every anchor): return one trimmed segment and let the caller's
 *   count check turn a wrong count into a retry/per-item fallback.
 * - Anchors present but ids are not exactly 0..expectedCount-1 (missing,
 *   duplicated, out-of-range, reordered) → BatchCountMismatchError, same
 *   retry/fallback budget as a count mismatch. A contiguous in-order prefix
 *   (0..k-1) rides along as the error's `partialResults` salvage: the queue
 *   resolves those tasks directly and only re-requests the missing tail.
 */
export function parseBatchResult(result: string, expectedCount: number): string[] {
  const trimmed = normalizeSegmentAnchorEscapes(result).trim()
  const anchorMatches = [...trimmed.matchAll(BATCH_SEGMENT_LINE_PATTERN)]
  if (anchorMatches.length === 0) {
    return [trimmed]
  }

  const byId = new Map<number, string>()
  anchorMatches.forEach((match, index) => {
    const id = Number(match[1])
    if (byId.has(id)) {
      throw new BatchCountMismatchError(expectedCount, anchorMatches.length, [...byId.values()])
    }
    const start = (match.index ?? 0) + match[0].length
    const nextAnchor = anchorMatches[index + 1]
    const end = nextAnchor?.index ?? trimmed.length
    byId.set(id, trimmed.slice(start, end).trim())
  })

  const ids = [...byId.keys()]
  const isContiguousFromZero = ids.every((id, index) => id === index)
  if (isContiguousFromZero && ids.length === expectedCount) {
    return Array.from({ length: expectedCount }, (_, id) => byId.get(id)!)
  }

  // Contiguous in-order prefix (seg 0..k-1, k < expected): the common failure
  // is a model merging the last two subtitle cues, which are mid-sentence
  // fragments, into one segment. Those k ids are still correctly aligned, so
  // salvage them and let the queue's fallback re-request only the missing
  // tail — instead of discarding k good translations and re-paying all
  // expectedCount as individual requests. Interior gaps or reordering shift
  // every later segment, so nothing is salvageable there.
  if (isContiguousFromZero && ids.length > 0 && ids.length < expectedCount) {
    const salvaged = ids.map((id) => byId.get(id)!)
    throw new BatchCountMismatchError(expectedCount, ids.length, salvaged, salvaged)
  }

  throw new BatchCountMismatchError(
    expectedCount,
    ids.length,
    ids.map((id) => byId.get(id)!),
  )
}
