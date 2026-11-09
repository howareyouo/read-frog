import { useAtom } from "jotai"
import { useCommittedDraft } from "@/components/form/use-committed-draft"
import { Icon } from "@/components/icons/icon"
import { Button } from "@/components/ui/base-ui/button"
import { Card } from "@/components/ui/base-ui/card"
import { Field, FieldGroup, FieldLabel, FieldTitle } from "@/components/ui/base-ui/field"
import { Label } from "@/components/ui/base-ui/label"
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/base-ui/select"
import { SliderComfortable } from "@/components/ui/base-ui/slider"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/base-ui/tooltip"
import type { SubtitlesDisplayMode, SubtitlesTranslationPosition } from "@/types/config/subtitles"
import { configFieldsAtomMap } from "@/utils/atoms/config"
import {
  DEFAULT_BACKGROUND_OPACITY,
  DEFAULT_DISPLAY_MODE,
  DEFAULT_TRANSLATION_POSITION,
  MAX_BACKGROUND_OPACITY,
  MIN_BACKGROUND_OPACITY,
} from "@/utils/constants/subtitles"
import { i18n } from "@/utils/i18n"
import { deepmerge } from "@/utils/merge"

const DISPLAY_MODES: SubtitlesDisplayMode[] = ["bilingual", "originalOnly", "translationOnly"]

const TRANSLATION_POSITIONS: SubtitlesTranslationPosition[] = ["above", "below"]

export function GeneralSettings() {
  const [videoSubtitlesConfig, setVideoSubtitlesConfig] = useAtom(
    configFieldsAtomMap.videoSubtitles,
  )
  const { displayMode, translationPosition, container } = videoSubtitlesConfig.style
  const displayModeId = "video-subtitles-display-mode"
  const translationPositionId = "video-subtitles-translation-position"
  const [draftBackgroundOpacity, setDraftBackgroundOpacity] = useCommittedDraft(
    container.backgroundOpacity,
  )

  const handleDisplayModeChange = (value: SubtitlesDisplayMode | null) => {
    if (!value) return
    void setVideoSubtitlesConfig(deepmerge(videoSubtitlesConfig, { style: { displayMode: value } }))
  }

  const handleTranslationPositionChange = (value: SubtitlesTranslationPosition | null) => {
    if (!value) return
    void setVideoSubtitlesConfig(
      deepmerge(videoSubtitlesConfig, { style: { translationPosition: value } }),
    )
  }

  const handleContainerChange = (style: Partial<typeof container>) => {
    void setVideoSubtitlesConfig(deepmerge(videoSubtitlesConfig, { style: { container: style } }))
  }

  const resetGeneralConfig = () => {
    void setVideoSubtitlesConfig(
      deepmerge(videoSubtitlesConfig, {
        style: {
          displayMode: DEFAULT_DISPLAY_MODE,
          translationPosition: DEFAULT_TRANSLATION_POSITION,
          container: {
            backgroundOpacity: DEFAULT_BACKGROUND_OPACITY,
          },
        },
      }),
    )
  }

  return (
    <Card className="p-5">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Icon icon="tabler:settings" className="size-4" />
          <Label className="text-sm font-semibold">
            {i18n.t("options.videoSubtitles.style.generalSettings")}
          </Label>
        </div>
        <Tooltip>
          <TooltipTrigger
            render={
              <Button variant="ghost" size="sm" className="-mr-2" onClick={resetGeneralConfig} />
            }
          >
            <Icon icon="tabler:refresh" />
          </TooltipTrigger>
          <TooltipContent>{i18n.t("options.videoSubtitles.style.reset")}</TooltipContent>
        </Tooltip>
      </div>

      <FieldGroup>
        <Field orientation="responsive">
          <FieldLabel htmlFor={displayModeId}>
            {i18n.t("options.videoSubtitles.style.displayMode.title")}
          </FieldLabel>
          <Select value={displayMode} onValueChange={handleDisplayModeChange}>
            <SelectTrigger id={displayModeId}>
              <SelectValue>
                {i18n.t(`options.videoSubtitles.style.displayMode.${displayMode}`)}
              </SelectValue>
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                {DISPLAY_MODES.map((mode) => (
                  <SelectItem key={mode} value={mode}>
                    {i18n.t(`options.videoSubtitles.style.displayMode.${mode}`)}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
        </Field>

        {displayMode === "bilingual" && (
          <Field orientation="responsive">
            <FieldLabel htmlFor={translationPositionId}>
              {i18n.t("options.videoSubtitles.style.translationPosition.title")}
            </FieldLabel>
            <Select value={translationPosition} onValueChange={handleTranslationPositionChange}>
              <SelectTrigger id={translationPositionId}>
                <SelectValue>
                  {i18n.t(
                    `options.videoSubtitles.style.translationPosition.${translationPosition}`,
                  )}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  {TRANSLATION_POSITIONS.map((position) => (
                    <SelectItem key={position} value={position}>
                      {i18n.t(`options.videoSubtitles.style.translationPosition.${position}`)}
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
          </Field>
        )}

        <Field orientation="responsive">
          <FieldTitle>{i18n.t("options.videoSubtitles.style.backgroundOpacity")}</FieldTitle>
          <SliderComfortable
            variant="scrubber"
            aria-label={i18n.t("options.videoSubtitles.style.backgroundOpacity")}
            min={MIN_BACKGROUND_OPACITY}
            max={MAX_BACKGROUND_OPACITY}
            step={5}
            value={draftBackgroundOpacity}
            onChange={setDraftBackgroundOpacity}
            onCommit={(value) => handleContainerChange({ backgroundOpacity: value })}
            formatValue={(v) => `${v}%`}
          />
        </Field>
      </FieldGroup>
    </Card>
  )
}
