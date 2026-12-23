import { useTerminalDimensions } from '@opentui/react'
import { useState } from 'react'
import { Button } from '@tui/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogTitle,
} from '@tui/components/ui/dialog'
import { ScrollArea } from '@tui/components/ui/scroll-area'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
} from '@tui/components/ui/select'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@tui/components/ui/table'
import { useOverlayFocus } from '@tui/hooks/use-focus-info'
import { cod } from '@tui/lib/ui/nerd-fonts/sets/cod'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import type { ConfirmRepairRequest } from '../../../../api/review'
import type { useTicketResolution } from '../hooks/use-ticket-resolution'
import { ticketFocus } from '../lib/focus-info'
import { participant } from '../utils/ticket'

export function RepairDialog({
  resolution: r,
}: {
  resolution: ReturnType<typeof useTicketResolution>
}) {
  const { width, height } = useTerminalDimensions()
  const theme = useTheme()
  const [selected, setSelected] = useState<{
    id: string
    choice: NonNullable<ConfirmRepairRequest['affectedRuns']>
  }>()
  useOverlayFocus(ticketFocus.repair)
  const ticket = r.dialog?.ticket
  const proposal = ticket?.proposal
  const plan = r.preview
  const choice = selected?.id === plan?.id ? selected?.choice : undefined
  const checkout = plan?.source === 'invocation'
  const repair = plan?.repair
  const blocked = repair?.kind === 'blocked'
  const affected = plan?.affectedRuns ?? []
  const grants = repair?.kind === 'new' ? repair.delegation : []
  const dialogWidth = Math.max(1, Math.min(94, width - 4))
  const worktree =
    Bun.stringWidth(r.worktree) > dialogWidth - 20
      ? r.worktree.split(/[\\/]/).filter(Boolean).slice(-2).join('/')
      : r.worktree
  const detailWidth = Math.max(
    68,
    14 + Bun.stringWidth(worktree),
    14 + (plan?.result.revision.length ?? 0),
  )
  const narrow = dialogWidth - 5 < detailWidth
  const rows = affected.length + grants.length
  const detailRows = 4 + (proposal ? 3 : 0) + Number(checkout)
  const select = !!affected.length && !blocked && !r.error
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) r.close()
      }}
    >
      <DialogContent width={dialogWidth} paddingY={1} gap={1}>
        <DialogTitle>Preview repair</DialogTitle>
        {ticket && (
          <text truncate wrapMode="none" fg={theme.mutedForeground}>
            {ticket.title}
          </text>
        )}
        {plan && repair && ticket && (
          <>
            <ScrollArea
              label="Repair details"
              height={Math.max(
                2,
                Math.min(
                  detailRows + Number(narrow) + (rows ? 2 * (rows + 1) + 1 : 0),
                  height - (select ? 14 : 12),
                  22,
                ),
              )}
              orientation={narrow ? 'both' : 'vertical'}
              focusRing={false}
            >
              <box
                width={narrow ? detailWidth : '100%'}
                paddingX={1}
                flexShrink={0}
              >
                {proposal ? (
                  <>
                    <text>{`Recipient   ${proposal.recipient}`}</text>
                    <text>{`Target      ${proposal.artifactId}`}</text>
                    <text>{`Reason      ${proposal.reason}`}</text>
                    <text>{`Change      ${proposal.change}`}</text>
                  </>
                ) : (
                  <text>{`Step        ${participant(ticket.recipient)}`}</text>
                )}
                {checkout && (
                  <text>{`Source run  ${plan.result.stepRunId}`}</text>
                )}
                <text>{`${checkout ? 'Checkout' : 'Worktree'}    ${worktree}`}</text>
                <text>{`Revision    ${plan.result.revision}`}</text>
                <text>{`Execution   ${repair.kind === 'new' ? 'New execution' : repair.executionId}`}</text>
                {rows > 0 && (
                  <box marginTop={1}>
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>
                            {affected.length ? 'Affected step' : 'Step'}
                          </TableHead>
                          {affected.length ? (
                            <TableHead width={40}>Run ID</TableHead>
                          ) : (
                            <TableHead width={40}>
                              Gate / Assistant permissions
                            </TableHead>
                          )}
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {affected.map((row) => (
                          <TableRow key={row.stepRunId}>
                            <TableCell>{row.stepId}</TableCell>
                            <TableCell width={40}>{row.stepRunId}</TableCell>
                          </TableRow>
                        ))}
                        {grants.map((row) => (
                          <TableRow key={row.stepId}>
                            <TableCell>{row.stepId}</TableCell>
                            <TableCell width={40}>
                              {[
                                row.gate,
                                row.approval && 'Approve',
                                row.questions && 'Reply',
                              ]
                                .filter(Boolean)
                                .join(' / ')}
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </box>
                )}
              </box>
            </ScrollArea>
            {select && (
              <box flexDirection="row" gap={2}>
                <text>Affected runs</text>
                <Select
                  disabled={r.busy}
                  value={choice ?? ''}
                  onValueChange={(value) => {
                    if (plan && (value === 'stop' || value === 'keep_running'))
                      setSelected({ id: plan.id, choice: value })
                  }}
                >
                  <SelectTrigger label="Affected runs">{`${choice === 'stop' ? 'Stop' : choice ? 'Keep running' : 'Choose action'} ${cod.chevron_down}`}</SelectTrigger>
                  <SelectContent>
                    <SelectItem value="stop">Stop</SelectItem>
                    <SelectItem value="keep_running">Keep running</SelectItem>
                  </SelectContent>
                </Select>
              </box>
            )}
          </>
        )}
        {r.error ? (
          <text fg={theme.destructive}>{r.error}</text>
        ) : blocked ? (
          <text fg={theme.destructive}>
            Another execution is {repair.status}. Pause it before previewing
            again.
          </text>
        ) : !plan ? (
          <text>Loading preview...</text>
        ) : (
          <text fg={theme.mutedForeground}>
            {choice === 'stop'
              ? 'Starting repair will stop the listed runs.'
              : proposal
                ? 'Cancel leaves the proposal pending.'
                : 'Cancel keeps the repair decision for later.'}
          </text>
        )}
        <DialogFooter>
          <Button autoFocus variant="ghost" disabled={r.busy} onPress={r.close}>
            Cancel
          </Button>
          {r.error || blocked ? (
            <Button
              disabled={r.busy}
              onPress={() => {
                setSelected(undefined)
                r.retry()
              }}
            >
              Refresh preview
            </Button>
          ) : (
            <Button
              disabled={r.busy || !plan || (select && !choice)}
              variant={choice === 'stop' ? 'destructive' : 'default'}
              onPress={() => r.confirm(choice)}
            >
              Start repair
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
