import { MutationCache, QueryCache, QueryClient } from "@tanstack/react-query"
import { toastManager } from "@/components/ui/base-ui/toast"
import { toUserFacingErrorMessage } from "@/utils/error/extract-message"

function getErrorDescription(errorDescription: unknown): string {
  return typeof errorDescription === "string" && errorDescription
    ? errorDescription
    : "Something went wrong"
}

function getToastErrorDescription(error: Error): string | undefined {
  if (!error.message) return undefined
  return toUserFacingErrorMessage(error.message)
}

function reportErrorToast(error: Error, meta?: Record<string, unknown>) {
  if (meta?.suppressToast) return

  toastManager.add({
    type: "error",
    title: getErrorDescription(meta?.errorDescription),
    description: getToastErrorDescription(error),
  })
}

export const queryClient = new QueryClient({
  queryCache: new QueryCache({
    onError: (error, query) => {
      reportErrorToast(error, query.meta)
    },
  }),
  mutationCache: new MutationCache({
    onError: (error, _variables, _context, mutation) => {
      reportErrorToast(error, mutation.meta)
    },
  }),
})
