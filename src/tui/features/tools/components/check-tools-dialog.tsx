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
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@tui/components/ui/table'
import { useOverlayFocus } from '@tui/hooks/use-focus-info'
import { createStrictContext } from '@tui/lib/ui/create-context'
import { cod } from '@tui/lib/ui/nerd-fonts/sets/cod'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import type { ProjectClient } from '../../../../api/client'
import type { ToolCheck } from '../../../../api/tools'
import { checkToolsFocus } from '../lib/focus-info'

export const [CheckToolsLaunch, useCheckToolsLaunch] = createStrictContext<{
  launch: (() => void) | undefined
  setSelectable: (value: boolean) => void
}>('CheckToolsLaunch')

type CheckState = { flow: string; rows?: ToolCheck[]; error?: string }

export function useToolCheck(client: ProjectClient) {
  const [request, setRequest] = useState<CheckState>()
  const [selectable, setSelectable] = useState(false)
  const available =
    selectable &&
    client.info.access === 'manager' &&
    client.connectionState === 'connected'
  async function launch() {
    if (!available || request) return
    const pending = { flow: '' }
    setRequest(pending)
    try {
      const snapshot = await client.getSnapshot()
      if (snapshot.access !== 'manager')
        throw Error('This project is read-only.')
      const flow = snapshot.selectedFlow?.flow
      if (!flow) throw Error('Select a flow before checking tools.')
      const rows = await client.tools.check()
      setRequest((current) =>
        current === pending
          ? { flow: flow.displayName || flow.key.id, rows }
          : current,
      )
    } catch (error) {
      setRequest((current) =>
        current === pending
          ? {
              flow: '',
              error:
                error instanceof Error
                  ? error.message
                  : 'Unable to check tools.',
            }
          : current,
      )
    }
  }
  return {
    request,
    context: { launch: available ? launch : undefined, setSelectable },
    close: () => setRequest(undefined),
  }
}

const labels = {
  ready: `${cod.check} Ready`,
  blocked: `${cod.warning} Blocked`,
  untrusted: `${cod.shield} Untrusted`,
  pending_worktree: `${cod.history} Pending worktree`,
}

function reason(row: ToolCheck) {
  switch (row.status) {
    case 'blocked':
      return row.reason
    case 'untrusted':
      return `Trust required for ${row.source} at revision ${row.revision}.`
    case 'pending_worktree':
      return 'Executable availability will be checked in the assigned worktree at dispatch.'
    case 'ready':
      return ''
  }
}

export function CheckToolsDialog({
  request,
  close,
}: {
  request: CheckState
  close: () => void
}) {
  const { width, height } = useTerminalDimensions()
  const theme = useTheme()
  useOverlayFocus(checkToolsFocus)
  const dialogWidth = Math.max(1, Math.min(94, width - 4))
  const rows =
    request.rows?.map((row, index) => ({
      key: `${row.tool}-${index}`,
      ...row,
      steps: row.stepIds.join(', '),
      detail: reason(row),
    })) ?? []
  const toolWidth = Math.max(
    10,
    ...rows.map((row) => Bun.stringWidth(row.tool) + 2),
  )
  const minimum =
    toolWidth +
    22 +
    Math.max(18, ...rows.map((row) => Bun.stringWidth(row.steps) + 2))
  const narrow = minimum > dialogWidth - 9
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close()
      }}
    >
      <DialogContent width={dialogWidth} paddingY={1} gap={1}>
        <DialogTitle>Check tools</DialogTitle>
        <text height={1} truncate>
          <strong>
            {request.flow ||
              (request.error ? 'Check unavailable' : 'Checking tools…')}
          </strong>
        </text>
        <ScrollArea
          label="Tool checks"
          height={Math.max(2, Math.min(22, height - 13))}
          orientation={narrow ? 'both' : 'vertical'}
          focusRing={false}
        >
          <box
            width={narrow ? minimum + 2 : '100%'}
            paddingX={1}
            flexShrink={0}
            gap={1}
          >
            {request.error ? (
              <text fg={theme.destructive}>{request.error}</text>
            ) : !request.rows ? null : !rows.length ? (
              <text>No active tools in this flow.</text>
            ) : (
              <>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead width={toolWidth}>Tool</TableHead>
                      <TableHead width={22}>Status</TableHead>
                      <TableHead>Affected steps</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {rows.map((row) => (
                      <TableRow key={row.key}>
                        <TableCell width={toolWidth}>{row.tool}</TableCell>
                        <TableCell width={22}>{labels[row.status]}</TableCell>
                        <TableCell>{row.steps}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
                {rows.map((row) =>
                  row.detail ? (
                    <text key={row.key} width={Math.max(1, dialogWidth - 9)}>
                      <strong>{row.tool}</strong>
                      {'  '}
                      {row.detail}
                    </text>
                  ) : null,
                )}
              </>
            )}
          </box>
        </ScrollArea>
        <DialogFooter>
          <Button variant="ghost" onPress={close}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
