import { useMemo } from 'react'
import { themes } from '@tui/lib/ui/styles'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import { useViewerWindow } from '../hooks/use-viewer-window'
import { drawLane, type WaveformData } from '../utils/waveform'

export function Waveform({ wave }: { wave: WaveformData }) {
  const theme = useTheme()
  const light = theme.background === themes.light.background
  const { root, header, start, count } = useViewerWindow(2)
  const { width, margin, cycles, lanes } = wave
  const ruler = useMemo(
    () =>
      ' '.repeat(margin) +
      Array.from({ length: cycles }, (_, i) => String(i).padEnd(width)).join(
        '',
      ),
    [cycles, width, margin],
  )
  const rows = useMemo(
    () =>
      lanes.slice(start, start + count).map((lane) => ({
        lane,
        line: drawLane(lane, width).rows[0],
        color: /[pPnN]/.test(lane.wave)
          ? light
            ? '#0369A1'
            : '#63C7FF'
          : /[=2-9]/.test(lane.wave)
            ? light
              ? '#047857'
              : '#54D6A3'
            : /^[xz.]+$/.test(lane.wave)
              ? theme.mutedForeground
              : theme.foreground,
      })),
    [lanes, width, start, count, theme, light],
  )
  return (
    <box
      ref={root}
      width={margin + cycles * width}
      height={lanes.length * 2 + 1}
      flexShrink={0}
    >
      <box position="absolute" top={start * 2 + 2} gap={1}>
        {rows.map((row) => (
          <box key={row.lane.id} flexDirection="row" height={1}>
            <text width={margin} fg={theme.foreground}>
              {row.lane.name}
            </text>
            <text wrapMode="none" fg={row.color}>
              {row.line}
            </text>
          </box>
        ))}
      </box>
      <box ref={header} position="absolute" backgroundColor={theme.background}>
        <text fg={theme.mutedForeground} wrapMode="none">
          {ruler}
        </text>
      </box>
    </box>
  )
}
