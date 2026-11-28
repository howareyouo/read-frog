import type { LangCodeISO6393 } from "@read-frog/definitions"
import type { Config } from "@/types/config/config"
import { getFinalSourceCode } from "@/utils/config/languages"
import { matchDomainPattern } from "@/utils/url"

export function shouldEnableAutoTranslation(
  url: string,
  detectedCodeOrUnd: LangCodeISO6393 | "und",
  config: Config,
): boolean {
  const { autoTranslatePatterns, neverAutoTranslatePatterns, autoTranslateLanguages } =
    config.pageTranslation.page
  const { sourceCode } = config.language

  const doesMatchNeverTranslatePattern = neverAutoTranslatePatterns.some((pattern) =>
    matchDomainPattern(url, pattern),
  )
  if (doesMatchNeverTranslatePattern) {
    return false
  }

  const doesMatchPattern = autoTranslatePatterns.some((pattern) => matchDomainPattern(url, pattern))

  const doesMatchLanguage =
    detectedCodeOrUnd !== "und" &&
    autoTranslateLanguages.includes(getFinalSourceCode(sourceCode, detectedCodeOrUnd))

  return doesMatchPattern || doesMatchLanguage
}
