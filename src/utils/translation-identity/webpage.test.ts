import { describe, expect, it, vi } from "vitest"
import { Sha256Hex } from "@/utils/hash"
import { prepareTranslationText } from "@/utils/host/translate/text-preparation"
import type { SerializableProviderRef } from "@/utils/providers/provider-ref"
import { buildInMemoryTranslationCacheKey, buildWebPageHashComponents } from "./webpage"

// getTranslatePrompt falls back to DEFAULT_CONFIG when the cache is empty, so
// a null config keeps the LLM path deterministic without pinning a config fixture.
vi.mock("@/utils/config/storage", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getCachedConfig: vi.fn(async () => null),
}))

const langConfig = { sourceCode: "auto", targetCode: "cmn" } as Parameters<
  typeof buildWebPageHashComponents
>[2]

const googleRef = {
  kind: "local",
  config: { provider: "google-translate" },
} as unknown as SerializableProviderRef

const microsoftRef = {
  kind: "local",
  config: { provider: "microsoft" },
} as unknown as SerializableProviderRef

const llmRef = {
  kind: "local",
  config: { provider: "openai-compatible" },
} as unknown as SerializableProviderRef

const context = {
  webTitle: "Some article",
  webDescription: "A description",
  webContent: "Body text",
  webSummary: "A summary",
}

describe("buildWebPageHashComponents", () => {
  it("keeps the canonical component order for non-LLM providers", async () => {
    const components = await buildWebPageHashComponents(
      "  Hello  ",
      googleRef,
      langConfig,
      false,
      "plain",
      false,
    )

    expect(components).toEqual([
      prepareTranslationText("  Hello  "),
      JSON.stringify(googleRef.config),
      "auto",
      "cmn",
      "textFormat:plain",
    ])
  })

  it("prefers the rotation-stable providerCacheIdentity over per-provider JSON", async () => {
    const withIdentity = await buildWebPageHashComponents(
      "Hello",
      googleRef,
      langConfig,
      false,
      "plain",
      false,
      undefined,
      "provider-set-identity",
    )
    const sameIdentityOtherProvider = await buildWebPageHashComponents(
      "Hello",
      microsoftRef,
      langConfig,
      false,
      "plain",
      false,
      undefined,
      "provider-set-identity",
    )

    // The rotating instance is a load-distribution detail, not request meaning.
    expect(withIdentity).toEqual(sameIdentityOtherProvider)
    expect(withIdentity[1]).toBe("provider-set-identity")
  })

  it("separates text formats", async () => {
    const plain = await buildWebPageHashComponents(
      "Hello",
      googleRef,
      langConfig,
      false,
      "plain",
      false,
    )
    const html = await buildWebPageHashComponents(
      "Hello",
      googleRef,
      langConfig,
      false,
      "html",
      false,
    )

    expect(plain).not.toEqual(html)
  })

  it("adds the line-break component for flagged Google requests only", async () => {
    const google = await buildWebPageHashComponents(
      "Hello",
      googleRef,
      langConfig,
      false,
      "plain",
      true,
    )
    const microsoft = await buildWebPageHashComponents(
      "Hello",
      microsoftRef,
      langConfig,
      false,
      "plain",
      true,
    )

    expect(google).toContain("preserveLineBreaks:true")
    expect(microsoft).not.toContain("preserveLineBreaks:true")
  })

  it("separates the LLM path and stamps the content-aware flag", async () => {
    const llm = await buildWebPageHashComponents("Hello", llmRef, langConfig, false, "plain", false)
    const nonLlm = await buildWebPageHashComponents(
      "Hello",
      googleRef,
      langConfig,
      false,
      "plain",
      false,
    )

    // The canonical order holds where the two paths agree: prepared text
    // first, language pair at positions 2-3. The provider slot between them
    // differs by construction (different provider configs).
    expect(llm[0]).toBe(nonLlm[0])
    expect(llm.slice(2, 4)).toEqual(nonLlm.slice(2, 4))
    expect(llm).toHaveLength(7)
    expect(llm[6]).toBe("enableAIContentAware=false")
    expect(Sha256Hex(...llm)).not.toBe(Sha256Hex(...nonLlm))
  })

  it("appends context components only when content awareness is on", async () => {
    const aware = await buildWebPageHashComponents(
      "Hello",
      llmRef,
      langConfig,
      true,
      "plain",
      false,
      context,
    )
    const unaware = await buildWebPageHashComponents(
      "Hello",
      llmRef,
      langConfig,
      false,
      "plain",
      false,
      context,
    )

    expect(aware.some((c) => c.startsWith("webTitle:"))).toBe(true)
    expect(unaware.some((c) => c.startsWith("webTitle:"))).toBe(false)
  })

  it("caps the webContent context component at 1000 characters", async () => {
    const longContent = "a".repeat(1500)
    const shorterButSamePrefix = `${"a".repeat(1000)}${"b".repeat(500)}`

    const first = await buildWebPageHashComponents(
      "Hello",
      llmRef,
      langConfig,
      true,
      "plain",
      false,
      { ...context, webContent: longContent },
    )
    const second = await buildWebPageHashComponents(
      "Hello",
      llmRef,
      langConfig,
      true,
      "plain",
      false,
      { ...context, webContent: shorterButSamePrefix },
    )

    // Characters past the cap never reach the hash, so both contexts agree.
    expect(first).toEqual(second)
    expect(first.find((c) => c.startsWith("webContent:"))).toHaveLength("webContent:".length + 1000)
  })
})

describe("buildInMemoryTranslationCacheKey", () => {
  it("keys on text, language pair, format and line-break protection", () => {
    const base = buildInMemoryTranslationCacheKey("Hello", langConfig, "plain", false, [])

    expect(base).toBe(buildInMemoryTranslationCacheKey("Hello", langConfig, "plain", false, []))
    expect(base).not.toBe(buildInMemoryTranslationCacheKey("World", langConfig, "plain", false, []))
    expect(base).not.toBe(
      buildInMemoryTranslationCacheKey(
        "Hello",
        { sourceCode: "eng", targetCode: "cmn" },
        "plain",
        false,
        [],
      ),
    )
    expect(base).not.toBe(buildInMemoryTranslationCacheKey("Hello", langConfig, "html", false, []))
    expect(base).not.toBe(buildInMemoryTranslationCacheKey("Hello", langConfig, "plain", true, []))
    expect(base).not.toBe(
      buildInMemoryTranslationCacheKey("Hello", langConfig, "plain", false, [
        "pageTitleTranslation",
      ]),
    )
  })
})
