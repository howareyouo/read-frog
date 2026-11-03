// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest"
import { CONTENT_WRAPPER_CLASS, SPINNER_CLASS } from "@/utils/constants/dom-labels"
import {
  type BilingualTranslationState,
  markExtensionDrivenCharacterData,
  markExtensionDrivenNodeRemoval,
  registerBilingualTranslationState,
} from "@/utils/host/translate/core/translation-state"
import { isSelfInflictedRecord, isWalkabilityAttributeMutation } from "./mutation-classifier"

function makeRecord(
  partial: Partial<MutationRecord> & { type: MutationRecordType; target: Node },
): MutationRecord {
  return {
    addedNodes: [],
    removedNodes: [],
    attributeName: null,
    attributeNamespace: null,
    nextSibling: null,
    previousSibling: null,
    oldValue: null,
    ...partial,
  } as MutationRecord
}

function recordWithNodes(
  type: MutationRecordType,
  target: Node,
  added: Node[],
  removed: Node[],
): MutationRecord {
  return makeRecord({
    type,
    target,
    addedNodes: added as unknown as NodeList,
    removedNodes: removed as unknown as NodeList,
  })
}

function makeWrapperWithChild(wrapperTextContent: string | null): {
  wrapper: HTMLElement
  child: HTMLElement
} {
  const wrapper = document.createElement("p")
  wrapper.classList.add(CONTENT_WRAPPER_CLASS)
  const state: BilingualTranslationState = {
    layoutSource: document.createElement("p"),
    sourceTextContent: "host text",
    status: "active",
    walkId: "walk-1",
    wrapper,
    wrapperTextContent,
  }
  registerBilingualTranslationState(state)
  if (wrapperTextContent !== null) {
    wrapper.textContent = wrapperTextContent
  }
  const child = document.createElement("span")
  wrapper.appendChild(child)
  return { wrapper, child }
}

let plainTarget: HTMLElement

beforeEach(() => {
  plainTarget = document.createElement("div")
})

describe("isSelfInflictedRecord", () => {
  it("never classifies attribute records as self-inflicted", () => {
    expect(isSelfInflictedRecord(makeRecord({ type: "attributes", target: plainTarget }))).toBe(
      false,
    )
  })

  describe("characterData", () => {
    it("classifies a record whose value matches the last extension write as self-inflicted", () => {
      const text = document.createTextNode("TRANSLATED")
      markExtensionDrivenCharacterData(text, "TRANSLATED")
      expect(isSelfInflictedRecord(makeRecord({ type: "characterData", target: text }))).toBe(true)
    })

    it("classifies a later site write to the same node as a host mutation", () => {
      const text = document.createTextNode("TRANSLATED")
      markExtensionDrivenCharacterData(text, "TRANSLATED")
      text.data = "site rewrote me"
      expect(isSelfInflictedRecord(makeRecord({ type: "characterData", target: text }))).toBe(false)
    })
  })

  describe("childList inside a bilingual wrapper", () => {
    it("classifies wrapper churn matching the post-insertion snapshot as self-inflicted", () => {
      const { child } = makeWrapperWithChild("TRANSLATED TEXT")

      expect(isSelfInflictedRecord(makeRecord({ type: "childList", target: child }))).toBe(true)
    })

    it("classifies a wrapper-content divergence as a host mutation (#1918)", () => {
      const { wrapper } = makeWrapperWithChild("TRANSLATED TEXT")
      wrapper.textContent = "SITE TRUNCATED"
      const child = document.createElement("span")
      wrapper.appendChild(child)

      expect(isSelfInflictedRecord(makeRecord({ type: "childList", target: child }))).toBe(false)
    })

    it("keeps churn under a snapshot-less wrapper self-inflicted (construction/error UI)", () => {
      const { child } = makeWrapperWithChild(null)

      expect(isSelfInflictedRecord(makeRecord({ type: "childList", target: child }))).toBe(true)
    })
  })

  describe("childList outside any wrapper", () => {
    it("classifies extension utility churn as self-inflicted", () => {
      const addedSpinner = document.createElement("div")
      addedSpinner.classList.add(SPINNER_CLASS)
      const removedSpinner = document.createElement("div")
      removedSpinner.classList.add(SPINNER_CLASS)
      markExtensionDrivenNodeRemoval(removedSpinner)

      expect(
        isSelfInflictedRecord(
          recordWithNodes("childList", plainTarget, [addedSpinner], [removedSpinner]),
        ),
      ).toBe(true)
    })

    it("classifies a site-added element as a host mutation", () => {
      const removedSpinner = document.createElement("div")
      removedSpinner.classList.add(SPINNER_CLASS)
      markExtensionDrivenNodeRemoval(removedSpinner)

      expect(
        isSelfInflictedRecord(
          recordWithNodes(
            "childList",
            plainTarget,
            [document.createElement("b")],
            [removedSpinner],
          ),
        ),
      ).toBe(false)
    })

    it("classifies a site-driven removal of our node as a host mutation", () => {
      const addedSpinner = document.createElement("div")
      addedSpinner.classList.add(SPINNER_CLASS)
      const siteRemoved = document.createElement("div")
      siteRemoved.classList.add(SPINNER_CLASS)

      expect(
        isSelfInflictedRecord(
          recordWithNodes("childList", plainTarget, [addedSpinner], [siteRemoved]),
        ),
      ).toBe(false)
    })

    it("classifies an empty childList record as a host mutation", () => {
      expect(isSelfInflictedRecord(makeRecord({ type: "childList", target: plainTarget }))).toBe(
        false,
      )
    })
  })
})

describe("isWalkabilityAttributeMutation", () => {
  it.each(["style", "class", "hidden", "aria-hidden"])(
    "matches the %s attribute on an attributes record",
    (attributeName) => {
      expect(
        isWalkabilityAttributeMutation(
          makeRecord({ type: "attributes", target: plainTarget, attributeName }),
        ),
      ).toBe(true)
    },
  )

  it("rejects other attributes and non-attribute records", () => {
    expect(
      isWalkabilityAttributeMutation(
        makeRecord({ type: "attributes", target: plainTarget, attributeName: "data-x" }),
      ),
    ).toBe(false)
    expect(
      isWalkabilityAttributeMutation(
        makeRecord({ type: "characterData", target: plainTarget, attributeName: "style" }),
      ),
    ).toBe(false)
  })
})
