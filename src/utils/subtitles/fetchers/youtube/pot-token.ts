import type { CaptionTrack, PlayerData } from "./types"

export interface PotToken {
  pot: string | null
  potc: string | null
}

function readPotTokenFromUrl(url: string): PotToken | null {
  const params = new URL(url).searchParams
  const pot = params.get("pot")
  if (!pot) {
    return null
  }
  return { pot, potc: params.get("potc") }
}

export function extractPotToken(selectedTrack: CaptionTrack, playerData: PlayerData): PotToken {
  const { audioCaptionTracks, cachedTimedtextUrl } = playerData

  const matchedTrack =
    audioCaptionTracks.find((t) => t.vssId === selectedTrack.vssId) ??
    audioCaptionTracks.find(
      (t) => t.languageCode === selectedTrack.languageCode && t.kind === selectedTrack.kind,
    ) ??
    audioCaptionTracks.find((t) => t.languageCode === selectedTrack.languageCode) ??
    audioCaptionTracks[0]

  const trackToken = matchedTrack?.url ? readPotTokenFromUrl(matchedTrack.url) : null
  if (trackToken) {
    return trackToken
  }

  const cachedToken = cachedTimedtextUrl ? readPotTokenFromUrl(cachedTimedtextUrl) : null
  if (cachedToken) {
    return cachedToken
  }

  return { pot: null, potc: null }
}
