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
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
} from '@tui/components/ui/select'
import { Switch } from '@tui/components/ui/switch'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@tui/components/ui/table'
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@tui/components/ui/tooltip'
import { useProject } from '@tui/features/project/lib/client'
import { useOverlayFocus } from '@tui/hooks/use-focus-info'
import { cod } from '@tui/lib/ui/nerd-fonts/sets/cod'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import type {
  ExecutionPreview,
  ExecutionScope,
} from '../../../../api/execution'
import type { StepInstanceId } from '../../../../api/workflow'
import type { useExecutionControls } from '../hooks/use-execution-controls'
import { executionFocus } from '../lib/focus-info'
import { modes } from '../lib/modes'
import { stepStatus } from '../lib/step-status'

export function ExecuteDialog({
  controls,
}: {
  controls: ReturnType<typeof useExecutionControls>
}) {
  const { target, close, busy, error, execute, mode, rerun } = controls
  const flow = target?.selectedFlow?.flow
  const previous = target?.execution?.execution
  const client = useProject()
  const theme = useTheme()
  const { height, width } = useTerminalDimensions()
  useOverlayFocus(flow ? executionFocus.execute : executionFocus.commandError)
  const [steps, setSteps] = useState(new Map<StepInstanceId, string>())
  const [from, setFrom] = useState<StepInstanceId>()
  const [to, setTo] = useState<StepInstanceId>()
  const [force, setForce] = useState(false)
  const [normalPlan, setPlan] = useState<ExecutionPreview>()
  const plan = rerun ?? normalPlan
  const [failure, setFailure] = useState('')
  useEffect(() => {
    if (!flow) return
    let alive = true
    client.workflow
      .resolveFlow(flow.key)
      .then((resolved) => {
        if (alive) {
          const all = resolved.stages.flatMap((stage) => stage.steps)
          const names = new Map<string, number>()
          for (const step of all)
            names.set(step.displayName, (names.get(step.displayName) ?? 0) + 1)
          if (!all.length) setFailure('No steps available.')
          setSteps(
            new Map(
              all.map(({ id, displayName }) => [
                id,
                names.get(displayName) === 1
                  ? displayName
                  : `${displayName} (${id})`,
              ]),
            ),
          )
        }
      })
      .catch(() => {
        if (alive) setFailure('Unable to resolve the selected flow.')
      })
    return () => {
      alive = false
    }
  }, [client, flow])
  useEffect(() => {
    if (rerun || !flow || !steps.size) return
    let alive = true
    setPlan(undefined)
    setFailure('')
    const scope: ExecutionScope = from
      ? to
        ? { type: 'from-to', from, to }
        : { type: 'from', from }
      : to
        ? { type: 'to', to }
        : { type: 'all' }
    client.execution
      .preview({ flow: flow.key, scope, force, mode })
      .then((result) => {
        if (alive) setPlan(result)
      })
      .catch((e) => {
        if (alive)
          setFailure(e instanceof Error ? e.message : 'Preview unavailable.')
      })
    return () => {
      alive = false
    }
  }, [client, flow, steps, from, to, force, mode, rerun])
  const total = plan?.steps.length ?? 0
  const runCount =
    plan?.steps.filter((step) => step.action === 'run').length ?? 0
  const replace = previous?.status === 'stale' || previous?.status === 'paused'
  const dialogWidth = Math.max(1, Math.min(94, width - 4))
  const columns = { action: 10, gate: 15, assistant: 17 }
  const minimumWidth = 22 + columns.action + columns.gate + columns.assistant
  // Reserve both pairs of horizontal padding and the vertical scrollbar.
  const narrow = dialogWidth - 5 < minimumWidth
  const blocked = !!plan?.blockers.length
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close()
      }}
    >
      <DialogContent width={dialogWidth} paddingY={1} gap={1}>
        <DialogTitle>
          {flow
            ? rerun
              ? `Rerun - ${flow.displayName}`
              : `Execute — ${flow.displayName} · ${modes.find((m) => m.value === mode)?.label}`
            : 'Execution command failed'}
        </DialogTitle>
        {flow && (
          <>
            {!rerun && (
              <box flexDirection="row" gap={1} flexShrink={0}>
                {(['From', 'To'] as const).map((label) => {
                  const value = label === 'From' ? from : to
                  return (
                    <Select
                      key={label}
                      value={value ?? '*'}
                      disabled={busy || !!error}
                      onValueChange={(v) =>
                        (label === 'From' ? setFrom : setTo)(
                          Array.from(steps.keys()).find((id) => id === v),
                        )
                      }
                    >
                      <SelectTrigger
                        label={label}
                      >{`${label}  ${value ? steps.get(value) : 'All'} ${cod.chevron_down}`}</SelectTrigger>
                      <SelectContent>
                        <SelectItem value="*">All</SelectItem>
                        {Array.from(steps, ([id, name]) => (
                          <SelectItem key={id} value={id}>
                            {name}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  )
                })}
                <box flexDirection="row" gap={1} flexShrink={0}>
                  <Switch
                    checked={force}
                    disabled={busy || !!error}
                    label="Force rerun"
                    onCheckedChange={setForce}
                  />
                  <Tooltip>
                    <TooltipTrigger label="About force rerun" focusRing={false}>
                      {cod.info}
                    </TooltipTrigger>
                    <TooltipContent side="bottom" width={38}>
                      Run every step in the selected range, even if its result
                      is still valid.
                    </TooltipContent>
                  </Tooltip>
                </box>
              </box>
            )}
            <box flexShrink={0} gap={1}>
              {plan && (
                <text>
                  <strong>{`${total} ${total === 1 ? 'step' : 'steps'} · ${runCount} to run · ${total - runCount} reused`}</strong>
                </text>
              )}
              <ScrollArea
                key={plan?.id}
                label="Execution preview"
                height={Math.max(2, Math.min(22, height - (replace ? 15 : 13)))}
                orientation={narrow ? 'both' : 'vertical'}
                focusRing={false}
              >
                {failure ? (
                  <text fg={theme.destructive}>{failure}</text>
                ) : !plan ? (
                  <text>Loading preview...</text>
                ) : (
                  <box
                    width={narrow ? minimumWidth + 2 : '100%'}
                    paddingX={1}
                    flexShrink={0}
                  >
                    {plan.blockers.map((b) => (
                      <text key={b.code + b.message} fg={theme.destructive}>
                        {b.message}
                      </text>
                    ))}
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>Step</TableHead>
                          <TableHead width={columns.action}>Action</TableHead>
                          <TableHead width={columns.gate}>Gate</TableHead>
                          <TableHead width={columns.assistant}>
                            Assistant
                          </TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {plan.steps.map((step) => {
                          const gate = modes.find((m) => m.value === step.gate)
                          const run = step.action === 'run'
                          const decisions = [
                            step.approval && 'Approve',
                            step.questions && 'Reply',
                          ]
                            .filter(Boolean)
                            .join(', ')
                          return (
                            <TableRow key={step.stepId}>
                              <TableCell>
                                {steps.get(step.stepId) ?? step.stepId}
                              </TableCell>
                              <TableCell width={columns.action}>
                                <text
                                  fg={
                                    run
                                      ? stepStatus.running.color
                                      : stepStatus.completed.color
                                  }
                                >
                                  {run
                                    ? `${cod.play} Run`
                                    : `${cod.history} Reuse`}
                                </text>
                              </TableCell>
                              <TableCell width={columns.gate}>
                                {gate
                                  ? `${gate.icon} ${gate.label}`
                                  : step.gate}
                              </TableCell>
                              <TableCell width={columns.assistant}>
                                {decisions || '—'}
                              </TableCell>
                            </TableRow>
                          )
                        })}
                      </TableBody>
                    </Table>
                    {plan.steps.map(
                      (step) =>
                        step.reason && (
                          <text key={step.stepId} fg={theme.mutedForeground}>
                            {steps.get(step.stepId) ?? step.stepId}:{' '}
                            {step.reason}
                          </text>
                        ),
                    )}
                  </box>
                )}
              </ScrollArea>
            </box>
            {replace && (
              <text
                fg={stepStatus.waiting.color}
              >{`${cod.warning} This replaces the ${previous.status} execution. Its history is preserved.`}</text>
            )}
          </>
        )}
        {error && <text fg={theme.destructive}>{error}</text>}
        <DialogFooter>
          <Button variant="ghost" disabled={busy} onPress={close}>
            {error ? 'Close' : 'Cancel'}
          </Button>
          {flow && !error && (
            <Button
              id="execute-confirm"
              disabled={busy || !plan?.steps.length || blocked}
              onPress={() => {
                if (plan && !blocked) void execute(plan)
              }}
            >
              Execute
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
