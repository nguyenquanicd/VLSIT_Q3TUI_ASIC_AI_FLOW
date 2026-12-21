import { createCliRenderer } from '@opentui/core'
import {
  createRoot,
  useKeyboard,
  useRenderer,
  useTerminalDimensions,
} from '@opentui/react'
import { useState } from 'react'
import { themes } from '@tui/lib/ui/styles'
import { type Lane, renderLane, styles } from './wave'

export const transitions: Lane[] = [
  { name: 'clk', wave: 'p.........' },
  { name: 'logic', wave: '0.1.0z.1z0' },
  { name: 'unknown', wave: 'x0x1xzx=x.', data: ['A5'] },
  {
    name: 'bus',
    wave: '=0=1=z==.=',
    data: ['A0', 'B1', 'C2', 'D3', 'E4', 'F5'],
  },
]

const examples: { title: string; note: string; lanes: Lane[] }[] = [
  {
    title: 'UART TX',
    note: '8N1   /   0xA5   /   LSB first',
    lanes: [
      { name: 'baud_clk', wave: 'p.........' },
      {
        name: 'field',
        wave: '==========',
        data: ['ST', 'D0', 'D1', 'D2', 'D3', 'D4', 'D5', 'D6', 'D7', 'SP'],
      },
      { name: 'tx', wave: '01010.101.' },
      { name: 'value', wave: '==========', data: [...'0101001011'] },
    ],
  },
  {
    title: 'TX FIFO',
    note: 'Ready / valid handshake',
    lanes: [
      { name: 'clk', wave: 'p.........' },
      { name: 'valid', wave: '01....0.10' },
      { name: 'ready', wave: '0..101..1.' },
      { name: 'data', wave: 'x=..=.z.=x', data: ['A5', '3C', '7E'] },
    ],
  },
  {
    title: 'High impedance',
    note: 'Direct level changes',
    lanes: [
      { name: '0 to Z', wave: '0..z..0..z' },
      { name: '1 to Z', wave: '1..z..1..z' },
      { name: 'Z to 1', wave: 'z..1..z..1' },
      { name: 'Z to 0', wave: 'z..0..z..0' },
    ],
  },
  {
    title: 'Transitions',
    note: 'Low / High / Z / X / Data',
    lanes: transitions,
  },
]

export function Preview({
  compact = false,
  gallery = false,
}: {
  compact?: boolean
  gallery?: boolean
}) {
  const renderer = useRenderer()
  const { width, height } = useTerminalDimensions()
  const [light, setLight] = useState(false)
  const [example, setExample] = useState(gallery ? 3 : compact ? 2 : 0)
  const [cursor, move] = useState(3)
  const [zoom, setZoom] = useState(0)
  const [variant, setVariant] = useState(
    compact || gallery ? styles.indexOf('Compact') : 0,
  )
  const style = styles[variant] ?? styles[0]
  const sample = examples[example]!
  const theme = light ? themes.light : themes.dark
  const count = sample.lanes[0]!.wave.length
  const available = width - 18
  const scale = Math.min(
    14,
    Math.max(4, Math.floor(available / count / 2) * 2 + zoom),
  )
  const length = Math.max(1, Math.min(count, Math.floor(available / scale)))
  const first = Math.max(
    0,
    Math.min(count - length, cursor - Math.floor(length / 2)),
  )
  const beats = Array.from({ length }, (_, i) => i + first)
  const color = light
    ? ['#0369A1', '#047857', '#B45309', theme.chart4]
    : ['#63C7FF', '#54D6A3', '#FFBE67', theme.chart1]
  const gap = height >= 22 ? 1 : 0
  const laneGap = style === 'Compact' ? 1 : gap
  useKeyboard((key) => {
    if (key.eventType === 'release') return
    switch (key.name) {
      case 'q':
      case 'escape':
        renderer.destroy()
        break
      case 'v':
        setVariant((v) => (v + 1) % styles.length)
        break
      case 't':
        setLight((v) => !v)
        break
      case 'tab':
        setExample((v) => (v + 1) % examples.length)
        break
      case 'left':
        move((v) => Math.max(0, v - 1))
        break
      case 'right':
        move((v) => Math.min(count - 1, v + 1))
        break
      case 'up':
        if (scale < 14) setZoom((v) => v + 2)
        break
      case 'down':
        if (scale > 4) setZoom((v) => v - 2)
        break
    }
  })
  const tint = (i: number) =>
    i === cursor ? (light ? '#E9E1FB' : '#292338') : theme.background
  return (
    <box
      height="100%"
      backgroundColor={theme.background}
      paddingX={2}
      paddingY={gap}
    >
      <box flexDirection="row" height={1} gap={2}>
        <text fg={theme.foreground}>
          <strong>{sample.title}</strong>
        </text>
        <text
          fg={theme.mutedForeground}
          flexShrink={1}
          wrapMode="none"
          truncate
        >
          {sample.note}
        </text>
        <box flexGrow={1} />
        <text fg={theme.foreground} flexShrink={0}>
          {style}
        </text>
        <text
          fg={light ? theme.chart4 : theme.chart1}
        >{`Cycle ${cursor}`}</text>
      </box>
      <box flexGrow={1} minHeight={0} justifyContent="center" gap={laneGap}>
        <box height={1} flexDirection="row">
          <text width={9} fg={theme.mutedForeground}>
            SIGNAL
          </text>
          <text width={5} fg={theme.mutedForeground}>
            NOW
          </text>
          {beats.map((i) => (
            <text
              key={i}
              width={scale}
              bg={tint(i)}
              fg={i === cursor ? theme.foreground : theme.mutedForeground}
            >{`┊${String(i).padStart(scale / 2)}`}</text>
          ))}
        </box>
        {sample.lanes.map((lane, index) => {
          const { rows, values } = renderLane(lane, scale, style)
          const cells = rows.map((row) => Array.from(row))
          const fg = color[index]
          return (
            <box
              key={lane.name}
              flexDirection="row"
              height={rows.length}
              flexShrink={0}
              alignItems="center"
            >
              <text width={9} fg={theme.foreground}>
                {lane.name}
              </text>
              <text width={5} fg={fg}>
                {values[cursor]}
              </text>
              {beats.map((i) => (
                <text
                  key={i}
                  width={scale}
                  height={rows.length}
                  wrapMode="none"
                  fg={
                    values[i] === 'x'
                      ? theme.ring
                      : values[i] === 'z'
                        ? theme.mutedForeground
                        : fg
                  }
                  bg={tint(i)}
                >
                  {cells
                    .map((row) =>
                      row.slice(i * scale, (i + 1) * scale).join(''),
                    )
                    .join('\n')}
                </text>
              ))}
            </box>
          )
        })}
      </box>
      <text fg={theme.mutedForeground} height={1} wrapMode="none">
        {'V Style    ← → Cycle    ↑ ↓ Zoom    Tab Example    T Theme    Q Quit'}
      </text>
    </box>
  )
}

if (import.meta.main)
  createRoot(await createCliRenderer()).render(
    <Preview
      compact={process.argv.includes('--compact')}
      gallery={process.argv.includes('--transitions')}
    />,
  )
