import { db } from "@/utils/db/dexie/db"
import { getCachedValue, putCachedValue } from "@/utils/db/dexie/validated-cache"
import { Sha256Hex } from "@/utils/hash"
import { logger } from "@/utils/logger"
import { getArticleSummaryPrompt } from "@/utils/prompts/summary"
import type { SerializableProviderRef } from "@/utils/providers/provider-ref"
import { getProviderCacheIdentity } from "@/utils/providers/provider-ref"
import type { RequestQueue } from "@/utils/request/request-queue"
import { cleanText, MAX_TEXT_LENGTH } from "./utils"

/** The article title is untrusted page text; bound it like the body. */
const MAX_TITLE_LENGTH = 200

/**
 * Generate a brief summary of article content for translation context.
 *
 * The same function serves the page summary and the video summary.
 */
export async function generateArticleSummary(
  title: string,
  textContent: string,
  providerRef: SerializableProviderRef,
  options: {
    signal?: AbortSignal
    generate: (
      payload: {
        providerRef: SerializableProviderRef
        instructions: string
        prompt: string
      },
      runOptions: { signal?: AbortSignal },
    ) => Promise<string>
  },
): Promise<string | null> {
  const preparedText = cleanText(textContent, MAX_TEXT_LENGTH)

  if (!preparedText) {
    return null
  }

  try {
    const { systemPrompt, prompt } = getArticleSummaryPrompt(
      cleanText(title, MAX_TITLE_LENGTH),
      preparedText,
    )

    const summary = await options.generate(
      {
        providerRef,
        instructions: systemPrompt,
        prompt,
      },
      { signal: options.signal },
    )

    const cleanedSummary = summary.trim()
    logger.info("Generated article summary:", `${cleanedSummary.slice(0, 100)}...`)

    return cleanedSummary
  } catch (error) {
    logger.error("Failed to generate article summary:", error)
    return null
  }
}

/**
 * One cached, queued summary generation for both the page summary and the
 * video summary. The two were byte-for-byte identical apart from which parts
 * went into the cache key, so the key parts are the parameter and everything
 * else — the double-check inside the thunk, the empty-string sentinel that
 * keeps a failed generation from being cached as a hit, the queue admission —
 * is shared.
 *
 * `generate` is injected because the transport (`generateTextForProviderRef`)
 * lives in the background entrypoint; this module stays entrypoint-free.
 */
export async function getOrGenerateSummary(args: {
  title: string
  textContent: string
  providerRef: SerializableProviderRef
  cacheKeyParts: string[]
  requestQueue: RequestQueue
  generate: (
    payload: {
      providerRef: SerializableProviderRef
      instructions: string
      prompt: string
    },
    runOptions: { signal?: AbortSignal },
  ) => Promise<string>
}): Promise<string | null> {
  const { title, textContent, providerRef, cacheKeyParts, requestQueue, generate } = args
  const preparedText = cleanText(textContent)
  if (!preparedText) {
    return null
  }

  const cacheKey = Sha256Hex(...cacheKeyParts, getProviderCacheIdentity(providerRef))

  const cached = await getCachedValue(db.articleSummaryCache, cacheKey, (record) => record.summary)
  if (cached) {
    logger.info("Using cached summary")
    return cached
  }

  const thunk = async (signal?: AbortSignal) => {
    const cachedAgain = await getCachedValue(
      db.articleSummaryCache,
      cacheKey,
      (record) => record.summary,
    )
    if (cachedAgain) {
      return cachedAgain
    }

    const summary = await generateArticleSummary(title, textContent, providerRef, {
      signal,
      generate,
    })
    if (!summary) {
      return ""
    }

    await putCachedValue(db.articleSummaryCache, { key: cacheKey, summary })

    logger.info("Generated and cached new summary")
    return summary
  }

  try {
    const summary = await requestQueue.enqueue(thunk, Date.now(), cacheKey)
    return summary || null
  } catch (error) {
    logger.warn("Failed to get/generate summary:", error)
    return null
  }
}
