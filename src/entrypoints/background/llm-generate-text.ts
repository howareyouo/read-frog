import { logger } from "@/utils/logger"
import { onMessage } from "@/utils/message"
import { generateTextForProviderRef } from "./background-stream"

export function setupLLMGenerateTextMessageHandlers() {
  onMessage("backgroundGenerateText", async (message) => {
    try {
      return { text: await generateTextForProviderRef(message.data) }
    } catch (error) {
      logger.error("[Background] backgroundGenerateText failed", error)
      throw error
    }
  })
}
