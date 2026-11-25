import type { Config } from "@/types/config/config"
import {
  isDontWalkIntoAndDontTranslateAsChildElement,
  isHTMLElement,
  isTranslatedWrapperNode,
} from "../../dom/filter"
import { childNodeIndexOf } from "../../dom/node"
import { walkRootChildTextNodes, walkTextNodes } from "../dom/text-collection"

export interface TextSplitRecord {
  source: Text
  parent: Node
  originalValue: string
  createdTails: Text[]
  sourceValueAfterSplit: string
  tailValuesAfterSplit: string[]
}

export interface VirtualParagraphSourceSnapshot {
  source: Text | HTMLElement
  parent: Node | null
  value: string
}

interface VirtualParagraphWrapperPlacement {
  parent: Node
  previousSibling: ChildNode | null
  nextSibling: ChildNode | null
}

export interface VirtualParagraphGroup {
  id: string
  walkId: string
  status: "active" | "disposing" | "disposed"
  layoutSource: HTMLElement
  wrappers: Set<HTMLElement>
  splitRecords: TextSplitRecord[]
  sourceSnapshots: VirtualParagraphSourceSnapshot[]
  sourceTextContent: string
  wrapperPlacements: Map<HTMLElement, VirtualParagraphWrapperPlacement>
}

export interface BilingualTranslationState {
  layoutSource: HTMLElement
  sourceTextContent: string
  status: "active" | "disposed"
  walkId: string
  wrapper: HTMLElement | null
  // Expected wrapper.textContent right after the translated node is appended.
  // null during construction and for error-UI wrappers — in-wrapper mutation
  // records then stay classified self-inflicted (#1831). Set only on the
  // successful-insertion path; a later divergence means the SITE rewrote our
  // wrapper content (truncation scripts, normalizers) and the translation must
  // be repaired instead of silently staying corrupted (#1918).
  wrapperTextContent: string | null
}

// State management for translation operations
export const translatingNodes = new WeakSet<ChildNode>()
// Original ChildNode objects a translationOnly wrapper displaced, keyed by that
// wrapper. Restore re-inserts these SAME node objects at the wrapper's position
// (node-identity restore) — never an ancestor innerHTML rewrite, which destroys
// framework-owned node identity and untouched sibling content (#1846).
// WeakMap so a wrapper deleted by the site (SPA re-renders) releases its
// retained originals instead of pinning them for the page's lifetime.
const translationOnlyOriginalNodes = new WeakMap<HTMLElement, ChildNode[]>()

export function registerTranslationOnlyOriginals(wrapper: HTMLElement, nodes: ChildNode[]): void {
  translationOnlyOriginalNodes.set(wrapper, nodes)
}

export function takeTranslationOnlyOriginals(wrapper: HTMLElement): ChildNode[] | undefined {
  const nodes = translationOnlyOriginalNodes.get(wrapper)
  if (nodes) translationOnlyOriginalNodes.delete(wrapper)
  return nodes
}

// ---- In-place text swap state (translationOnly preferred strategy) ----
// A successful swap leaves NO wrapper in the DOM: the site's own text nodes
// hold the translated values. The anchor element (the swapped run's parent)
// carries TRANSLATION_ONLY_ATTRIBUTE as the queryable handle and this WeakMap
// holds the restore payload.

export interface TranslationOnlySwapItem {
  node: Text
  originalValue: string
  translatedValue: string
}

// Human-visible attributes the provider translated (title, alt, …) — swapped
// on the source element alongside its text, restored with the same guard.
export interface TranslationOnlySwapAttributeItem {
  element: Element
  name: string
  originalValue: string | null
  translatedValue: string
}

export interface TranslationOnlySwapRecord {
  walkId: string
  // The run's top-level nodes at swap time. Staleness is judged per record
  // against exactly these nodes — NEVER against an anchor-wide text aggregate,
  // which would couple the record to unrelated nested content (a descendant
  // anchor registering/unregistering, a sibling run's fallback displacement)
  // and produce permanent false staleness (adversarial-review finding).
  runNodes: ChildNode[]
  // Aggregate run text right after our swap wrote it; host deviation means
  // this run needs retranslation (expand/"show more" re-renders).
  expectedRunText: string
  items: TranslationOnlySwapItem[]
  attributeItems: TranslationOnlySwapAttributeItem[]
}

