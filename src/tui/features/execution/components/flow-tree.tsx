import type { BoxRenderable } from '@opentui/core'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Button } from '@tui/components/ui/button'
import { ScrollArea } from '@tui/components/ui/scroll-area'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
} from '@tui/components/ui/select'
import { useFocusInfo, useOverlayFocus } from '@tui/hooks/use-focus-info'
import { useShortcuts } from '@tui/hooks/use-shortcut'
import { cod } from '@tui/lib/ui/nerd-fonts/sets/cod'
import { md } from '@tui/lib/ui/nerd-fonts/sets/md'
import { oct } from '@tui/lib/ui/nerd-fonts/sets/oct'
import { Overlay } from '@tui/lib/ui/overlay/overlay'
import { Pressable, type PressableHandle } from '@tui/lib/ui/pressable'
import { tooltipDefaults } from '@tui/lib/ui/styles'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import { useExecutionCommands } from '../hooks/use-execution-controls'
import type { useFlowTree } from '../hooks/use-flow-tree'
import { executionFocus, treeFocus } from '../lib/focus-info'
import { treeKeys as keys } from '../lib/keymap'
import { freshnessMark, stepStatus } from '../lib/step-status'
import type { TreeStep } from '../utils/flow-tree'

const actions = {
  Execute: { icon: md.reload, tooltip: 'New execution' },
  Pause: { icon: md.pause, tooltip: 'Pause execution' },
  Resume: { icon: md.play, tooltip: 'Resume execution' },
}
type Row = { key: string; name: string; parent?: string; item?: TreeStep }
export function FlowTree({
  tree,
  inspect,
}: {
  tree: ReturnType<typeof useFlowTree>
  inspect: () => void
}) {
  const commands = useExecutionCommands()
  const theme = useTheme()
  const buttons = useRef(new Map<string, BoxRenderable>())
  const { setFocusInfo } = useFocusInfo()
  const { byWorktree, groups, selected, collapsed, toggle } = tree
  const [open, setOpen] = useState(false)
  useOverlayFocus(open ? executionFocus.group : null)
  const rows: Row[] = []
  for (const group of groups) {
    rows.push({ key: group.key, name: group.name })
    if (!collapsed.has(group.key))
      for (const item of group.steps) {
        rows.push({
          key: `${group.key}/${item.step.id}`,
          name: item.step.displayName,
          parent: group.key,
          item,
        })
      }
  }
  const handles = useRef(new Map<string, PressableHandle>())
  const [cursor, setCursor] = useState<string>()
  const [hover, setHover] = useState<string>()
  const [tip, setTip] = useState<string>()
  useEffect(() => {
    setTip(undefined)
    if (!hover) return
    const timer = setTimeout(() => setTip(hover), 350)
    return () => clearTimeout(timer)
  }, [hover])
  const active =
    rows.find((row) => row.key === cursor) ??
    rows.find((row) => row.item && row.item === selected) ??
    rows[0]
  const index = active ? rows.indexOf(active) : -1
  function focus(row?: Row) {
    if (row) handles.current.get(row.key)?.focus()
  }
  const restore = useRef(false)
  useLayoutEffect(() => {
    if (!restore.current) return
    restore.current = false
    focus(active)
  })
  function switchGroup() {
    if (!tree.canGroup) return
    restore.current = true
    setCursor(undefined)
    setHover(undefined)
    tree.switchGroup()
  }
  function left() {
    if (active?.parent) focus(rows.find((row) => row.key === active.parent))
    else if (active && !collapsed.has(active.key)) toggle(active.key)
  }
  function right() {
    if (!active || active.item) return
    if (collapsed.has(active.key)) toggle(active.key)
    else if (rows[index + 1]?.parent === active.key) focus(rows[index + 1])
  }
  useShortcuts(
    [
      { shortcut: keys.up, run: () => focus(rows[index - 1]) },
      { shortcut: keys.down, run: () => focus(rows[index + 1]) },
      { shortcut: keys.left, run: left },
      { shortcut: keys.right, run: right },
      { shortcut: keys.first, run: () => focus(rows[0]) },
      { shortcut: keys.last, run: () => focus(rows.at(-1)) },
      { shortcut: keys.group, run: switchGroup },
      {
        shortcut: active?.item ? keys.inspect : keys.toggle,
        run: () => {
          if (active?.item) inspect()
          else if (active) toggle(active.key)
        },
      },
    ],
    () => !!active && !!handles.current.get(active.key)?.getNode()?.focused,
  )
  const command = commands.find(({ label }) => tip === `action:${label}`)
  const button = command && buttons.current.get(command.label)
  const hovered = rows.find((row) => row.key === tip)
  const item = hovered?.item
  if (tree.message)
    return <text fg={theme.mutedForeground}>{tree.message}</text>
  return (
    <box height="100%" minHeight={0}>
      <box
        height={1}
        flexDirection="row"
        marginBottom={1}
        justifyContent="space-between"
        flexShrink={0}
      >
        <Select
          open={open}
          onOpenChange={setOpen}
          disabled={!tree.canGroup}
          value={byWorktree ? 'worktree' : 'flow'}
          onValueChange={(value) => {
            if ((value === 'worktree') !== byWorktree) tree.switchGroup()
          }}
        >
          <SelectTrigger
            label="Group by"
            focusRing={false}
          >{`${byWorktree ? `${oct.git_branch} By Worktree` : `${cod.type_hierarchy} By Flow`} ${cod.chevron_down}`}</SelectTrigger>
          <SelectContent>
            <SelectItem value="flow">{`${cod.type_hierarchy} By Flow`}</SelectItem>
            <SelectItem value="worktree">{`${oct.git_branch} By Worktree`}</SelectItem>
          </SelectContent>
        </Select>
        <box flexDirection="row" gap={1} flexShrink={0}>
          {commands.map(({ label, run }) => {
            const key = `action:${label}`
            const show = () => setHover(key)
            const hide = () =>
              setHover((current) => (current === key ? undefined : current))
            return (
              // biome-ignore lint/a11y/noStaticElementInteractions: This box only measures the tooltip anchor. Button handles activation.
              // biome-ignore lint/a11y/useKeyWithMouseEvents: Keyboard focus on Button shows the same tooltip.
              <box
                key={label}
                ref={(node) => {
                  if (node) buttons.current.set(label, node)
                  else buttons.current.delete(label)
                }}
                onMouseOver={show}
                onMouseOut={hide}
              >
                <Button
                  icon={actions[label].icon}
                  label={label}
                  focusRing={false}
                  onFocus={show}
                  onBlur={hide}
                  onPress={() => {
                    hide()
                    setTip(undefined)
                    run()
                  }}
                />
              </box>
            )
          })}
        </box>
      </box>
      {rows.length === 0 ? (
        <text>{byWorktree ? 'No worktrees yet.' : 'No stages.'}</text>
      ) : (
        <ScrollArea label="Flow Tree" focusable={false}>
          {rows.map((row) => {
            const { item, key } = row
            const status = item && stepStatus[item.status]
            const mark = item && freshnessMark(item.status, item.freshness)
            return (
              <Pressable
                key={key}
                width="100%"
                paddingX={0}
                label="Flow Tree"
                focusRing={false}
                ref={(handle) => {
                  if (handle) handles.current.set(key, handle)
                  else handles.current.delete(key)
                }}
                selected={!!item && item === selected}
                tabStop={row === active}
                onFocus={() => {
                  setCursor(key)
                  if (item) tree.select(item)
                  setFocusInfo(treeFocus(!!item, tree.canGroup))
                }}
                onHoverChange={(over) => setHover(over ? key : undefined)}
                onPress={() => {
                  if (!item) toggle(key)
                }}
              >
                <text flexShrink={0} fg={status?.color ?? theme.foreground}>
                  {status
                    ? `  ${status.icon} `
                    : (collapsed.has(key)
                        ? cod.chevron_right
                        : cod.chevron_down) +
                      ' ' +
                      (byWorktree ? `${oct.git_branch} ` : '')}
                </text>
                <text
                  flexGrow={1}
                  flexShrink={1}
                  minWidth={0}
                  truncate
                  wrapMode="none"
                  fg={
                    item?.status === 'skipped' && item !== selected
                      ? theme.mutedForeground
                      : theme.foreground
                  }
                >
                  {row.name}
                </text>
                {item?.status === 'skipped' && (
                  <text flexShrink={0} fg={theme.mutedForeground}>
                    {' Skipped'}
                  </text>
                )}
                {mark && (
                  <text flexShrink={0} fg={mark.color}>
                    {mark.icon}
                  </text>
                )}
              </Pressable>
            )
          })}
        </ScrollArea>
      )}
      {command && button && (
        <Overlay
          {...tooltipDefaults}
          anchorPoint={{ x: button.screenX, y: button.screenY + button.height }}
          interactive={false}
          side="bottom"
          onClose={() => setTip(undefined)}
        >
          <text fg={theme.popoverForeground}>
            {actions[command.label].tooltip}
          </text>
        </Overlay>
      )}
      {hovered && item && (
        <Overlay
          {...tooltipDefaults}
          anchor={{ current: handles.current.get(hovered.key) ?? null }}
          interactive={false}
          side="right"
          onClose={() => setTip(undefined)}
        >
          <text fg={theme.popoverForeground}>
            {[
              item.step.displayName,
              `${stepStatus[item.status].label} · ${item.freshness}`,
              item.reason,
              item.run?.branch && `Chosen: ${item.run.branch.target}`,
              item.run?.worktree,
            ]
              .filter(Boolean)
              .join('\n')}
          </text>
        </Overlay>
      )}
    </box>
  )
}
