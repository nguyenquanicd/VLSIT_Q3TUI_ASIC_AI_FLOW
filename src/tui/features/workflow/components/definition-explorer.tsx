import { useState } from 'react'
import { Button } from '@tui/components/ui/button'
import { ScrollArea } from '@tui/components/ui/scroll-area'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
} from '@tui/components/ui/select'
import { useFocusInfo, useOverlayFocus } from '@tui/hooks/use-focus-info'
import { useTreeNavigation } from '@tui/hooks/use-tree-navigation'
import { cod } from '@tui/lib/ui/nerd-fonts/sets/cod'
import { Pressable } from '@tui/lib/ui/pressable'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import { siteLabel } from '../../../../api/common'
import type { useDefinitions } from '../hooks/use-definitions'
import { workflowFocus } from '../lib/focus-info'
import { DefinitionDialog } from './definition-dialog'
import { SitesDialog } from './sites-dialog'

type Row = {
  key: string
  name: string
  parent?: string
  item?: ReturnType<typeof useDefinitions>['items'][number]
}
const icons = {
  flow: cod.type_hierarchy,
  stage: cod.layers,
  step: cod.symbol_method,
}
const labels = { flow: 'Flows', stage: 'Stages', step: 'Steps' }
export function DefinitionExplorer({
  browser,
  openSource,
}: {
  openSource: () => void
  browser: ReturnType<typeof useDefinitions>
}) {
  const [showSites, setShowSites] = useState(false)
  const missing = browser.sites.filter(
    (s) => s.scope === 'project' && s.status === 'missing',
  )
  const [creating, setCreating] = useState(false)
  const theme = useTheme()
  const { kind, setKind, items, selected, select } = browser
  const groups = Object.groupBy(items, ({ key: { source } }) =>
    source.kind === 'site'
      ? `Sites / ${siteLabel(source.siteId)}`
      : source.kind === 'project'
        ? 'Project'
        : 'User',
  )
  const [open, setOpen] = useState(false)
  const { setFocusInfo } = useFocusInfo()
  useOverlayFocus(open ? workflowFocus.definitionType : null)
  const rows: Row[] = []
  for (const [name, entries] of Object.entries(groups)) {
    rows.push({ key: name, name })
    for (const item of entries ?? [])
      rows.push({
        key: `${name}/${item.key.id}`,
        name: item.displayName,
        parent: name,
        item,
      })
  }
  const {
    visible,
    active,
    handles,
    setCursor,
    collapsed,
    setCollapsed,
    toggle,
  } = useTreeNavigation(
    rows,
    rows.find((row) => row.item && row.item === selected)?.key,
    openSource,
  )
  return (
    <box height="100%" minHeight={0}>
      <box
        flexDirection="row"
        justifyContent="space-between"
        marginBottom={1}
        height={1}
        flexShrink={0}
      >
        <Select
          open={open}
          onOpenChange={setOpen}
          value={kind}
          onValueChange={(value) => {
            if (value === 'step' || value === 'stage' || value === 'flow') {
              setCursor(undefined)
              setCollapsed(new Set())
              setKind(value)
            }
          }}
        >
          <SelectTrigger
            focusRing={false}
            label="Definition type"
          >{`${icons[kind]} ${labels[kind]} ${cod.chevron_down}`}</SelectTrigger>
          <SelectContent>
            {Object.entries(labels).map(([value, label]) => (
              <SelectItem key={value} value={value}>
                {`${icons[value as keyof typeof icons]} ${label}`}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button
          variant="ghost"
          focusRing={false}
          onPress={() => setShowSites(true)}
        >
          Sites
        </Button>
        <Button
          focusRing={false}
          icon={cod.add}
          disabled={browser.observer || browser.loading}
          onPress={() => setCreating(true)}
        >
          New
        </Button>
      </box>
      {!!missing.length && (
        <Button variant="ghost" onPress={() => setShowSites(true)}>
          {missing.length === 1
            ? '1 missing site'
            : `${missing.length} missing sites`}
        </Button>
      )}
      {!!browser.siteError && (
        <text fg={theme.destructive}>{browser.siteError}</text>
      )}
      {showSites && (
        <SitesDialog browser={browser} close={() => setShowSites(false)} />
      )}
      {creating && (
        <DefinitionDialog
          action="New"
          browser={browser}
          close={() => setCreating(false)}
          done={(doc) => {
            setCollapsed(new Set())
            setCursor(undefined)
            browser.added(doc)
          }}
        />
      )}
      <ScrollArea focusable={false} label="Explorer">
        {visible.map((row) => {
          const { item, key } = row
          return (
            <Pressable
              key={key}
              width="100%"
              paddingX={0}
              label="Explorer"
              focusRing={false}
              ref={(handle) => {
                if (handle) handles.current.set(key, handle)
                else handles.current.delete(key)
              }}
              selected={!!item && item === selected}
              tabStop={row === active}
              onFocus={() => {
                setCursor(key)
                if (item) select(item)
                setFocusInfo(workflowFocus.explorer(!!item))
              }}
              onPress={() => {
                if (!item) toggle(key)
              }}
            >
              <text selectable={false} flexShrink={0} fg={theme.foreground}>
                {item
                  ? `  ${icons[kind]} `
                  : `${collapsed.has(key) ? cod.chevron_right : cod.chevron_down} `}
              </text>
              <text
                selectable={false}
                flexGrow={1}
                flexShrink={1}
                minWidth={0}
                truncate
                wrapMode="none"
                fg={theme.foreground}
              >
                {row.name}
                {item &&
                item.displayName !== item.key.id &&
                items.some(
                  (other) =>
                    other !== item && other.displayName === item.displayName,
                )
                  ? ` (${item.key.id})`
                  : ''}
              </text>
              {item?.deletedOnDisk && (
                <text selectable={false} flexShrink={0} fg={theme.destructive}>
                  {' Deleted on disk'}
                </text>
              )}
              {item?.readOnly && (
                <text
                  selectable={false}
                  flexShrink={0}
                  fg={theme.mutedForeground}
                >
                  {cod.lock}
                </text>
              )}
            </Pressable>
          )
        })}
        {!items.length && (
          <text>
            {browser.loading
              ? 'Loading...'
              : browser.error || `No ${labels[kind].toLowerCase()} found.`}
          </text>
        )}
      </ScrollArea>
    </box>
  )
}
