import { useMemo } from 'react'
import { ScrollArea } from '@tui/components/ui/scroll-area'
import { useFocusInfo } from '@tui/hooks/use-focus-info'
import { useTreeNavigation } from '@tui/hooks/use-tree-navigation'
import { useBoxSize } from '@tui/lib/ui/use-box-size'
import { workflowFocus } from '../lib/focus-info'
import { type Details, detailRows } from '../utils/detail-rows'
import { DetailRow } from './detail-row'

export function DefinitionDetails({
  fields,
  doc,
  node,
  edges,
  route,
  flow,
  stageFile,
}: Details) {
  const size = useBoxSize()
  const { setFocusInfo } = useFocusInfo()
  const rows = useMemo(
    () => detailRows({ fields, doc, node, edges, route, flow, stageFile }),
    [fields, doc, node, edges, route, flow, stageFile],
  )
  const { visible, active, handles, setCursor, collapsed, toggle } =
    useTreeNavigation(rows, undefined)
  const keyWidth = Math.min(
    Math.max(14, Math.floor(size.width * 0.4)),
    Math.max(
      18,
      ...visible.map((row) => row.depth * 2 + 3 + Bun.stringWidth(row.label)),
    ),
  )
  return (
    <box
      ref={size.ref}
      onSizeChange={size.onSizeChange}
      height="100%"
      minHeight={0}
    >
      <ScrollArea
        height="100%"
        label="Details"
        focusable={false}
        focusRing={false}
      >
        {visible.map((row) => (
          <DetailRow
            key={row.key}
            row={row}
            keyWidth={keyWidth}
            active={row === active}
            collapsed={collapsed.has(row.key)}
            ref={(handle) => {
              if (handle) handles.current.set(row.key, handle)
              else handles.current.delete(row.key)
            }}
            onFocus={() => {
              setCursor(row.key)
              setFocusInfo(workflowFocus.details(!row.leaf))
            }}
            onToggle={() => toggle(row.key)}
          />
        ))}
      </ScrollArea>
    </box>
  )
}
