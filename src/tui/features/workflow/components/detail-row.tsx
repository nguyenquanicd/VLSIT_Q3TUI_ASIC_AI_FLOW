import { type Ref, useEffect, useImperativeHandle, useState } from 'react'
import { Badge } from '@tui/components/ui/badge'
import { cod } from '@tui/lib/ui/nerd-fonts/sets/cod'
import { Overlay } from '@tui/lib/ui/overlay/overlay'
import type { PressableHandle } from '@tui/lib/ui/pressable'
import { tooltipDefaults } from '@tui/lib/ui/styles'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import { usePressable } from '@tui/lib/ui/use-press'
import type { DetailRow as Row } from '../utils/detail-rows'

export function DetailRow({
  row,
  keyWidth,
  active,
  collapsed,
  onFocus,
  onToggle,
  ref,
}: {
  row: Row
  keyWidth: number
  active: boolean
  collapsed: boolean
  onFocus: () => void
  onToggle: () => void
  ref: Ref<PressableHandle>
}) {
  const theme = useTheme()
  const { props, events, handle, hovered, focused } = usePressable({
    label: row.label,
    tabStop: active,
    onFocus,
    onPress: row.leaf ? undefined : onToggle,
  })
  useImperativeHandle(
    ref,
    () => ({ ...handle, getNode: () => props.ref.current }),
    [handle, props.ref],
  )
  const [tip, setTip] = useState(false)
  const show = !!row.path && (hovered || focused)
  useEffect(() => {
    if (!show) {
      setTip(false)
      return
    }
    const timer = setTimeout(() => setTip(true), 350)
    return () => clearTimeout(timer)
  }, [show])
  const prefix = row.leaf
    ? ' '
    : collapsed
      ? cod.chevron_right
      : cod.chevron_down
  return (
    <box
      {...props}
      {...events}
      width="100%"
      flexDirection="row"
      flexShrink={0}
      backgroundColor={hovered || focused ? theme.accent : undefined}
    >
      <box
        width={keyWidth}
        paddingLeft={Math.min(row.depth * 2, keyWidth - 7)}
        paddingRight={1}
        flexShrink={0}
      >
        <text
          selectable={false}
          fg={theme.mutedForeground}
        >{`${prefix} ${row.label}`}</text>
      </box>
      <box flexGrow={1} flexBasis={0} minWidth={0}>
        {row.leaf ? (
          <text selectable={false}>{row.value}</text>
        ) : (
          <Badge variant="secondary">{row.value}</Badge>
        )}
      </box>
      {tip && show && (
        <Overlay
          {...tooltipDefaults}
          width="auto"
          maxWidth={props.ref.current?.width}
          anchor={{ current: { ...handle, getNode: () => props.ref.current } }}
          side="top"
          interactive={false}
          onClose={() => setTip(false)}
        >
          <text fg={theme.popoverForeground}>{row.path}</text>
        </Overlay>
      )}
    </box>
  )
}
