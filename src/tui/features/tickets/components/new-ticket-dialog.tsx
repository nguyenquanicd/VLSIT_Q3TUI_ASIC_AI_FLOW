import { useTerminalDimensions } from '@opentui/react'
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
import { Switch } from '@tui/components/ui/switch'
import { Textarea } from '@tui/components/ui/textarea'
import { useOverlayFocus } from '@tui/hooks/use-focus-info'
import { cod } from '@tui/lib/ui/nerd-fonts/sets/cod'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import type { FlowKey } from '../../../../api/common'
import { useNewTicket } from '../hooks/use-new-ticket'
import { ticketFocus } from '../lib/focus-info'

export function NewTicketDialog({
  flow,
  close,
  created,
}: {
  flow: FlowKey
  close: () => void
  created: (id: string) => void
}) {
  const t = useNewTicket(flow, created)
  const theme = useTheme()
  const { width, height } = useTerminalDimensions()
  useOverlayFocus(ticketFocus.create)
  const current = t.executions.find((e) => e.id === t.execution)
  const name = (path: string) =>
    path.split(/[\\/]/).filter(Boolean).at(-1) ?? path
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !t.busy) close()
      }}
    >
      <DialogContent
        width={Math.max(1, Math.min(68, width - 4))}
        paddingY={1}
        gap={1}
      >
        <DialogTitle>New ticket</DialogTitle>
        {t.executions.length > 1 && (
          <Select
            value={t.execution}
            disabled={t.busy}
            onValueChange={t.setExecution}
          >
            <SelectTrigger label="Execution">{`Execution  ${current?.startedAt.slice(0, 19).replace('T', ' ') ?? 'Select'} ${cod.chevron_down}`}</SelectTrigger>
            <SelectContent>
              {t.executions.map((e) => (
                <SelectItem
                  key={e.id}
                  value={e.id}
                >{`${e.startedAt.slice(0, 19).replace('T', ' ')} · ${e.status}`}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
        {t.loading ? (
          <text>Loading step runs...</text>
        ) : (
          t.steps.length > 0 && (
            <>
              <Select
                value={t.step}
                onValueChange={t.selectStep}
                disabled={t.busy}
              >
                <SelectTrigger label="Step">{`Step  ${t.step || 'Select step'} ${cod.chevron_down}`}</SelectTrigger>
                <SelectContent>
                  {t.steps.map((step) => (
                    <SelectItem key={step} value={step}>
                      {step}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {t.step && (
                <Select
                  value={t.run?.id ?? ''}
                  onValueChange={t.setRunId}
                  disabled={t.busy || t.choices.length < 2}
                >
                  <SelectTrigger label="Worktree">{`Worktree  ${t.run ? name(t.run.worktree) : 'Select worktree'} ${t.choices.length > 1 ? cod.chevron_down : ''}`}</SelectTrigger>
                  <SelectContent>
                    {t.choices.map((r) => (
                      <SelectItem
                        key={r.id}
                        value={r.id}
                      >{`${name(r.worktree)} · ${r.revision.slice(0, 10)} · ${r.startedAt.slice(11, 19)}`}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
              {t.run && (
                <text fg={theme.mutedForeground}>
                  Revision {t.run.revision}
                </text>
              )}
            </>
          )
        )}
        <box flexDirection="row" gap={2}>
          <Select
            value={t.intent}
            onValueChange={t.selectIntent}
            disabled={t.busy}
          >
            <SelectTrigger label="Intent">{`${t.intent === 'discuss' ? 'Discuss' : 'Request Changes'} ${cod.chevron_down}`}</SelectTrigger>
            <SelectContent>
              <SelectItem value="discuss">Discuss</SelectItem>
              <SelectItem value="request_changes">Request Changes</SelectItem>
            </SelectContent>
          </Select>
          <Switch
            label="Blocking"
            checked={t.blocking}
            onCheckedChange={t.setBlocking}
            disabled={t.busy}
          />
        </box>
        <Textarea
          label="Opening message"
          placeholder="Describe the issue"
          height={height < 26 ? 2 : 4}
          value={t.content}
          onValueChange={t.setContent}
          readOnly={t.busy}
        />
        {t.error && <text fg={theme.destructive}>{t.error}</text>}
        <DialogFooter>
          <Button autoFocus variant="ghost" disabled={t.busy} onPress={close}>
            Cancel
          </Button>
          <Button
            disabled={
              t.readOnly || t.busy || t.loading || !t.run || !t.content.trim()
            }
            onPress={() => void t.send()}
          >
            Create ticket
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
