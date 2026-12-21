import { SyntaxStyle } from '@opentui/core'
import { useRenderer } from '@opentui/react'
import { useEffect, useMemo } from 'react'
import { useTheme } from '@tui/lib/ui/theme/use-theme'

export function useEditorSyntax() {
  const renderer = useRenderer()
  const theme = useTheme()
  const style = useMemo(
    () =>
      SyntaxStyle.fromStyles(
        {
          default: { fg: theme.foreground },
          property: { fg: '#7aa2f7' },
          heading: { fg: '#7aa2f7', bold: true },
          string: { fg: '#9ece6a' },
          number: { fg: '#ff9e64' },
          boolean: { fg: '#bb9af7' },
          null: { fg: '#f7768e' },
          punctuation: { fg: '#c0caf5' },
          link: { fg: '#7dcfff', underline: true },
          strong: { fg: theme.foreground, bold: true },
          italic: { fg: theme.foreground, italic: true },
          comment: { fg: theme.mutedForeground, italic: true },
        },
        renderer.nativeScene,
      ),
    [renderer, theme],
  )
  useEffect(() => () => style.destroy(), [style])
  return style
}
