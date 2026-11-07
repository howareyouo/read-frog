import { z } from "zod"

export interface CaptionTrack {
  baseUrl: string
  languageCode: string
  kind?: string // 'asr' = auto-generated
  vssId: string
  name?: { simpleText: string }
  trackName?: string
}

export interface AudioCaptionTrack {
  url: string // Contains pot/potc params
  vssId: string
  kind?: string
  languageCode?: string
}

export interface PlayerData {
  videoId: string
  captionTracks: CaptionTrack[]
  audioCaptionTracks: AudioCaptionTrack[]
  device: string | null
  cver: string | null
  playerState: number
  selectedTrackLanguageCode: string | null
  selectedTrackVssId: string | null
  defaultCaptionTrackIndex: number | null
  cachedTimedtextUrl: string | null
}

export const youtubeTimedTextSegSchema = z.object({
  utf8: z.string(),
  tOffsetMs: z.number().optional(),
})

export const youtubeTimedTextSchema = z.object({
  tStartMs: z.number(),
  dDurationMs: z.number().optional(),
  aAppend: z.number().optional(),
  segs: z.array(youtubeTimedTextSegSchema).optional(),
  wpWinPosId: z.number().optional(),
  wWinId: z.number().optional(),
})

export const youtubeSubtitlesResponseSchema = z.object({
  events: z.array(youtubeTimedTextSchema),
})
// Export types from schemas
export type YoutubeTimedText = z.infer<typeof youtubeTimedTextSchema>
