import { useState } from 'react'
import { Button } from '@tui/components/ui/button'
import { Checkbox } from '@tui/components/ui/checkbox'
import { cod } from '@tui/lib/ui/nerd-fonts/sets/cod'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import type {
  ExecutionPreview,
  SelectiveStepPlan,
  StepExecutionPlan,
} from '../../../../api/execution'
import type { ResolvedFlow, StepInstanceId } from '../../../../api/workflow'
import { modes } from '../lib/modes'
import { stepStatus } from '../lib/step-status'

const action = {
  run: { icon: cod.play, label: 'Run', color: stepStatus.running.color },
  reuse: {
    icon: cod.history,
    label: 'Reuse',
    color: stepStatus.completed.color,
  },
  skipped: stepStatus.skipped,
  blocked: stepStatus.blocked,
}

const statusLabel = {
  available: 'Available',
  pending: 'Pending',
  stale: 'Stale',
  missing: 'Missing',
}

export function stepLabels(flow: ResolvedFlow | undefined) {
  const steps = flow?.stages.flatMap(({ steps }) => steps) ?? []
  const counts = new Map<string, number>()
  for (const { displayName } of steps)
    counts.set(displayName, (counts.get(displayName) ?? 0) + 1)
  return new Map(
    steps.map(({ id, displayName }) => [
      id,
      counts.get(displayName) === 1 ? displayName : `${displayName} (${id})`,
    ]),
  )
}

function hasProblem(row?: SelectiveStepPlan) {
  return (
    row?.action === 'blocked' ||
    !!row?.artifacts.some(
      (item) =>
        item.direction === 'input' &&
        (item.status === 'stale' ||
          (item.required && item.status === 'missing')),
    )
  )
}

function planLabel(plan: StepExecutionPlan) {
  const gate = modes.find(({ value }) => value === plan.gate)
  const delegation = [plan.approval && 'Approve', plan.questions && 'Reply']
    .filter(Boolean)
    .join(', ')
  return `${gate?.icon ?? ''} ${gate?.label ?? plan.gate}${delegation ? ` · ${delegation}` : ''}`
}

export function ExecuteTree({
  flow,
  labels,
  selected,
  preview,
  disabled,
  narrow,
  onToggle,
}: {
  flow: ResolvedFlow
  labels: Map<StepInstanceId, string>
  selected: readonly StepInstanceId[]
  preview?: ExecutionPreview
  disabled: boolean
  narrow: boolean
  onToggle: (ids: readonly StepInstanceId[], checked: boolean) => void
}) {
  const theme = useTheme()
  const checked = new Set(selected)
  const rows = new Map(preview?.selection?.map((row) => [row.stepId, row]))
  const plans = new Map(preview?.steps.map((plan) => [plan.stepId, plan]))
  const [closedStages, setClosedStages] = useState<Record<string, boolean>>({})
  const [stepDetails, setStepDetails] = useState<Record<string, boolean>>({})
  return (
    <box flexDirection="column">
      {flow.stages.map((stage) => {
        const ids = stage.steps.map(({ id }) => id)
        if (!ids.length) return null
        const count = ids.filter((id) => checked.has(id)).length
        const expanded = !closedStages[stage.id]
        return (
          <box key={stage.id} flexDirection="column">
            <box flexDirection="row" gap={1} height={2} alignItems="flex-start">
              <Button
                id={`execute-stage-details:${stage.id}`}
                label={`${expanded ? 'Collapse' : 'Expand'} ${stage.displayName}`}
                icon={expanded ? cod.chevron_down : cod.chevron_right}
                variant="ghost"
                paddingX={0}
                onPress={() =>
                  setClosedStages((current) => ({
                    ...current,
                    [stage.id]: expanded,
                  }))
                }
              />
              <Checkbox
                id={`execute-stage:${stage.id}`}
                disabled={disabled}
                checked={
                  count === 0
                    ? false
                    : count === ids.length
                      ? true
                      : 'indeterminate'
                }
                onCheckedChange={(next) => onToggle(ids, next === true)}
              >
                {stage.displayName}
              </Checkbox>
            </box>
            {expanded &&
              stage.steps.map(({ id }) => {
                const row = rows.get(id)
                const plan = plans.get(id)
                const name = labels.get(id) ?? id
                const open =
                  stepDetails[id] ??
                  (row?.action !== 'skipped' && hasProblem(row))
                const state = row && action[row.action]
                return (
                  <box key={id} paddingLeft={2} flexDirection="column">
                    <box
                      flexDirection="row"
                      gap={1}
                      height={2}
                      alignItems="flex-start"
                    >
                      <Button
                        id={`execute-step-details:${id}`}
                        label={`${open ? 'Collapse' : 'Expand'} ${name} details`}
                        icon={open ? cod.chevron_down : cod.chevron_right}
                        variant="ghost"
                        paddingX={0}
                        onPress={() =>
                          setStepDetails((current) => ({
                            ...current,
                            [id]: !open,
                          }))
                        }
                      />
                      <box flexGrow={1} minWidth={0}>
                        <Checkbox
                          id={`execute-step:${id}`}
                          disabled={disabled}
                          checked={checked.has(id)}
                          onCheckedChange={(next) =>
                            onToggle([id], next === true)
                          }
                        >
                          {name}
                        </Checkbox>
                      </box>
                      {state && (
                        <text width={10} flexShrink={0} fg={state.color}>
                          {`${state.icon} ${state.label}`}
                        </text>
                      )}
                      {!narrow && (
                        <text
                          width={32}
                          flexShrink={0}
                          fg={theme.mutedForeground}
                        >
                          {plan ? planLabel(plan) : ''}
                        </text>
                      )}
                    </box>
                    {narrow && plan && (
                      <text paddingLeft={6} fg={theme.mutedForeground}>
                        {planLabel(plan)}
                      </text>
                    )}
                    {open && (
                      <box paddingLeft={6} flexDirection="column">
                        {(row?.reason || plan?.reason) && (
                          <text fg={theme.mutedForeground}>
                            {row?.reason ?? plan?.reason}
                          </text>
                        )}
                        {row?.artifacts.map((item) => (
                          <text
                            key={`${item.direction}:${item.artifactId}`}
                            fg={
                              item.status === 'stale'
                                ? stepStatus.waiting.color
                                : item.status === 'missing' && item.required
                                  ? theme.destructive
                                  : theme.mutedForeground
                            }
                          >
                            {`${item.direction === 'input' ? 'Input' : 'Output'} ${item.artifactId}: ${statusLabel[item.status]}${item.direction === 'input' && !item.required ? ' (optional)' : ''}${item.producer ? ` · ${labels.get(item.producer) ?? item.producer}` : ''}${item.reason ? ` · ${item.reason}` : ''}`}
                          </text>
                        ))}
                        {row && !row.artifacts.length && (
                          <text fg={theme.mutedForeground}>No artifacts.</text>
                        )}
                      </box>
                    )}
                  </box>
                )
              })}
          </box>
        )
      })}
    </box>
  )
}
