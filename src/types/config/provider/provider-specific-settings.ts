import type { z } from "zod"

interface ProviderSettingBaseUiMeta {
  labelKey: string
  placeholder?: string
}

interface ProviderSettingTextUiMeta extends ProviderSettingBaseUiMeta {
  type: "text"
}

interface ProviderSettingSelectUiMeta extends ProviderSettingBaseUiMeta {
  type: "select"
  defaultValue?: string
  options: Array<{
    value: string
    labelKey: string
  }>
}

export type ProviderSettingUiMeta = ProviderSettingTextUiMeta | ProviderSettingSelectUiMeta

declare module "zod" {
  interface GlobalMeta {
    providerSettingUi?: ProviderSettingUiMeta
  }
}

export type ProviderSpecificSettingField = ProviderSettingUiMeta & {
  key: string
}

export type ProviderSpecificSettingsSchema = z.ZodObject<z.ZodRawShape>
