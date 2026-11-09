import type { SubtitlesFragment } from "../../../types"
import { cleanCueText } from "../event-utils"
import type { YoutubeTimedText } from "../types"

/**
 * Parse standard format subtitles
 */
export function parseStandardSubtitles(events: YoutubeTimedText[] = []): SubtitlesFragment[] {
  const segments: SubtitlesFragment[] = []

  for (const { segs = [], tStartMs, dDurationMs = 0 } of events) {
    segs.forEach(({ utf8, tOffsetMs = 0 }, segIndex) => {
      segments.push({
        text: cleanCueText(utf8),
        start: tStartMs + tOffsetMs,
        // 0 marks "runs until the next seg starts".
        end: segIndex === segs.length - 1 ? tStartMs + dDurationMs : 0,
      })
    })
  }

  // A cue never overlaps the one after it.
  for (const [index, segment] of segments.entries()) {
    const next = segments[index + 1]
    if (!next) break
    if (!segment.end || segment.end > next.start) {
      segment.end = next.start
    }
  }

  return segments
}
