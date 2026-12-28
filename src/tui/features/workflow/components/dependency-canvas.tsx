import {
  type BoxRenderable,
  MouseButton,
  type MouseEvent,
  type ScrollBoxRenderable,
} from '@opentui/core'
import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { useFocusInfo } from '@tui/hooks/use-focus-info'
import { useShortcuts } from '@tui/hooks/use-shortcut'
import { useFocusable } from '@tui/lib/ui/focus/use-focusable'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import { workflowFocus } from '../lib/focus-info'
import { diagramKeys as keys } from '../lib/keymap'
import type { DependencyDiagram, Target } from '../utils/dependency-diagram'

export function DependencyCanvas({
  title,
  diagram,
  current,
  choose,
  details,
  expanded = false,
}: {
  title: string
  diagram: DependencyDiagram
  current?: Target
  choose: (target: Target) => void
  details: () => void
  expanded?: boolean
}) {
  const theme = useTheme()
  const { setFocusInfo } = useFocusInfo()
  const { rows, width, targets, cells } = diagram
  const [hover, setHover] = useState<Target>()
  const pressed = useRef<Target | undefined>(undefined)
  const viewport = useRef<ScrollBoxRenderable>(null)
  const focus = useFocusable<BoxRenderable>({
    label: title,
    autoFocus: expanded,
    onFocus: () => setFocusInfo(workflowFocus.diagram(title)),
  })
  const props = focus.getFocusProps()
  const nodes = targets.filter((t) => !t.edge && !('steps' in t.node))
  const active = current ?? nodes[0]
  const { x, y } = active ?? {}
  const reveal = useCallback(() => {
    const box = viewport.current
    if (x === undefined || y === undefined || !box) return
    const w = box.viewport.width,
      h = box.viewport.height
    if (!w || !h) return
    const left = box.scrollLeft,
      top = box.scrollTop
    box.scrollTo({
      x:
        x < left + 7 || x >= left + w - 7
          ? Math.max(0, x - Math.floor(w / 2))
          : left,
      y:
        y < top + 1 || y >= top + h - 1
          ? Math.max(0, y - Math.floor(h / 2))
          : top,
    })
  }, [x, y])
  useLayoutEffect(reveal, [reveal])
  function move(dx: number, dy: number) {
    if (!active) return
    const start =
      active.edge && 'kind' in active.edge
        ? (nodes.find((node) => node.node === active.node) ?? active)
        : active
    let best: Target | undefined
    let score = Infinity
    for (const t of nodes) {
      const x = t.x - start.x,
        y = t.y - start.y
      const distance = x * dx + y * dy
      if (distance <= 0) continue
      const cost = distance + Math.abs(x * dy - y * dx) * 2
      if (cost < score) {
        score = cost
        best = t
      }
    }
    if (best) choose(best)
  }
  const origin = useRef<string | undefined>(undefined)
  function cycle() {
    if (!active) return
    if ('steps' in active.node) return
    if (!active.edge || !origin.current) origin.current = active.node.id
    const links = targets.filter(
      (t) =>
        t.edge &&
        (t.edge.from === origin.current || t.edge.to === origin.current),
    )
    const next = links.length
      ? links[(links.indexOf(active) + 1) % links.length]
      : undefined
    if (next) choose(next)
  }
  function selectStage() {
    const node = active?.node
    if (!node || 'fields' in node) return
    const target =
      'steps' in node
        ? nodes.find((t) => t.node === node.steps[0])
        : targets.find((t) => 'steps' in t.node && t.node.steps.includes(node))
    if (target) choose(target)
  }
  useShortcuts(
    [
      { shortcut: keys.up, run: () => move(0, -1) },
      { shortcut: keys.down, run: () => move(0, 1) },
      { shortcut: keys.left, run: () => move(-1, 0) },
      { shortcut: keys.right, run: () => move(1, 0) },
      { shortcut: keys.edge, run: cycle },
      { shortcut: keys.stage, run: selectStage },
      {
        shortcut: keys.details,
        run: () => {
          if (active) choose(active)
          details()
        },
      },
    ],
    () => !!props.ref.current?.focused,
  )
  function hit(e: MouseEvent) {
    const node = props.ref.current
    if (!node) return
    const x = e.x - node.screenX,
      y = e.y - node.screenY
    if (x >= 0 && x < width && y >= 0 && y < rows.length)
      return cells.get(y * width + x)
  }
  const highlight = current ?? (focus.focused ? active : undefined)
  return (
    <scrollbox
      ref={viewport}
      onSizeChange={() => queueMicrotask(reveal)}
      focusable={false}
      flexGrow={1}
      minHeight={0}
      scrollX
      scrollY
    >
      {/* biome-ignore lint/a11y/noStaticElementInteractions: The focus scope and diagram shortcuts handle keyboard navigation. */}
      {/* biome-ignore lint/a11y/useKeyWithMouseEvents: Pointer hover is independent of keyboard selection. */}
      <box
        {...props}
        width={width}
        height={rows.length}
        flexShrink={0}
        onSizeChange={() => queueMicrotask(reveal)}
        onMouseDown={(event) => {
          props.onMouseDown(event)
          if (event.button === MouseButton.LEFT) pressed.current = hit(event)
        }}
        onMouseUp={(event) => {
          const target = hit(event)
          if (
            event.button === MouseButton.LEFT &&
            !event.isDragging &&
            target &&
            target === pressed.current
          ) {
            origin.current = undefined
            choose(target)
          }
          pressed.current = undefined
        }}
        onMouseMove={(event) => setHover(hit(event))}
        onMouseOut={() => {
          setHover(undefined)
          pressed.current = undefined
        }}
      >
        <text
          width={width}
          height={rows.length}
          selectable={false}
          wrapMode="none"
        >
          {diagram.runs.map(({ text, position, target, block }) => {
            const selected =
              highlight && (target === highlight || block === highlight)
            const over = hover && (target === hover || block === hover)
            return (
              <span
                key={position}
                fg={
                  selected
                    ? theme.chart2
                    : over
                      ? theme.chart1
                      : target?.edge && 'kind' in target.edge
                        ? target.edge.kind === 'feedback'
                          ? theme.chart3
                          : target.edge.rule.returning
                            ? theme.chart4
                            : theme.chart1
                        : target && 'steps' in target.node
                          ? theme.mutedForeground
                          : theme.foreground
                }
              >
                {text}
              </span>
            )
          })}
        </text>
      </box>
    </scrollbox>
  )
}
