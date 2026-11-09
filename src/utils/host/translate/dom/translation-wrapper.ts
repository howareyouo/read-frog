import { CONTENT_WRAPPER_CLASS, WALKED_ATTRIBUTE } from "../../../constants/dom-labels"
import { isHTMLElement } from "../../dom/filter"

export function findPreviousTranslatedWrapperInside(
  node: Element | Text,
  walkId: string,
): HTMLElement | null {
  if (!isHTMLElement(node)) return null

  if (
    node.classList.contains(CONTENT_WRAPPER_CLASS) &&
    node.getAttribute(WALKED_ATTRIBUTE) !== walkId
  ) {
    return node
  }
  return node.querySelector(`.${CONTENT_WRAPPER_CLASS}:not([${WALKED_ATTRIBUTE}="${walkId}"])`)
}
