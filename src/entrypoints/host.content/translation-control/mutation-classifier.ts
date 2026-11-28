import {
  CONTENT_WRAPPER_CLASS,
  REACT_SHADOW_HOST_CLASS,
  SPINNER_CLASS,
} from "@/utils/constants/dom-labels"
import { isHTMLElement } from "@/utils/host/dom/filter"
import {
  getBilingualTranslationStateForWrapper,
  wasCharacterDataChangeExtensionDriven,
  wasNodeRemovedByExtension,
} from "@/utils/host/translate/core/translation-state"

const SELF_NODE_CLASSES = [CONTENT_WRAPPER_CLASS, REACT_SHADOW_HOST_CLASS, SPINNER_CLASS]
/**
 * The attributes whose changes can flip a blocked subtree to walkable. The
 * page manager's MutationObserver attributeFilter is DERIVED from this set
 * (see MUTATION_OBSERVER_OPTIONS in staleness-pipeline.ts), so the observer
 * and this classifier can never drift.
 */
export const WALKABILITY_ATTRIBUTES = new Set<string | null>([
  "style",
  "class",
  "hidden",
  "aria-hidden",
])

export function isExtensionUtilityNode(node: Node): boolean {
  return isHTMLElement(node) && SELF_NODE_CLASSES.some((cls) => node.classList.contains(cls))
}

/**
 * Mutations the extension itself causes (wrapper/spinner/error-UI churn) must
 * not re-enter the staleness/traversal pipeline, or every translation becomes
 * fuel for the next retranslation (#1831). Site-driven removals of our
 * wrappers stay classified as host mutations so they retranslate once.
 */
export function isSelfInflictedRecord(record: MutationRecord): boolean {
  // Wrapper classes/styles are set before insertion and data-read-frog-*
  // labels are not observed, so attribute records are never self-caused.
  if (record.type === "attributes") return false
  // In-place swaps/restores write the site's own text nodes (no wrapper
  // ancestor); classify by the exact value the extension last wrote.
  if (record.type === "characterData" && wasCharacterDataChangeExtensionDriven(record.target)) {
    return true
  }
  const targetElement = isHTMLElement(record.target) ? record.target : record.target.parentElement
  const wrapperElement = targetElement?.closest<HTMLElement>(`.${CONTENT_WRAPPER_CLASS}`)
  if (wrapperElement) {
    // In-wrapper churn is normally our own (#1831) — but a divergence from
    // the post-insertion snapshot means the SITE rewrote our wrapper content
    // (truncation scripts like CNBC's, #1918). Those records must reach the
    // staleness walk so the budgeted retranslation repairs the wrapper. The
    // null snapshot covers the construction window and error-UI wrappers,
    // keeping their churn classified self-inflicted exactly as before.
    const state = getBilingualTranslationStateForWrapper(wrapperElement)
    return !(
      state &&
      state.wrapperTextContent !== null &&
      wrapperElement.textContent !== state.wrapperTextContent
    )
  }
  if (record.type !== "childList") return false
  const added = [...record.addedNodes]
  const removed = [...record.removedNodes]
  if (added.length === 0 && removed.length === 0) return false
  return (
    added.every((node) => isExtensionUtilityNode(node)) &&
    removed.every((node) => isExtensionUtilityNode(node) && wasNodeRemovedByExtension(node))
  )
}

export function isWalkabilityAttributeMutation(record: MutationRecord): boolean {
  return record.type === "attributes" && WALKABILITY_ATTRIBUTES.has(record.attributeName)
}