export interface TranslationOnlyAnchorState {
  anchor: HTMLElement
  // Attribute values before we touched the anchor (dir/lang/marker), restored
  // guardedly when the last swap is undone.
  attributeAdjustments: { name: string; previousValue: string | null }[]
  swaps: TranslationOnlySwapRecord[]
  // Set only on a virtual-paragraph anchor: the Text cuts that turned the
  // container's blank-line paragraphs into per-unit runs. Rejoined when the
  // generation ends, AFTER its swaps are restored — restoreTextSplit compares
  // the rejoined value against the original, so translated text still in place
  // would make it refuse.
  splitRecords?: TextSplitRecord[]
  // Present from the moment a virtual-paragraph generation starts until a full
  // restore ends it, and bumped for each new one. Three jobs: the anchor must
  // not finalize mid-generation (units anchor their own records on descendants,
  // so `swaps` is legitimately empty in between); a unit's late provider
  // response can tell whether its generation is still the current one; and,
  // once the units have settled, this is the only durable sign that the
  // container is segmented at all — a generation whose units are whole
  // elements registers every record on a descendant and may cut nothing, so
  // neither `swaps` nor `splitRecords` can answer that question.
  virtualGeneration?: number
}

const translationOnlyAnchorStates = new WeakMap<HTMLElement, TranslationOnlyAnchorState>()

function collectRunText(node: Node, parts: string[]): void {
  walkTextNodes(
    node,
    (child) => child instanceof HTMLElement && !isTranslatedWrapperNode(child),
    (textNode) => {
      if (textNode.data.trim()) parts.push(textNode.data)
    },
  )
}

/** Aggregate comparable text of a swap record's run, in document order. */
export function collectTranslationOnlyRunText(runNodes: readonly ChildNode[]): string {
  const parts: string[] = []
  for (const node of runNodes) collectRunText(node, parts)
  return parts.join("")
}

export function refreshTranslationOnlySwapRecordExpectedText(
  record: TranslationOnlySwapRecord,
): void {
  record.expectedRunText = collectTranslationOnlyRunText(
    record.runNodes.filter((node) => node.isConnected),
  )
}

export function isTranslationOnlySwapRecordCurrent(record: TranslationOnlySwapRecord): boolean {
  if (record.runNodes.some((node) => !node.isConnected)) return false
  return collectTranslationOnlyRunText(record.runNodes) === record.expectedRunText
}

/**
 * Nearest ancestor anchor one of whose swapped runs the host changed — the
 * translationOnly counterpart of findStaleBilingualLayoutSource. Feeds the
 * same budgeted retranslation pipeline so expand/"show more" re-renders get
 * translated instead of staying in the source language.
 */
export function findStaleTranslationOnlyAnchor(node: Node): HTMLElement | undefined {
  let current = node.nodeType === Node.ELEMENT_NODE ? (node as HTMLElement) : node.parentElement
  while (current) {
    const state = translationOnlyAnchorStates.get(current)
    if (
      state?.anchor.isConnected &&
      state.swaps.some((record) => !isTranslationOnlySwapRecordCurrent(record))
    ) {
      return current
    }
    current = current.parentElement
  }
  return undefined
}

/** A record every one of whose nodes the host disconnected: nothing restorable. */
export function isTranslationOnlySwapRecordDead(record: TranslationOnlySwapRecord): boolean {
  return (
    record.runNodes.every((node) => !node.isConnected) &&
    record.items.every((item) => !item.node.isConnected)
  )
}

export function swapRecordIntersectsNodes(
  record: TranslationOnlySwapRecord,
  nodes: readonly ChildNode[],
  boundary?: Node,
): boolean {
  if (nodes.length === 0) return false
  // nodeSet holds every target node plus all of its ancestors. A swap node
  // intersects the targets iff it is an ancestor, a descendant, or the same
  // node as some target — and all three reduce to "a node in the target-or-
  // ancestor chain lands in nodeSet". Building it once is O(nodes·depth); each
  // swap-node test then walks its own ancestor chain (O(depth)), replacing the
  // original O(nodes·subtree) `contains` probe per candidate.
  //
  // `boundary` is the anchor the records live on. Every run on one anchor
  // shares it, so the walk must stop below it: letting it reach the anchor
  // (and everything above) would declare sibling runs intersecting — a
  // virtual-paragraph unit's swap then dropped the other units' restore
  // records, leaving them unrestorable on toggle.
  const collectInto = (node: Node, into: Set<Node>) => {
    let current: Node | null = node
    while (current && current !== boundary) {
      into.add(current)
      current = current.parentNode
    }
  }
  const nodeSet = new Set<Node>()
  for (const node of nodes) {
    collectInto(node, nodeSet)
  }
  const intersects = (candidate: ChildNode): boolean => {
    let current: Node | null = candidate
    while (current && current !== boundary) {
      if (nodeSet.has(current)) return true
      current = current.parentNode
    }
    return false
  }
  return record.runNodes.some(intersects) || record.items.some((item) => intersects(item.node))
}

