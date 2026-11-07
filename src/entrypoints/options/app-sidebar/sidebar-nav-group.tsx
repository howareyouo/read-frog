import { Link, useLocation } from "react-router"
import type { GeneratedI18nStructure } from "#i18n"
import { Icon } from "@/components/icons/icon"
import {
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from "@/components/ui/base-ui/sidebar"
import type { I18nKey } from "@/utils/i18n"
import { i18n } from "@/utils/i18n"

/** An i18n key that takes no substitutions, which is all the sidebar labels need. */
type SidebarLabelKey = {
  [K in I18nKey]: GeneratedI18nStructure[K]["substitutions"] extends 0 ? K : never
}[I18nKey]

export type SidebarNavItem = {
  to: `/${string}`
  icon: string
  titleKey: SidebarLabelKey
  /** Also highlight every path below `to`; defaults to an exact match on `to` alone. */
  matchPrefix?: boolean
  /** Paths that keep the entry highlighted without sharing `to` (e.g. the root route). */
  alsoActiveOn?: `/${string}`[]
}

type SidebarNavGroupProps = {
  labelKey: SidebarLabelKey
  items: SidebarNavItem[]
}

function isActive(item: SidebarNavItem, pathname: string): boolean {
  const matchesOwnPath = item.matchPrefix ? pathname.startsWith(item.to) : pathname === item.to
  return matchesOwnPath || (item.alsoActiveOn?.includes(pathname) ?? false)
}

export function SidebarNavGroup({ labelKey, items }: SidebarNavGroupProps) {
  const { pathname } = useLocation()

  return (
    <SidebarGroup>
      <SidebarGroupLabel>{i18n.t(labelKey)}</SidebarGroupLabel>
      <SidebarGroupContent>
        <SidebarMenu>
          {items.map((item) => (
            <SidebarMenuItem key={item.to}>
              <SidebarMenuButton
                render={<Link to={item.to} />}
                isActive={isActive(item, pathname)}
                tooltip={i18n.t(item.titleKey)}
              >
                <Icon icon={item.icon} />
                <span>{i18n.t(item.titleKey)}</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          ))}
        </SidebarMenu>
      </SidebarGroupContent>
    </SidebarGroup>
  )
}
