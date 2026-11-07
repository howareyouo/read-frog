import type { SidebarNavItem } from "./sidebar-nav-group"
import { SidebarNavGroup } from "./sidebar-nav-group"

const FEATURES_NAV_ITEMS: SidebarNavItem[] = [
  {
    to: "/custom-actions",
    icon: "tabler:sparkles",
    titleKey: "options.selectionToolbar.customActions.title",
  },
  {
    to: "/page-translation",
    icon: "ri:translate",
    titleKey: "options.translation.title",
    matchPrefix: true,
  },
  {
    to: "/video-subtitles",
    icon: "tabler:subtitles",
    titleKey: "options.videoSubtitles.title",
    matchPrefix: true,
  },
  {
    to: "/input-translation",
    icon: "tabler:keyboard",
    titleKey: "options.inputTranslation.title",
  },
  {
    to: "/selection-toolbar",
    icon: "tabler:highlight",
    titleKey: "options.selectionToolbar.title",
  },
  {
    to: "/context-menu",
    icon: "tabler:menu-2",
    titleKey: "options.contextMenu.title",
  },
]

export function FeaturesNav() {
  return <SidebarNavGroup labelKey="options.sidebar.features" items={FEATURES_NAV_ITEMS} />
}