export function dropTranslationOnlySwapRecords(
  state: TranslationOnlyAnchorState,
  records: readonly TranslationOnlySwapRecord[],
): void {
  if (records.length === 0) return
  const dropSet = new Set(records)
  state.swaps = state.swaps.filter((record) => !dropSet.has(record))
}

export function getTranslationOnlyAnchorState(
  anchor: HTMLElement,
): TranslationOnlyAnchorState | undefined {
  return translationOnlyAnchorStates.get(anchor)
}

export function registerTranslationOnlyAnchorState(state: TranslationOnlyAnchorState): void {
  translationOnlyAnchorStates.set(state.anchor, state)
}

export function unregisterTranslationOnlyAnchorState(anchor: HTMLElement): void {
  translationOnlyAnchorStates.delete(anchor)
}

// Extension-written text-node values, so the mutation observer can classify
// characterData records from in-place swaps/restores as self-inflicted. Value
// comparison rather than membership: a later SITE write to the same node must
// still count as a host mutation.
const extensionDrivenCharacterData = new WeakMap<Node, string>()

export function markExtensionDrivenCharacterData(node: Node, writtenValue: string): void {
  extensionDrivenCharacterData.set(node, writtenValue)
}

export function wasCharacterDataChangeExtensionDriven(node: Node): boolean {
  const written = extensionDrivenCharacterData.get(node)
  return written !== undefined && written === (node as CharacterData).data
}

// ---- Per-layout-source registries ----
// Bilingual translation states and virtual-paragraph groups keep the same
// triplet: entries keyed by their layout source, keyed again by each inserted
// wrapper, plus a pending set. Filtering can await storage before wrappers are
// inserted; keep only that short-lived pre-insertion window enumerable so a
// global stop can cancel it.

interface TranslationRegistry<T> {
  getSource(source: HTMLElement): T | undefined
  getWrapper(wrapper: HTMLElement): T | undefined
  setSource(source: HTMLElement, entry: T): void
  setWrapper(wrapper: HTMLElement, entry: T): void
  // A replacement state may already be registered under the same key when an
  // old state is unregistered — delete only while the entry is still the one
  // registered there.
  deleteSourceIfCurrent(source: HTMLElement, entry: T): void
  deleteWrapperIfCurrent(wrapper: HTMLElement, entry: T): void
  addToPending(entry: T): void
  claimPending(entry: T): void
  isPending(entry: T): boolean
  getPending(): T[]
}

function createRegistry<T>(): TranslationRegistry<T> {
  const bySource = new WeakMap<HTMLElement, T>()
  const byWrapper = new WeakMap<HTMLElement, T>()
  const pending = new Set<T>()
  return {
    getSource: (source) => bySource.get(source),
    getWrapper: (wrapper) => byWrapper.get(wrapper),
    setSource: (source, entry) => {
      bySource.set(source, entry)
    },
    setWrapper: (wrapper, entry) => {
      byWrapper.set(wrapper, entry)
    },
    deleteSourceIfCurrent: (source, entry) => {
      if (bySource.get(source) === entry) bySource.delete(source)
    },
    deleteWrapperIfCurrent: (wrapper, entry) => {
      if (byWrapper.get(wrapper) === entry) byWrapper.delete(wrapper)
    },
    addToPending: (entry) => {
      pending.add(entry)
    },
    claimPending: (entry) => {
      pending.delete(entry)
    },
    isPending: (entry) => pending.has(entry),
    getPending: () => [...pending],
  }
}

