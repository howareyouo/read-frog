import type { Config } from "@/types/config/config"
import type { Point } from "@/types/dom"
import { HOTKEY_EVENT_KEYS } from "@/utils/constants/hotkeys"

const NODE_TRANSLATION_HOLD_TRIGGER_MS = 500
const CLICK_AND_HOLD_MOVE_TOLERANCE = 6
const MOUSEMOVE_THROTTLE_MS = 300
const MOUSEMOVE_DISTANCE_THRESHOLD = 3

export interface NodeTranslationTriggerOptions {
  getConfig: () => Promise<Config | null>
  onTrigger: (point: Point, config: Config) => void | Promise<void>
  shouldIgnoreEvent?: () => boolean
}

interface TriggerContext {
  signal: AbortSignal
  shouldIgnoreEvent: () => boolean
  getCurrentConfig: () => Promise<Config | null>
  triggerNodeTranslation: (point: Point, config: Config) => void
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false

  const tag = target.tagName
  if (tag === "INPUT" || tag === "TEXTAREA") return true
  if (target.isContentEditable) return true
  return false
}

function isDocumentSurfaceTarget(target: EventTarget | null): boolean {
  return (
    target === document ||
    target === window ||
    target === document.documentElement ||
    target === document.body
  )
}

function shouldTriggerOnHold(config: Config | null): config is Config {
  if (config === null) return false
  return (
    config.pageTranslation.node.enabled && config.pageTranslation.node.hotkey === "clickAndHold"
  )
}

function shouldTriggerOnHotkey(config: Config | null): config is Config {
  if (config === null) return false
  return (
    config.pageTranslation.node.enabled && config.pageTranslation.node.hotkey !== "clickAndHold"
  )
}

/**
 * Tracks the pointer so a trigger fired without a preceding movement can still be
 * anchored to the element under the cursor.
 */
function registerPointerTracking({
  signal,
  shouldIgnoreEvent,
  onPointerMove,
}: Pick<TriggerContext, "signal" | "shouldIgnoreEvent"> & {
  onPointerMove: (event: MouseEvent) => void
}) {
  const mousePosition: Point = { x: 0, y: 0 }
  let hasMousePosition = false

  const updateMousePosition = (point: Point) => {
    mousePosition.x = point.x
    mousePosition.y = point.y
    hasMousePosition = true
  }

  const getDeepestHoveredElement = (): Element | null => {
    const hoveredElements = document.querySelectorAll(":hover")
    return hoveredElements.item(hoveredElements.length - 1)
  }

  const getElementCenterPoint = (element: Element): Point | null => {
    const rect = element.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return null

    return {
      x: rect.left + rect.width / 2,
      y: rect.top + rect.height / 2,
    }
  }

  const resolveTriggerPoint = (): Point => {
    if (hasMousePosition) return { ...mousePosition }

    const hoveredElement = getDeepestHoveredElement()
    const hoveredPoint = hoveredElement ? getElementCenterPoint(hoveredElement) : null
    return hoveredPoint ?? { ...mousePosition }
  }

  // --- Mousemove: throttled + distance threshold ---
  let lastMoveX = 0
  let lastMoveY = 0
  let moveThrottleTimer: ReturnType<typeof setTimeout> | null = null

  document.addEventListener(
    "mousemove",
    (event) => {
      if (shouldIgnoreEvent()) return

      // Distance threshold: ignore tiny movements (trackpad tremor, mouse jitter)
      if (
        Math.abs(event.clientX - lastMoveX) + Math.abs(event.clientY - lastMoveY) <=
        MOUSEMOVE_DISTANCE_THRESHOLD
      ) {
        return
      }

      // Runs before the throttle so a drag can still cancel a pending hold immediately
      onPointerMove(event)

      if (moveThrottleTimer) return

      moveThrottleTimer = setTimeout(() => {
        moveThrottleTimer = null
      }, MOUSEMOVE_THROTTLE_MS)

      updateMousePosition({ x: event.clientX, y: event.clientY })
      lastMoveX = event.clientX
      lastMoveY = event.clientY
    },
    { signal },
  )

  const updateMousePositionFromEvent = (event: MouseEvent | PointerEvent) => {
    if (shouldIgnoreEvent()) return

    updateMousePosition({ x: event.clientX, y: event.clientY })
    lastMoveX = event.clientX
    lastMoveY = event.clientY
  }

  document.addEventListener("mouseover", updateMousePositionFromEvent, { signal })
  document.addEventListener("pointerover", updateMousePositionFromEvent, { signal })

  return {
    resolveTriggerPoint,
    dispose: () => {
      if (moveThrottleTimer) {
        clearTimeout(moveThrottleTimer)
        moveThrottleTimer = null
      }
    },
  }
}

