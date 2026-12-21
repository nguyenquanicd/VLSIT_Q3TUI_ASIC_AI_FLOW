import { MouseButton } from '@opentui/core'
import { useTerminalDimensions } from '@opentui/react'
import { useRef } from 'react'
import { cod } from '@tui/lib/ui/nerd-fonts/sets/cod'
import { Overlay } from '@tui/lib/ui/overlay/panel'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import type { Completion } from '../utils/definition-completions'

const icons = {
  Parameter: cod.symbol_parameter,
  Invocation: cod.symbol_event,
  Tool: cod.tools,
  Model: cod.symbol_interface,
  Asset: cod.symbol_file,
  Skill: cod.symbol_misc,
  Property: cod.symbol_property,
  Enum: cod.symbol_enum_member,
  Stage: cod.layers,
  Step: cod.symbol_method,
  Task: cod.symbol_class,
  Artifact: cod.symbol_file,
}
export type Suggestions = Completion & {
  x: number
  y: number
  index: number
}
export function CompletionPopup({
  list,
  close,
  accept,
  select,
}: {
  list: Suggestions
  close: () => void
  accept: (item: string) => void
  select: (index: number) => void
}) {
  const theme = useTheme()
  const { width, height } = useTerminalDimensions()
  const pressed = useRef<string | undefined>(undefined)
  const { x, y, index, options, category } = list
  const count = Math.min(8, options.length, Math.max(y - 1, height - y - 2))
  const current = options[index]
  if (!current || count < 1) return null
  const offset = Math.max(0, index - count + 1)
  const text = list.details?.get(current)
  const docs = !!text && width >= 100
  const space = Math.max(1, Math.max(y - 1, height - y - 2))
  const h = docs ? Math.min(space, Math.max(count, 3)) : count
  const w = Math.min(width, docs ? 62 : 30)
  const left = Math.max(
    0,
    Math.min(width - w, x - Bun.stringWidth(list.prefix)),
  )
  return (
    <Overlay
      interactive={false}
      anchorPoint={{ x: left, y }}
      width={w}
      height={h}
      paddingX={0}
      paddingY={0}
      gap={0}
      onClose={close}
    >
      <box flexDirection="row" height={h}>
        <box width={docs ? 30 : w} overflow="hidden">
          {options.slice(offset, offset + count).map((label, i) => {
            const selected = i + offset === index
            const fg = selected ? theme.accentForeground : theme.foreground
            const size = (docs ? 30 : w) - 5 - category.length
            const name =
              Bun.stringWidth(label) > size
                ? `${label.slice(0, Math.max(0, size - 1))}~`
                : label
            return (
              // biome-ignore lint/a11y/noStaticElementInteractions: The editor handles keyboard selection for all options.
              <text
                key={label}
                selectable={false}
                height={1}
                wrapMode="none"
                fg={fg}
                bg={selected ? theme.accent : undefined}
                onMouseMove={() => select(i + offset)}
                onMouseDown={(e) => {
                  if (e.button === MouseButton.LEFT) pressed.current = label
                  e.stopPropagation()
                }}
                onMouseUp={(e) => {
                  if (
                    !e.isDragging &&
                    pressed.current === label &&
                    e.button === MouseButton.LEFT
                  )
                    accept(label)
                  pressed.current = undefined
                  e.stopPropagation()
                }}
              >
                <span fg={theme.chart2}>{` ${icons[category]} `}</span>
                {name}
                <span fg={selected ? fg : theme.mutedForeground}>
                  {' '.repeat(Math.max(1, size - Bun.stringWidth(name) + 1)) +
                    category}
                </span>
              </text>
            )
          })}
        </box>
        {docs && (
          <box
            width={32}
            height={h}
            paddingX={1}
            overflow="hidden"
            backgroundColor={theme.secondary}
          >
            <text selectable={false} fg={theme.foreground}>
              {text}
            </text>
          </box>
        )}
      </box>
    </Overlay>
  )
}