const bilingualRegistry = createRegistry<BilingualTranslationState>()
const virtualParagraphRegistry = createRegistry<VirtualParagraphGroup>()

export function registerVirtualParagraphGroup(group: VirtualParagraphGroup): void {
  virtualParagraphRegistry.setSource(group.layoutSource, group)
  virtualParagraphRegistry.addToPending(group)
  group.wrappers.forEach((wrapper) => virtualParagraphRegistry.setWrapper(wrapper, group))
}

export function markVirtualParagraphGroupInserted(group: VirtualParagraphGroup): void {
  virtualParagraphRegistry.claimPending(group)
  group.wrapperPlacements.clear()
  for (const wrapper of group.wrappers) {
    if (!wrapper.parentNode) continue
    group.wrapperPlacements.set(wrapper, {
      parent: wrapper.parentNode,
      previousSibling: wrapper.previousSibling,
      nextSibling: wrapper.nextSibling,
    })
  }
}

export function getPendingVirtualParagraphGroups(): VirtualParagraphGroup[] {
  return virtualParagraphRegistry.getPending()
}

function collectHostText(
  layoutSource: HTMLElement,
  excludedWrappers: ReadonlySet<HTMLElement>,
  config: Config,
): string {
  let text = ""
  walkRootChildTextNodes(
    layoutSource,
    (child) =>
      // Skip ALL extension translation wrappers, not only this state's own:
      // a descendant state's wrapper inside an ancestor source otherwise counts
      // as a host-text change and keeps the ancestor permanently stale (#1831).
      !excludedWrappers.has(child as HTMLElement) &&
      !isTranslatedWrapperNode(child) &&
      // Site-rule excluded subtrees are not translated, so the site editing
      // them is not a host change of what we translated.
      !(isHTMLElement(child) && isDontWalkIntoAndDontTranslateAsChildElement(child, config)),
    (textNode) => {
      text += textNode.data
    },
  )
  return text
}

const EMPTY_WRAPPER_SET: ReadonlySet<HTMLElement> = new Set()

// Removals we initiate must not be mistaken for host-page mutations by the
// page MutationObserver, while genuine site-driven removals of our wrappers
// must keep triggering retranslation (#1831). Membership is checked, never
// consumed — duplicate observers may deliver the same removal record.
const extensionDrivenRemovals = new WeakSet<Node>()

export function markExtensionDrivenNodeRemoval(node: Node): void {
  extensionDrivenRemovals.add(node)
}

export function wasNodeRemovedByExtension(node: Node): boolean {
  return extensionDrivenRemovals.has(node)
}

/**
 * Source-text snapshot that matches what collectHostText will see later.
 * Raw `layoutSource.textContent` would include descendant wrapper text and
 * make the staleness comparison asymmetric.
 */
export function collectSourceTextExcludingWrappers(
  layoutSource: HTMLElement,
  config: Config,
): string {
  return collectHostText(layoutSource, EMPTY_WRAPPER_SET, config)
}

export function registerBilingualTranslationState(state: BilingualTranslationState): void {
  bilingualRegistry.setSource(state.layoutSource, state)
  if (state.wrapper) bilingualRegistry.setWrapper(state.wrapper, state)
  else bilingualRegistry.addToPending(state)
}

export function attachBilingualTranslationWrapper(
  state: BilingualTranslationState,
  wrapper: HTMLElement,
): void {
  if (state.status !== "active" || bilingualRegistry.getSource(state.layoutSource) !== state) {
    return
  }
  bilingualRegistry.claimPending(state)
  state.wrapper = wrapper
  bilingualRegistry.setWrapper(wrapper, state)
}

export function getPendingBilingualTranslationStates(): BilingualTranslationState[] {
  return bilingualRegistry.getPending()
}

export function getBilingualTranslationStateForSource(
  source: HTMLElement,
): BilingualTranslationState | undefined {
  return bilingualRegistry.getSource(source)
}

export function getBilingualTranslationStateForWrapper(
  wrapper: HTMLElement,
): BilingualTranslationState | undefined {
  return bilingualRegistry.getWrapper(wrapper)
}

export function unregisterBilingualTranslationState(state: BilingualTranslationState): void {
  bilingualRegistry.claimPending(state)
  bilingualRegistry.deleteSourceIfCurrent(state.layoutSource, state)
  if (state.wrapper) bilingualRegistry.deleteWrapperIfCurrent(state.wrapper, state)
  state.status = "disposed"
}

