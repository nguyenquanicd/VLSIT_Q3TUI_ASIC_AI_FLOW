import { useTerminalDimensions } from '@opentui/react'
import { useState } from 'react'
import { Button } from '@tui/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogTitle,
} from '@tui/components/ui/dialog'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
} from '@tui/components/ui/select'
import { Textarea } from '@tui/components/ui/textarea'
import { useOverlayFocus } from '@tui/hooks/use-focus-info'
import { cod } from '@tui/lib/ui/nerd-fonts/sets/cod'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import type { useTicketResolution } from '../hooks/use-ticket-resolution'
import { ticketFocus } from '../lib/focus-info'

export function ResolveDialog({
  resolution: r,
}: {
  resolution: ReturnType<typeof useTicketResolution>
}) {
  const { width, height } = useTerminalDimensions()
  const theme = useTheme()
  const [repair, setRepair] = useState(false)
  const [reason, setReason] = useState('')
  useOverlayFocus(ticketFocus.resolve)
  const ticket = r.dialog?.ticket
  const unanswered = !repair && !!ticket?.openQuestions.length
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) r.close()
      }}
    >
      <DialogContent
        width={Math.max(1, Math.min(width - 4, 68))}
        paddingY={1}
        gap={1}
      >
        <DialogTitle>Resolve ticket</DialogTitle>
        <text truncate wrapMode="none" fg={theme.mutedForeground}>
          {ticket?.title}
        </text>
        <box flexDirection="row" gap={2}>
          <text>Resolution</text>
          <Select
            value={repair ? 'repair' : 'no_change'}
            disabled={r.busy}
            onValueChange={(value) => setRepair(value === 'repair')}
          >
            <SelectTrigger label="Resolution">{`${repair ? 'Repair' : 'No change'} ${cod.chevron_down}`}</SelectTrigger>
            <SelectContent>
              <SelectItem value="no_change">No change</SelectItem>
              <SelectItem value="repair">Repair</SelectItem>
            </SelectContent>
          </Select>
        </box>
        <box>
          <text>Reason</text>
          <Textarea
            label="Reason"
            placeholder="Explain the decision"
            height={height < 26 ? 2 : 4}
            value={reason}
            onValueChange={setReason}
            readOnly={r.busy}
          />
        </box>
        {r.error || unanswered ? (
          <text fg={theme.destructive}>
            {r.error || 'Answer the open questions before closing this ticket.'}
          </text>
        ) : (
          <text fg={theme.mutedForeground}>
            {repair
              ? 'Save the decision now. Review the plan before starting repair.'
              : 'Close this ticket without changing the output.'}
          </text>
        )}
        <DialogFooter>
          <Button autoFocus variant="ghost" disabled={r.busy} onPress={r.close}>
            Cancel
          </Button>
          <Button
            disabled={r.busy || !reason.trim() || unanswered}
            onPress={() => r.decide(repair ? 'repair' : 'no_change', reason)}
          >
            {repair ? 'Save and preview' : 'Close ticket'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
