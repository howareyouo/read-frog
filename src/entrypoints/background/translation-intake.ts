import type { Config } from "@/types/config/config"
import { Sha256Hex } from "@/utils/hash"
import { TranslationCancelledError } from "@/utils/request/cancellation"

/**
 * Compose the cancellation scope from the message sender and the content
 * script's session id. Building it background-side from `sender.tab.id` makes
 * cross-tab cancellation impossible by construction.
 */
export function buildTranslationScopeKey(
  sender: { tab?: { id?: number } } | undefined,
  sessionId: string | undefined,
): string | undefined {
  const tabId = sender?.tab?.id
  return typeof tabId === "number" && sessionId ? `${tabId}:${sessionId}` : undefined
}

export interface TranslationIntakeArgs<TContext, TResult> {
  text: string
  langConfig: Config["language"]
  scheduleAt: number
  context: TContext
  /**
   * Identity is computed HERE, not on the wire: the handler folds the
   * message's semantic fields into hash components and intake closes over
   * them. Anything that changes what a translation means must enter through
   * these components, or it silently misses the cache.
   */
  buildHashComponents: (context: TContext) => string[] | Promise<string[]>
  extraHashTags?: string[]
  /**
   * Cache policy: read before routing (unless forceRetranslation), write
   * after a successful route. `undefined` means a miss — callers map their
   * cache shape onto that (e.g. an empty-string translation is a miss).
   */
  readCache: (hash: string) => Promise<TResult | undefined>
  writeCache?: (hash: string, result: TResult) => Promise<void>
  shouldWriteCache?: (result: TResult) => boolean
  forceRetranslation?: boolean
  /**
   * The #1881 gate: a scope whose cancel already drained the queues must not
   * enqueue. Checked AFTER the cache read — the read's await is exactly the
   * window a cancel can slip through — and BEFORE routing, where an
   * un-drainable task would otherwise park on a dead scope.
   */
  scope?: string
  isScopeCancelled?: (scope: string) => boolean
  route: (args: { hash: string; context: TContext; scope?: string }) => Promise<TResult>
}

/**
 * The one place that owns the ORDER of intake for both translation queues:
 * identity first, cache second, cancel gate third, routing last, cache write
 * after success. Every queue handler used to re-derive this ordering by hand;
 * the invariants (identity-before-cache, the #1881 gate placement, the
 * truthy-only cache write) now live in exactly one module.
 */
export async function intakeTranslationRequest<TContext, TResult>(
  args: TranslationIntakeArgs<TContext, TResult>,
): Promise<TResult> {
  const hashComponents = await args.buildHashComponents(args.context)
  hashComponents.push(...(args.extraHashTags ?? []))
  const hash = Sha256Hex(...hashComponents)

  // Check cache first — unless the user asked for a fresh translation. The
  // existing entry is left untouched unless the fresh request succeeds below.
  if (!args.forceRetranslation) {
    const cached = await args.readCache(hash)
    if (cached !== undefined) return cached
  }

  // The cache lookup above yielded — the session's cancel may have drained
  // the queues while this intake was suspended. Enqueueing now would park an
  // undraininable task on a dead scope, so abort instead (the content side
  // swallows this error).
  if (args.scope && args.isScopeCancelled?.(args.scope)) {
    throw new TranslationCancelledError(args.scope)
  }

  const result = await args.route({ hash, context: args.context, scope: args.scope })

  if (args.writeCache && (!args.shouldWriteCache || args.shouldWriteCache(result))) {
    await args.writeCache(hash, result)
  }

  return result
}
