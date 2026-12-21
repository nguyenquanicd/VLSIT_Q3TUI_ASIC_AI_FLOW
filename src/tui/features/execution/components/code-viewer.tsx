import { useMemo } from 'react'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import { useViewerWindow } from '../hooks/use-viewer-window'
import { codeWindow, indexCode } from '../utils/code'

export function CodeViewer({ source, path }: { source: string; path: string }) {
  const theme = useTheme()
  const { root, start, count } = useViewerWindow(1)
  const code = useMemo(() => indexCode(source, path), [source, path])
  const content = useMemo(
    () => codeWindow(code, start, count, theme),
    [code, start, count, theme],
  )
  return (
    <box
      ref={root}
      flexShrink={0}
      width={code.width}
      height={code.lines.length}
    >
      <text
        id={`source-lines-${start}`}
        selectable
        position="absolute"
        top={start}
        width={code.width}
        wrapMode="none"
        content={content}
      />
    </box>
  )
}
