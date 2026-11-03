import { describe, expect, it, vi } from "vitest"
import type { Config } from "@/types/config/config"
import type { SubtitlePromptContext } from "@/types/content"
import { Sha256Hex } from "@/utils/hash"
import { prepareTranslationText } from "@/utils/host/translate/text-preparation"
import type { SerializableProviderRef } from "@/utils/providers/provider-ref"
import {
  buildSubtitleHash,
  buildSubtitleHashComponents,
  buildSubtitlesSummaryContextHash,
} from "./subtitles"

// getSubtitlesTranslatePrompt falls back to DEFAULT_CONFIG when the cache is
// empty, so a null config keeps the LLM path deterministic without a fixture.
vi.mock("@/utils/config/storage", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getCachedConfig: vi.fn(async () => null),
}))

const langConfig = {
  sourceCode: "eng",
  targetCode: "cmn",
} as unknown as Config["language"]

const noContext: SubtitlePromptContext = {
  webTitle: null,
  webDescription: null,
  videoSummary: null,
}

const context: SubtitlePromptContext = {
  webTitle: "Video title",
  webDescription: "Video description",
  videoSummary: "Video summary",
}

describe("buildSubtitleHashComponents", () => {
  it("keeps non-LLM keys to prepared text plus the language pair", async () => {
    const components = await buildSubtitleHashComponents(
      "  Hello  ",
      false,
      langConfig,
      true,
      context,
      "transcript text",
    )

    // Provider and prompt context are deliberately absent: batches compose
    // provider-agnostically and pure translate providers take no prompt.
    expect(components).toEqual([prepareTranslationText("  Hello  "), "eng", "cmn"])
  })

  it("separates the LLM path and stamps the content-aware flag", async () => {
    const llm = await buildSubtitleHashComponents("Hello", true, langConfig, false, noContext, "")
    const nonLlm = await buildSubtitleHashComponents(
      "Hello",
      false,
      langConfig,
      false,
      noContext,
      "",
    )

    expect(llm.slice(0, 3)).toEqual(nonLlm)
    expect(llm[5]).toBe("enableAIContentAware=false")
    expect(Sha256Hex(...llm)).not.toBe(Sha256Hex(...nonLlm))
  })

  it("keeps the video summary out of the key while content awareness is off", async () => {
    const withSummary = await buildSubtitleHashComponents(
      "Hello",
      true,
      langConfig,
      false,
      { ...noContext, videoSummary: "A late-arriving summary" },
      "",
    )
    const withoutSummary = await buildSubtitleHashComponents(
      "Hello",
      true,
      langConfig,
      false,
      noContext,
      "",
    )

    // The summary only exists seconds into playback; keying on it re-translated
    // the whole opening of every video once it landed.
    expect(withSummary).toEqual(withoutSummary)
  })

  it("includes the transcript only when content awareness is on", async () => {
    const aware = await buildSubtitleHashComponents(
      "Hello",
      true,
      langConfig,
      true,
      context,
      "transcript text",
    )
    const unaware = await buildSubtitleHashComponents(
      "Hello",
      true,
      langConfig,
      false,
      context,
      "transcript text",
    )

    expect(aware.some((c) => c.startsWith("subtitlesTextContent:"))).toBe(true)
    expect(unaware.some((c) => c.startsWith("subtitlesTextContent:"))).toBe(false)
  })

  it("caps the transcript component at 1000 characters", async () => {
    const longTranscript = "a".repeat(1500)
    const sameFirst1000 = `${"a".repeat(1000)}${"b".repeat(500)}`

    const first = await buildSubtitleHashComponents(
      "Hello",
      true,
      langConfig,
      true,
      context,
      longTranscript,
    )
    const second = await buildSubtitleHashComponents(
      "Hello",
      true,
      langConfig,
      true,
      context,
      sameFirst1000,
    )

    expect(first).toEqual(second)
  })

  it("produces a stable end-to-end cue key that tracks the language pair", async () => {
    const base = await buildSubtitleHash("Hello", true, langConfig, false, noContext, "")
    const again = await buildSubtitleHash("Hello", true, langConfig, false, noContext, "")
    const otherPair = await buildSubtitleHash(
      "Hello",
      true,
      { sourceCode: "eng", targetCode: "jpn" } as unknown as Config["language"],
      false,
      noContext,
      "",
    )

    expect(again).toBe(base)
    expect(otherPair).not.toBe(base)
  })
})

describe("buildSubtitlesSummaryContextHash", () => {
  const providerRefA = {
    kind: "local",
    config: { id: "provider-a" },
  } as unknown as SerializableProviderRef
  const providerRefB = {
    kind: "local",
    config: { id: "provider-b" },
  } as unknown as SerializableProviderRef

  it("is undefined for empty transcripts", () => {
    expect(buildSubtitlesSummaryContextHash({ subtitlesTextContent: "" })).toBeUndefined()
    expect(buildSubtitlesSummaryContextHash({ subtitlesTextContent: "   " })).toBeUndefined()
  })

  it("is deterministic and separates summary caches per provider", () => {
    const base = buildSubtitlesSummaryContextHash(
      { subtitlesTextContent: "transcript" },
      providerRefA,
    )

    expect(base).toBe(
      buildSubtitlesSummaryContextHash({ subtitlesTextContent: "transcript" }, providerRefA),
    )
    expect(base).not.toBe(
      buildSubtitlesSummaryContextHash({ subtitlesTextContent: "transcript" }, providerRefB),
    )
    expect(base).not.toBe(buildSubtitlesSummaryContextHash({ subtitlesTextContent: "transcript" }))
  })
})
