import { useMutation } from "@tanstack/react-query"
import { useMemo } from "react"
import { Icon } from "@/components/icons/icon"
import LoadingDots from "@/components/loading-dots"
import { Button } from "@/components/ui/base-ui/button"
import type { LLMProviderConfig } from "@/types/config/provider"
import { getObjectWithoutAPIKeys } from "@/utils/config/api"
import { i18n } from "@/utils/i18n"
import { probeProviderConnection } from "@/utils/providers/provider-connection"

/**
 * The row icon: an external batch mark and this button's own mutation are
 * merged, so either one still running shows the spinner.
 */
function ModelTestStateIcon({
  isPending,
  isSuccess,
  isError,
}: {
  isPending: boolean
  isSuccess: boolean
  isError: boolean
}) {
  if (isPending) {
    return <LoadingDots className="scale-75" strong />
  }
  if (isSuccess) {
    return <Icon icon="tabler:check" className="size-3.5 text-green-600 dark:text-green-400" />
  }
  if (isError) {
    return <Icon icon="tabler:x" className="size-3.5 text-red-500" />
  }
  return <Icon icon="tabler:plug-connected" className="size-3.5" />
}

/**
 * Connectivity test for ONE model of a rotation list. The provider config is
 * sent as-is with the model pinned to the row's id — the direct translate
 * handler runs credentials pinned, so this tests exactly the model on the
 * row, with the provider's primary key.
 *
 * `externalState` lets a batch test drive this row's icon from outside: while
 * set it overrides the button's own mutation feedback (loading → result), so
 * "test and select" lights every row up as it goes.
 */
export function ModelTestButton({
  providerConfig,
  modelId,
  externalState,
}: {
  providerConfig: LLMProviderConfig
  modelId: string
  externalState?: "pending" | "success" | "error"
}) {
  const testConfig = useMemo(
    () =>
      // The union's per-provider model literals clash under a spread; only the
      // model slot changes, so the cast is safe.
      ({
        ...providerConfig,
        model: { ...providerConfig.model, model: modelId },
      }) as unknown as LLMProviderConfig,
    [providerConfig, modelId],
  )

  const mutation = useMutation({
    // for safety, we should not include apiKey in the mutationKey
    mutationKey: ["modelConnection", getObjectWithoutAPIKeys(testConfig)],
    mutationFn: async () => {
      return await probeProviderConnection(testConfig)
    },
  })

  const isPending = externalState === "pending" || mutation.isPending
  // Result icons persist: a check / cross stays on the row until the next test
  // of that model, so the user can scan results at leisure.
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      title={i18n.t("options.apiProviders.testConnection.testModel")}
      aria-label={i18n.t("options.apiProviders.testConnection.testModel")}
      onClick={() => mutation.mutate()}
      disabled={isPending}
    >
      <ModelTestStateIcon
        isPending={isPending}
        isSuccess={externalState === "success" || mutation.isSuccess}
        isError={externalState === "error" || mutation.isError}
      />
    </Button>
  )
}