/**
 * Press-and-hold translation: a press shorter than the trigger delay translates on
 * mouseup, a longer one translates while still pressed, and moving past the tolerance
 * cancels the pending hold.
 */
function registerClickAndHold({
  signal,
  shouldIgnoreEvent,
  getCurrentConfig,
  triggerNodeTranslation,
}: TriggerContext) {
  let isMousePressed = false
  let clickAndHoldTriggered = false
  let mousePressPosition: Point | null = null
  let clickAndHoldTimerId: ReturnType<typeof setTimeout> | null = null

  const resetClickAndHoldState = () => {
    isMousePressed = false
    clickAndHoldTriggered = false
    mousePressPosition = null
  }

  const clearClickAndHoldTimer = () => {
    if (clickAndHoldTimerId) {
      clearTimeout(clickAndHoldTimerId)
      clickAndHoldTimerId = null
    }
  }

  const cancelOnPointerMove = (event: MouseEvent) => {
    if (!isMousePressed || !mousePressPosition) return

    const deltaX = event.clientX - mousePressPosition.x
    const deltaY = event.clientY - mousePressPosition.y
    if (Math.hypot(deltaX, deltaY) > CLICK_AND_HOLD_MOVE_TOLERANCE) {
      isMousePressed = false
      mousePressPosition = null
      clearClickAndHoldTimer()
    }
  }

  document.addEventListener(
    "mousedown",
    (event) => {
      void (async () => {
        if (shouldIgnoreEvent()) return
        if (event.button !== 0) return
        if (isEditableTarget(event.target)) return
        if (isDocumentSurfaceTarget(event.target)) {
          resetClickAndHoldState()
          clearClickAndHoldTimer()
          return
        }

        const point = { x: event.clientX, y: event.clientY }

        const config = await getCurrentConfig()
        if (!shouldTriggerOnHold(config)) return

        isMousePressed = true
        clickAndHoldTriggered = false
        mousePressPosition = point

        clearClickAndHoldTimer()
        clickAndHoldTimerId = setTimeout(() => {
          void (async () => {
            if (shouldIgnoreEvent()) return
            if (!isMousePressed || !mousePressPosition || clickAndHoldTriggered) return

            const currentConfig = await getCurrentConfig()
            if (!shouldTriggerOnHold(currentConfig)) return

            triggerNodeTranslation(mousePressPosition, currentConfig)
            clickAndHoldTriggered = true
          })()
        }, NODE_TRANSLATION_HOLD_TRIGGER_MS)
      })()
    },
    { signal },
  )

  document.addEventListener(
    "mouseup",
    (event) => {
      if (shouldIgnoreEvent()) return
      if (event.button !== 0) return
      if (!isMousePressed && !clickAndHoldTimerId) return

      resetClickAndHoldState()
      clearClickAndHoldTimer()
    },
    { signal },
  )

  return { cancelOnPointerMove, dispose: clearClickAndHoldTimer }
}

/**
 * Hotkey translation: a tap translates on keyup, a hold translates once the trigger
 * delay elapses, and pressing any other key in between discards the session.
 */