// Capitulation counter for wrapper-content fights (#1918): a site script that
// deterministically rewrites our wrapper content (NBSP normalizers, truncation
// scripts) would otherwise loop the budgeted retranslation forever — the
// budget bounds the RATE, never the duration. Keyed by layoutSource so the
// count survives state replacement across repairs; NOT reset on repair
// success, only on genuine host-content changes (a reset on repair would
// re-arm the infinite fight).
const wrapperTamperRepairCounts = new WeakMap<HTMLElement, number>()

/** Repair attempts before adopting the site's wrapper content as expected. */
export const MAX_WRAPPER_TAMPER_REPAIRS = 3

export function countWrapperTamperRepair(layoutSource: HTMLElement): number {
  const next = (wrapperTamperRepairCounts.get(layoutSource) ?? 0) + 1
  wrapperTamperRepairCounts.set(layoutSource, next)
  return next
}

export function resetWrapperTamperRepairs(layoutSource: HTMLElement): void {
  wrapperTamperRepairCounts.delete(layoutSource)
}

/**
 * True when the ONLY defect is that the wrapper's content diverged from the
 * post-insertion snapshot: registration, connectivity, containment and host
 * text are all intact. This is the signature of a site-side rewrite of our
 * wrapper content (#1918) — distinguishable from genuine host-content
 * changes, which must always retranslate (and reset the capitulation count).
 */
export function isBilingualWrapperContentTampered(
  state: BilingualTranslationState,
  config: Config,
): boolean {
  return (
    state.status === "active" &&
    bilingualRegistry.getSource(state.layoutSource) === state &&
    state.layoutSource.isConnected &&
    state.wrapper !== null &&
    bilingualRegistry.getWrapper(state.wrapper) === state &&
    state.wrapper.isConnected &&
    state.layoutSource.contains(state.wrapper) &&
    state.wrapperTextContent !== null &&
    state.wrapper.textContent !== state.wrapperTextContent &&
    collectHostText(state.layoutSource, new Set([state.wrapper]), config) ===
      state.sourceTextContent
  )
}

export function isBilingualTranslationStateCurrent(
  state: BilingualTranslationState,
  config: Config,
): boolean {
  if (
    state.status !== "active" ||
    bilingualRegistry.getSource(state.layoutSource) !== state ||
    !state.layoutSource.isConnected
  ) {
    return false
  }

  if (state.wrapper === null) {
    return (
      bilingualRegistry.isPending(state) &&
      collectHostText(state.layoutSource, EMPTY_WRAPPER_SET, config) === state.sourceTextContent
    )
  }

  return (
    bilingualRegistry.getWrapper(state.wrapper) === state &&
    state.wrapper.isConnected &&
    state.layoutSource.contains(state.wrapper) &&
    collectHostText(state.layoutSource, new Set([state.wrapper]), config) ===
      state.sourceTextContent &&
    // Wrapper-content integrity: a site rewriting text INSIDE our wrapper
    // (truncation scripts, normalizers) must read as stale so the budgeted
    // retranslation pipeline repairs it (#1918). Exact compare, consistent
    // with collectHostText/expectedRunText. Last conjunct: cheapest exit
    // paths first.
    (state.wrapperTextContent === null || state.wrapper.textContent === state.wrapperTextContent)
  )
}

export function findStaleBilingualLayoutSource(node: Node, config: Config): HTMLElement | undefined {
  let current = node.nodeType === Node.ELEMENT_NODE ? (node as HTMLElement) : node.parentElement
  while (current) {
    const virtualGroup = virtualParagraphRegistry.getSource(current)
    if (virtualGroup && !isVirtualParagraphGroupCurrent(virtualGroup, config)) return current

    const bilingualState = bilingualRegistry.getSource(current)
    if (bilingualState && !isBilingualTranslationStateCurrent(bilingualState, config)) return current
    current = current.parentElement
  }
  return undefined
}

export function registerVirtualParagraphWrapper(
  group: VirtualParagraphGroup,
  wrapper: HTMLElement,
): void {
  if (
    group.status !== "active" ||
    virtualParagraphRegistry.getSource(group.layoutSource) !== group
  ) {
    return
  }
  group.wrappers.add(wrapper)
  virtualParagraphRegistry.setWrapper(wrapper, group)
}

