import { useTheme } from '@tui/lib/ui/theme/use-theme'

const wordmark = [
  '  ██████████████',
  '  ██  ██    ██████████                ██       VLSIT',
  ' ██  ██████████▄▄▄ ██████ ██████████████████',
  '██ ███    ██ ▀▀▀████  ██ ████ ██████ ██',
  '████████████████████████████████████████████',
]
const q3Widths = [20, 20, 19, 18, 17]
export const brandingWidth = Math.max(
  ...wordmark.map((row) => Bun.stringWidth(row)),
)
export function Branding({ compact }: { compact: boolean }) {
  const theme = useTheme()
  if (compact)
    return (
      <text fg={theme.foreground} wrapMode="none">
        <strong>
          <span fg={theme.primary}>Q3</span> Studio{' '}
          <span fg={theme.primary}>VLSIT</span>
        </strong>
      </text>
    )
  return (
    <box flexShrink={0} width={brandingWidth} flexDirection="column">
      {wordmark.map((row, index) => {
        const end = q3Widths[index]
        return (
          <text
            key={row}
            height={1}
            wrapMode="none"
            selectable={false}
            fg={theme.foreground}
          >
            <span fg={theme.primary}>{row.slice(0, end)}</span>
            {row.slice(end, index === 1 ? -5 : undefined)}
            {index === 1 && <span fg={theme.primary}>VLSIT</span>}
          </text>
        )
      })}
    </box>
  )
}
