import { useTerminalDimensions } from '@opentui/react'
import { useEffect, useState } from 'react'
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
import { useProject } from '@tui/features/project/lib/client'
import { useOverlayFocus } from '@tui/hooks/use-focus-info'
import type { DefinitionUpdate } from '../../../../api/execution'
import { executionFocus } from '../lib/focus-info'

export function DefinitionUpdateDialog({
  update,
  busy,
  dismiss,
  resolve,
}: {
  update: DefinitionUpdate
  busy: boolean
  dismiss: () => void
  resolve: (action: 'rerun' | 'later') => void
}) {
  const client = useProject()
  const { width, height } = useTerminalDimensions()
  useOverlayFocus(executionFocus.definitionUpdate)
  const [labels, setLabels] = useState(
    new Map<string, { stage: string; step: string }>(),
  )
  useEffect(() => {
    let alive = true
    client.workflow
      .resolveFlow(update.flow)
      .then((flow) => {
        if (alive)
          setLabels(
            new Map(
              flow.stages.flatMap((stage) =>
                stage.steps.map(
                  (step) =>
                    [
                      step.id,
                      { stage: stage.displayName, step: step.displayName },
                    ] as const,
                ),
              ),
            ),
          )
      })
      .catch(() => {
        if (alive) setLabels(new Map())
      })
    return () => {
      alive = false
    }
  }, [client, update.flow])
  const count = update.affectedSteps.length
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) dismiss()
      }}
    >
      <DialogContent
        width={Math.max(1, Math.min(width - 4, 94))}
        paddingY={1}
        gap={1}
      >
        <DialogTitle>Flow definition changed</DialogTitle>
        <text>
          <strong>{`${count} affected ${count === 1 ? 'step' : 'steps'}. Review the plan before starting.`}</strong>
        </text>
        <ScrollArea
          label="Affected steps"
          focusRing={false}
          height={Math.max(2, Math.min(22, height - 13))}
        >
          <box width="100%" paddingX={1} flexShrink={0}>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Stage</TableHead>
                  <TableHead>Step</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {update.affectedSteps.map((id) => {
                  const label = labels.get(id)
                  return (
                    <TableRow key={id}>
                      <TableCell>{label?.stage ?? '-'}</TableCell>
                      <TableCell>{label?.step ?? id}</TableCell>
                    </TableRow>
                  )
                })}
              </TableBody>
            </Table>
          </box>
        </ScrollArea>
        <DialogFooter>
          <Button
            variant="ghost"
            disabled={busy}
            onPress={() => resolve('later')}
          >
            Later
          </Button>
          <Button disabled={busy} onPress={() => resolve('rerun')}>
            Rerun
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
