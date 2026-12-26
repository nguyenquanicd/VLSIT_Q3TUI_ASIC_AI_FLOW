import { useTerminalDimensions } from '@opentui/react'
import { useEffect, useMemo, useState } from 'react'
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
import { useProject } from '@tui/features/project/lib/client'
import { useOverlayFocus } from '@tui/hooks/use-focus-info'
import { cod } from '@tui/lib/ui/nerd-fonts/sets/cod'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import type { FlowKey } from '../../../../api/common'
import type { StepInstanceId } from '../../../../api/workflow'
import type { useExecutionControls } from '../hooks/use-execution-controls'
import { useExecutionSelection } from '../hooks/use-execution-selection'
import { executionFocus } from '../lib/focus-info'
import { modes } from '../lib/modes'
import { stepStatus } from '../lib/step-status'
import { ExecuteTree, stepLabels } from './execute-tree'
import { ExecuteWarnings, hasPreviewErrors } from './execute-warnings'

type Controls = ReturnType<typeof useExecutionControls>

export function ExecuteDialog({ controls }: { controls: Controls }) {
  const flow = controls.target?.selectedFlow?.flow
  return !controls.rerun && flow ? (
    <SelectiveDialog
      key={JSON.stringify(flow.key)}
      controls={controls}
      flow={flow.key}
      name={flow.displayName}
    />
  ) : (
    <RerunDialog controls={controls} />
  )
}

function SelectiveDialog({
  controls,
  flow,
  name,
}: {
  controls: Controls
  flow: FlowKey
  name: string
}) {
  const { target, close, busy, error, execute, mode } = controls
  const previous = target?.execution?.execution
  const client = useProject()
  const theme = useTheme()
  const { height, width } = useTerminalDimensions()
  useOverlayFocus(executionFocus.execute)
  const selection = useExecutionSelection(client, flow, mode)
  const { resolved, preview } = selection
  const labels = useMemo(() => stepLabels(resolved), [resolved])
  const replace = previous?.status === 'stale' || previous?.status === 'paused'
  const dialogWidth = Math.max(1, Math.min(94, width - 4))
  const disabled = busy || !!error || !selection.order?.length
  const canExecute =
    !disabled &&
    !!preview?.selection &&
    !!preview.steps.length &&
    !hasPreviewErrors(preview)
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close()
      }}
    >
      <DialogContent width={dialogWidth} paddingY={1} gap={1}>
        <DialogTitle>{`Execute — ${name} · ${modes.find((m) => m.value === mode)?.label}`}</DialogTitle>
        <box flexDirection="column" flexShrink={0} gap={1}>
          <box flexDirection="row" gap={1} flexShrink={0}>
            <Button
              id="execute-select-all"
              variant="ghost"
              paddingX={1}
              disabled={disabled}
              onPress={selection.selectAll}
            >
              Select All
            </Button>
            <Button
              id="execute-deselect-all"
              variant="ghost"
              paddingX={1}
              disabled={disabled}
              onPress={selection.deselectAll}
            >
              Deselect All
            </Button>
            <Switch
              checked={selection.force}
              disabled={disabled}
              label="Force rerun"
              onCheckedChange={selection.setForce}
            />
          </box>
          <box flexDirection="row" gap={1} flexShrink={0}>
            {(['From', 'To'] as const).map((label) => {
              const value = label === 'From' ? selection.from : selection.to
              return (
                <box key={label} flexGrow={1} flexBasis={0} minWidth={0}>
                  <Select
                    value={value ?? '*'}
                    disabled={disabled}
                    onValueChange={(next) =>
                      selection.range(
                        label,
                        selection.order?.find((id) => id === next),
                      )
                    }
                  >
                    <SelectTrigger label={label}>
                      <text truncate wrapMode="none">
                        {`${label}  ${value ? labels.get(value) : 'All'} ${cod.chevron_down}`}
                      </text>
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="*">All</SelectItem>
                      {Array.from(labels, ([id, label]) => (
                        <SelectItem key={id} value={id}>
                          {label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </box>
              )
            })}
          </box>
        </box>
        <ScrollArea
          label="Execution steps and warnings"
          height={Math.max(2, Math.min(32, height - (replace ? 14 : 12)))}
          focusRing={false}
        >
          <box paddingX={1} flexDirection="column" gap={1}>
            {resolved && selection.order?.length ? (
              <ExecuteTree
                flow={resolved}
                labels={labels}
                selected={selection.selected}
                preview={preview}
                disabled={disabled}
                narrow={dialogWidth < 76}
                onToggle={selection.toggle}
              />
            ) : resolved ? (
              <text>No active steps.</text>
            ) : null}
            <box flexDirection="column">
              {selection.reversed && (
                <text fg={stepStatus.waiting.color}>
                  From follows To. Choose a range in displayed order or check
                  steps individually.
                </text>
              )}
              {selection.error ? (
                <>
                  <text fg={theme.destructive}>{selection.error}</text>
                  <Button variant="ghost" onPress={selection.retry}>
                    Retry preview
                  </Button>
                </>
              ) : preview ? (
                <ExecuteWarnings preview={preview} labels={labels} />
              ) : (
                <text fg={theme.mutedForeground}>
                  {resolved
                    ? 'Loading preview...'
                    : 'Loading flow and saved selection...'}
                </text>
              )}
              {selection.saveError && (
                <>
                  <text fg={theme.destructive}>
                    {`Could not remember selection: ${selection.saveError}`}
                  </text>
                  <Button variant="ghost" onPress={selection.retrySave}>
                    Retry saving choices
                  </Button>
                </>
              )}
            </box>
          </box>
        </ScrollArea>
        {replace && (
          <text fg={stepStatus.waiting.color}>
            {`${cod.warning} This replaces the ${previous.status} execution. Its history is preserved.`}
          </text>
        )}
        {error && <text fg={theme.destructive}>{error}</text>}
        <DialogFooter>
          <Button variant="ghost" disabled={busy} onPress={close}>
            {error ? 'Close' : 'Cancel'}
          </Button>
          <Button
            id="execute-confirm"
            disabled={!canExecute}
            onPress={() => {
              if (canExecute && preview) void execute(preview)
            }}
          >
            Execute
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function RerunDialog({ controls }: { controls: Controls }) {
  const { target, close, busy, error, execute, rerun: plan } = controls
  const flow = target?.selectedFlow?.flow
  const previous = target?.execution?.execution
  const client = useProject()
  const theme = useTheme()
  const { height, width } = useTerminalDimensions()
  useOverlayFocus(flow ? executionFocus.execute : executionFocus.commandError)
  const [steps, setSteps] = useState(new Map<StepInstanceId, string>())
  useEffect(() => {
    if (!flow) return
    const controller = new AbortController()
    client.workflow
      .resolveFlow(flow.key, { signal: controller.signal })
      .then((resolved) => {
        if (!controller.signal.aborted) setSteps(stepLabels(resolved))
      })
      .catch(() => {})
    return () => controller.abort()
  }, [client, flow])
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
          {flow ? `Rerun - ${flow.displayName}` : 'Execution command failed'}
        </DialogTitle>
        {flow && (
          <>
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
                {!plan ? (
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