export function getVirtualParagraphGroupForSource(
  source: HTMLElement,
): VirtualParagraphGroup | undefined {
  return virtualParagraphRegistry.getSource(source)
}

export function getVirtualParagraphGroupForWrapper(
  wrapper: HTMLElement,
): VirtualParagraphGroup | undefined {
  return virtualParagraphRegistry.getWrapper(wrapper)
}

function areSplitRecordsIntact(splitRecords: TextSplitRecord[]): boolean {
  for (const { source, parent, originalValue, createdTails } of splitRecords) {
    const fragments = [source, ...createdTails]
    let previousIndex = -1
    for (const fragment of fragments) {
      if (!fragment.isConnected || fragment.parentNode !== parent) return false
      const index = childNodeIndexOf(parent, fragment)
      if (index <= previousIndex) return false
      previousIndex = index
    }
    if (fragments.map((fragment) => fragment.data).join("") !== originalValue) return false
  }
  return true
}

function areSourceSnapshotsIntact(group: VirtualParagraphGroup): boolean {
  const splitRecordsBySource = new Map(
    group.splitRecords.map((record) => [record.source, record] as const),
  )
  for (const { source, parent, value } of group.sourceSnapshots) {
    if (source.parentNode !== parent || !source.isConnected) return false

    if (source.nodeType === Node.TEXT_NODE) {
      const splitRecord = splitRecordsBySource.get(source as Text)
      if (splitRecord) {
        if (splitRecord.originalValue !== value) return false
      } else if ((source as Text).data !== value) {
        return false
      }
    } else if (source.textContent !== value) {
      return false
    }
  }
  return true
}

function areSourceSnapshotsInDocumentOrder(snapshots: VirtualParagraphSourceSnapshot[]): boolean {
  for (let index = 1; index < snapshots.length; index += 1) {
    const previous = snapshots[index - 1]!.source
    const current = snapshots[index]!.source
    if (!(previous.compareDocumentPosition(current) & Node.DOCUMENT_POSITION_FOLLOWING)) {
      return false
    }
  }
  return true
}

export function isVirtualParagraphGroupCurrent(
  group: VirtualParagraphGroup,
  config: Config,
  wrapper?: HTMLElement,
): boolean {
  if (
    group.status !== "active" ||
    virtualParagraphRegistry.getSource(group.layoutSource) !== group ||
    !group.layoutSource.isConnected
  ) {
    return false
  }

  if (collectHostText(group.layoutSource, group.wrappers, config) !== group.sourceTextContent) {
    return false
  }
  if (!areSplitRecordsIntact(group.splitRecords)) return false
  if (!areSourceSnapshotsIntact(group)) return false
  if (!areSourceSnapshotsInDocumentOrder(group.sourceSnapshots)) return false

  const isOwnedWrapper = (candidate: HTMLElement) => {
    const placement = group.wrapperPlacements.get(candidate)
    return (
      group.wrappers.has(candidate) &&
      virtualParagraphRegistry.getWrapper(candidate) === group &&
      candidate.isConnected &&
      group.layoutSource.contains(candidate) &&
      placement !== undefined &&
      candidate.parentNode === placement.parent &&
      candidate.previousSibling === placement.previousSibling &&
      candidate.nextSibling === placement.nextSibling
    )
  }

  if (wrapper !== undefined) return isOwnedWrapper(wrapper)
  if (virtualParagraphRegistry.isPending(group)) return true
  return group.wrappers.size > 0 && [...group.wrappers].every(isOwnedWrapper)
}

export function unregisterVirtualParagraphWrapper(
  group: VirtualParagraphGroup,
  wrapper: HTMLElement,
): void {
  virtualParagraphRegistry.deleteWrapperIfCurrent(wrapper, group)
  group.wrappers.delete(wrapper)
  group.wrapperPlacements.delete(wrapper)
}

export function unregisterVirtualParagraphGroup(group: VirtualParagraphGroup): void {
  virtualParagraphRegistry.claimPending(group)
  virtualParagraphRegistry.deleteSourceIfCurrent(group.layoutSource, group)
  group.wrappers.forEach((wrapper) => {
    virtualParagraphRegistry.deleteWrapperIfCurrent(wrapper, group)
  })
}
