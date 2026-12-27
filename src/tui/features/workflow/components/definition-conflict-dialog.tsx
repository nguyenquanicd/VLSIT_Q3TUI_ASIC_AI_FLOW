import { useTerminalDimensions } from '@opentui/react'
import { Button } from '@tui/components/ui/button'
import { Dialog, DialogContent, DialogTitle } from '@tui/components/ui/dialog'
import { useOverlayFocus } from '@tui/hooks/use-focus-info'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import type { DefinitionDocument } from '../../../../api/workflow'
import { workflowFocus } from '../lib/focus-info'

export function DefinitionConflictDialog({
  disk,
  busy,
  error,
  close,
  reload,
  overwrite,
}: {
  disk: DefinitionDocument
  busy: boolean
  error: string
  close: () => void
  reload: () => void
  overwrite?: () => void
}) {
  const theme = useTheme()
  const { width } = useTerminalDimensions()
  useOverlayFocus(workflowFocus.author)
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close()
      }}
    >
      <DialogContent
        width={Math.min(width - 2, 58)}
        paddingY={1}
        gap={1}
        outsideDismiss={false}
      >
        <DialogTitle>Changed on disk</DialogTitle>
        <text>{`${disk.key.source.kind} / ${disk.key.id}/${disk.key.kind.toUpperCase()}.md`}</text>
        <text>{`Disk revision: ${disk.revision.slice(0, 12)}`}</text>
        <text>
          Overwrite replaces this disk revision with your draft. Reload opens
          the latest saved file and discards your draft.
        </text>
        {error && <text fg={theme.destructive}>{error}</text>}
        <box
          flexDirection="row"
          flexWrap="wrap"
          gap={1}
          justifyContent="flex-end"
        >
          <Button variant="ghost" autoFocus disabled={busy} onPress={close}>
            Cancel
          </Button>
          <Button variant="secondary" disabled={busy} onPress={reload}>
            Reload
          </Button>
          <Button
            variant="destructive"
            disabled={busy || !overwrite}
            onPress={overwrite}
          >
            Overwrite
          </Button>
        </box>
      </DialogContent>
    </Dialog>
  )
}