function registerHotkeySession({
  signal,
  shouldIgnoreEvent,
  getCurrentConfig,
  triggerNodeTranslation,
  resolveTriggerPoint,
}: TriggerContext & { resolveTriggerPoint: () => Point }) {
  let isHotkeyPressed = false
  let isHotkeySessionPure = true
  let timerId: ReturnType<typeof setTimeout> | null = null
  let actionTriggered = false
  let activeHotkeyEventKey: string | null = null

  const resetHotkeySession = () => {
    if (timerId) {
      clearTimeout(timerId)
      timerId = null
    }
    isHotkeyPressed = false
    isHotkeySessionPure = true
    actionTriggered = false
    activeHotkeyEventKey = null
  }

  document.addEventListener(
    "keydown",
    (event) => {
      void (async () => {
        if (shouldIgnoreEvent()) return
        if (isEditableTarget(event.target)) return

        const config = await getCurrentConfig()
        if (!shouldTriggerOnHotkey(config)) {
          resetHotkeySession()
          return
        }

        const hotkeyEventKey = HOTKEY_EVENT_KEYS[config.pageTranslation.node.hotkey]

        if (event.key === hotkeyEventKey) {
          if (!isHotkeyPressed) {
            isHotkeyPressed = true
            activeHotkeyEventKey = hotkeyEventKey
            timerId = setTimeout(() => {
              void (async () => {
                if (shouldIgnoreEvent()) return
                if (!isHotkeySessionPure || !isHotkeyPressed) {
                  timerId = null
                  return
                }

                const currentConfig = await getCurrentConfig()
                if (!shouldTriggerOnHotkey(currentConfig)) {
                  timerId = null
                  return
                }
                if (
                  HOTKEY_EVENT_KEYS[currentConfig.pageTranslation.node.hotkey] !==
                  activeHotkeyEventKey
                ) {
                  timerId = null
                  return
                }

                triggerNodeTranslation(resolveTriggerPoint(), currentConfig)
                actionTriggered = true
                timerId = null
              })()
            }, NODE_TRANSLATION_HOLD_TRIGGER_MS)

            if (!isHotkeySessionPure && timerId) {
              clearTimeout(timerId)
              timerId = null
            }
          }
        } else {
          isHotkeySessionPure = false
          if (isHotkeyPressed && timerId) {
            clearTimeout(timerId)
            timerId = null
          }
        }
      })()
    },
    { signal },
  )

  document.addEventListener(
    "keyup",
    (event) => {
      void (async () => {
        if (shouldIgnoreEvent()) return
        if (isEditableTarget(event.target)) return

        const config = await getCurrentConfig()
        if (!shouldTriggerOnHotkey(config)) {
          if (event.key === activeHotkeyEventKey) resetHotkeySession()
          return
        }

        const hotkeyEventKey = HOTKEY_EVENT_KEYS[config.pageTranslation.node.hotkey]

        if (event.key === hotkeyEventKey || event.key === activeHotkeyEventKey) {
          if (isHotkeyPressed && isHotkeySessionPure) {
            if (timerId) {
              clearTimeout(timerId)
              timerId = null
            }
            if (!actionTriggered) {
              const currentConfig = await getCurrentConfig()
              if (!shouldTriggerOnHotkey(currentConfig)) return

              triggerNodeTranslation(resolveTriggerPoint(), currentConfig)
            }
          }
          resetHotkeySession()
        }
      })()
    },
    { signal },
  )

  return { dispose: resetHotkeySession }
}

/**
 * Registers the shared node-translation interaction state machine.
 *
 * The full host content script uses this to translate immediately while keeping
 * the hotkey and click-and-hold handling in one place.
 */
export function registerNodeTranslationTriggerListeners({
  getConfig,
  onTrigger,
  shouldIgnoreEvent = () => false,
}: NodeTranslationTriggerOptions): () => void {
  const ac = new AbortController()
  const { signal } = ac

  const getCurrentConfig = async (): Promise<Config | null> => {
    const config = await getConfig()
    if (signal.aborted) return null
    return config
  }

  const triggerNodeTranslation = (point: Point, config: Config) => {
    void onTrigger(point, config)
  }

  const context: TriggerContext = {
    signal,
    shouldIgnoreEvent,
    getCurrentConfig,
    triggerNodeTranslation,
  }

  const clickAndHold = registerClickAndHold(context)
  const pointerTracking = registerPointerTracking({
    ...context,
    onPointerMove: clickAndHold.cancelOnPointerMove,
  })
  const hotkeySession = registerHotkeySession({
    ...context,
    resolveTriggerPoint: pointerTracking.resolveTriggerPoint,
  })

  return () => {
    ac.abort()
    hotkeySession.dispose()
    pointerTracking.dispose()
    clickAndHold.dispose()
  }
}
