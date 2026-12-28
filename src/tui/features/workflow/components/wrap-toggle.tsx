import { Button } from '@tui/components/ui/button'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import type { useEditorWrap } from '../hooks/use-editor-wrap'

type Wrap = ReturnType<typeof useEditorWrap>

export function canToggleWrap(wrap: Wrap) {
  return wrap.status !== 'reading' && wrap.status !== 'writing'
}

export function WrapToggle({
  id,
  wrap,
  focusEditor,
  onFocus,
}: {
  id: string
  wrap: Wrap
  focusEditor: () => void
  onFocus?: () => void
}) {
  const retry = wrap.status === 'read-error' || wrap.status === 'write-error'
  return (
    <Button
      id={id}
      variant="ghost"
      paddingX={0}
      disabled={!canToggleWrap(wrap)}
      onFocus={onFocus}
      onPress={() => {
        if (canToggleWrap(wrap)) wrap.activate()
        // Leave selection and typing in the same editor after a pointer press.
        focusEditor()
      }}
    >
      {`${retry ? 'Retry wrap' : 'Wrap'}: ${wrap.enabled ? 'on' : 'off'}`}
    </Button>
  )
}

export function WrapError({ wrap }: { wrap: Wrap }) {
  const theme = useTheme()
  if (wrap.status !== 'read-error' && wrap.status !== 'write-error') return null
  return (
    <text fg={theme.destructive} flexShrink={0}>
      {wrap.status === 'read-error' ? 'Wrap not loaded.' : 'Wrap not saved.'}
    </text>
  )
}
