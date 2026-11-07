import type { SidebarNavItem } from "./sidebar-nav-group"
import { SidebarNavGroup } from "./sidebar-nav-group"

const SETTINGS_NAV_ITEMS: SidebarNavItem[] = [
  {
    to: "/api-providers",
    icon: "tabler:api",
    titleKey: "options.apiProviders.title",
    alsoActiveOn: ["/"],
  },
  {
    to: "/preference",
    icon: "tabler:adjustments-horizontal",
    titleKey: "options.preference.title",
    matchPrefix: true,
  },
  {
    to: "/shortcuts",
    icon: "tabler:command",
    titleKey: "options.shortcuts.title",
  },
]

export function SettingsNav() {
  return <SidebarNavGroup labelKey="options.sidebar.settings" items={SETTINGS_NAV_ITEMS} />
}
