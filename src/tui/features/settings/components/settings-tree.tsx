import { ScrollArea } from '@tui/components/ui/scroll-area'
import { useFocusInfo } from '@tui/hooks/use-focus-info'
import { useTreeNavigation } from '@tui/hooks/use-tree-navigation'
import { cod } from '@tui/lib/ui/nerd-fonts/sets/cod'
import { Pressable } from '@tui/lib/ui/pressable'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import type { Settings } from '../hooks/use-settings'
import { settingsTreeFocus } from '../lib/focus-info'
import { groups, layers } from '../utils/fields'

const icons = {
  Execution: cod.play,
  Tickets: cod.issues,
  Models: cod.hubot,
  Assistant: cod.shield,
  Connections: cod.plug,
  Tools: cod.tools,
}
type Row = {
  key: string
  parent?: string
  leaf: boolean
  initiallyClosed?: boolean
  label: string
  depth: number
  icon?: string
  select?: () => void
}
export function SettingsTree({
  state: s,
  open,
}: {
  state: Settings
  open: () => void
}) {
  const theme = useTheme()
  const { setFocusInfo } = useFocusInfo()
  const rows: Row[] = []
  let selected = ''
  for (const scope of ['user', 'project', 'session'] as const) {
    rows.push({
      key: scope,
      label: layers[scope] + (s.pending[scope].length ? ' *' : ''),
      depth: 0,
      leaf: false,
      initiallyClosed: scope !== s.layer,
    })
    for (const group of groups) {
      if (group === 'Connections' && scope !== 'user') continue
      if (group === 'Assistant' && scope === 'project') continue
      const key = `${scope}/${group}`
      const current = s.layer === scope && s.group === group
      const items =
        group === 'Tools'
          ? s.tools(scope)
          : group === 'Connections'
            ? s.connectionIds
            : undefined
      if (current) selected = key
      rows.push({
        key,
        parent: scope,
        depth: 1,
        label: group,
        leaf: !items,
        initiallyClosed: !!items && !current,
        icon: icons[group],
        select: items ? undefined : () => s.select(scope, group),
      })
      if (!items) continue
      const active = group === 'Tools' ? s.tool : s.connection
      for (const id of s.observer ? items : [...items, '']) {
        const child = `${key}/${id}`
        if (current && active === id) selected = child
        rows.push({
          key: child,
          parent: key,
          depth: 2,
          leaf: true,
          label: id || (group === 'Tools' ? 'New tool' : 'New connection'),
          icon: id ? undefined : cod.add,
          select: () => s.select(scope, group, id),
        })
      }
    }
  }
  const nav = useTreeNavigation(rows, selected, open)
  return (
    <ScrollArea
      height="100%"
      ref={nav.scroll}
      label="Settings tree"
      focusable={false}
    >
      {nav.visible.map((row) => (
        <Pressable
          key={row.key}
          label="Settings tree"
          width="100%"
          paddingX={0}
          focusRing={false}
          ref={(handle) => {
            if (handle) nav.handles.current.set(row.key, handle)
            else nav.handles.current.delete(row.key)
          }}
          tabStop={row === nav.active}
          selected={row.key === selected}
          onFocus={() => {
            nav.setCursor(row.key)
            row.select?.()
            setFocusInfo(settingsTreeFocus(row.label, row.leaf))
          }}
          onPress={() => {
            if (!row.leaf) nav.toggle(row.key)
            else row.select?.()
          }}
        >
          <text selectable={false} flexShrink={0} fg={theme.foreground}>
            {'  '.repeat(row.depth)}
            {row.leaf
              ? '  '
              : `${
                  nav.collapsed.has(row.key)
                    ? cod.chevron_right
                    : cod.chevron_down
                } `}
            {row.icon ? `${row.icon} ` : ''}
          </text>
          <text
            selectable={false}
            flexGrow={1}
            minWidth={0}
            flexShrink={1}
            truncate
            wrapMode="none"
            fg={theme.foreground}
          >
            {row.label}
          </text>
        </Pressable>
      ))}
    </ScrollArea>
  )
}
