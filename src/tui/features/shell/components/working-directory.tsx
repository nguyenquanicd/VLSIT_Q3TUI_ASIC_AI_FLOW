import { useTerminalDimensions } from '@opentui/react'
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@tui/components/ui/tooltip'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import { useBoxSize } from '@tui/lib/ui/use-box-size'

function fitDirectory(path: string, width: number) {
  if (Bun.stringWidth(path) <= width) return path
  const trimmed = path.replace(/[\\/]+$/, '')
  for (const match of trimmed.matchAll(/[\\/]/g)) {
    const candidate = `…${trimmed.slice(match.index)}`
    if (Bun.stringWidth(candidate) <= width) return candidate
  }
  const name = trimmed.split(/[\\/]/).at(-1) ?? ''
  return Bun.stringWidth(name) <= width ? name : ''
}

export function WorkingDirectory({ path }: { path: string }) {
  const theme = useTheme()
  const { width } = useTerminalDimensions()
  const box = useBoxSize()
  const label = fitDirectory(path, box.width - 2)
  return (
    <box
      ref={box.ref}
      onSizeChange={box.onSizeChange}
      renderBefore={box.renderBefore}
      flexGrow={1}
      flexBasis={0}
      minWidth={0}
      height={1}
      flexDirection="row"
      justifyContent="center"
      overflow="hidden"
    >
      {label && (
        <box width={Bun.stringWidth(label) + 2}>
          <Tooltip>
            <TooltipTrigger label="CWD">
              <text fg={theme.mutedForeground} wrapMode="none">
                {label}
              </text>
            </TooltipTrigger>
            <TooltipContent width="auto" maxWidth={width - 2}>
              {path}
            </TooltipContent>
          </Tooltip>
        </box>
      )}
    </box>
  )
}
