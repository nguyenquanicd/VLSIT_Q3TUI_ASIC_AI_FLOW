import { useTerminalDimensions } from '@opentui/react'
import { useState } from 'react'
import { Button } from '@tui/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogTitle,
} from '@tui/components/ui/dialog'
import { Input } from '@tui/components/ui/input'
import { useOverlayFocus } from '@tui/hooks/use-focus-info'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import {
  isTicketIntervention,
  type Question,
  type TicketIntervention,
} from '../../../../api/tickets'
import { ticketFocus } from '../lib/focus-info'

export function EscalationDialog({
  kind,
  question,
  busy,
  error,
  dismiss,
  submit,
}: {
  kind: TicketIntervention['kind']
  question: Question
  busy: boolean
  error?: string
  dismiss: () => void
  submit: (action: TicketIntervention) => void
}) {
  const theme = useTheme()
  const { width } = useTerminalDimensions()
  const extend = kind === 'extend'
  const [value, setValue] = useState('')
  const commit = value.trim()
  const action: TicketIntervention = extend
    ? { kind: 'extend', attempts: /^\d+$/.test(value) ? Number(value) : 0 }
    : value
      ? { kind: 'verify', commit }
      : { kind: 'verify' }
  const valid = isTicketIntervention(action)
  useOverlayFocus(extend ? ticketFocus.extend : ticketFocus.verify)
  function confirm() {
    if (!valid || busy) return
    submit(action)
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) dismiss()
      }}
    >
      <DialogContent
        width={Math.max(1, Math.min(72, width - 4))}
        paddingY={1}
        gap={1}
      >
        <DialogTitle>
          {extend ? 'Extend attempts' : 'Verify repair'}
        </DialogTitle>
        <text truncate wrapMode="none" fg={theme.mutedForeground}>
          {question.context.workId} · {question.context.revision}
        </text>
        <box>
          <text>
            {extend
              ? 'Additional attempts (1–100)'
              : 'Full prior commit ID (optional)'}
          </text>
          <Input
            autoFocus
            focusRing={false}
            label={extend ? 'Attempts' : 'Commit'}
            placeholder={
              extend ? 'Enter a number' : 'Leave blank for the edited worktree'
            }
            value={value}
            onValueChange={setValue}
            readOnly={busy}
            invalid={!!value && !valid}
            onSubmit={confirm}
          />
        </box>
        {error ? (
          <text fg={theme.destructive}>{error}</text>
        ) : value && !valid ? (
          <text fg={theme.destructive}>
            {extend
              ? 'Enter a whole number from 1 to 100.'
              : 'Enter a full commit ID or clear the field.'}
          </text>
        ) : null}
        <DialogFooter>
          <Button variant="ghost" disabled={busy} onPress={dismiss}>
            Leave waiting
          </Button>
          <Button disabled={busy || !valid} onPress={confirm}>
            {extend
              ? 'Authorize'
              : commit
                ? 'Verify commit'
                : 'Verify worktree'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
