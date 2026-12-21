import { useTerminalDimensions } from '@opentui/react'
import { Button } from '@tui/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogTitle,
} from '@tui/components/ui/dialog'
import { useOverlayFocus } from '@tui/hooks/use-focus-info'
import type { ToolCall } from '../../../../api/tools'
import { toolFocus } from '../lib/focus-info'

export function InterruptDialog({
  call,
  close,
  confirm,
}: {
  call: ToolCall
  close: () => void
  confirm: () => void
}) {
  const { width } = useTerminalDimensions()
  useOverlayFocus(toolFocus.interrupt)
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close()
      }}
    >
      <DialogContent
        width={Math.max(1, Math.min(width - 4, 60))}
        paddingY={1}
        gap={1}
      >
        <DialogTitle>{`Interrupt ${call.tool}?`}</DialogTitle>
        <text>
          Stop {call.stepId} in {call.worktree}? This task will wait for Retry.
          Logs and partial files will be kept.
        </text>
        <DialogFooter>
          <Button autoFocus variant="ghost" onPress={close}>
            Cancel
          </Button>
          <Button variant="destructive" onPress={confirm}>
            Interrupt
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
