import { useState } from 'react'
import { useRouter } from 'tcn-router/navigation'
import { Button } from '@tui/components/ui/button'
import { rememberDestination } from '@tui/features/problems/lib/destination'
import { useProject } from '@tui/features/project/lib/client'
import { Pressable } from '@tui/lib/ui/pressable'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import type { TaskInvocation } from '../../../../api/execution'
import type { CheckResult } from '../../../../api/review'
import type { PassCheck, ResolvedFlow } from '../../../../api/workflow'
import type { OutputGroup } from '../hooks/use-step-inspect'
import { stepStatus } from '../lib/step-status'
import type { TreeStep } from '../utils/flow-tree'
import { BranchDecision } from './branch-decision'
import { StepModelSelector } from './step-model-selector'
import { StepWebConsent } from './step-web-consent'

function checkLabel(check: PassCheck) {
  switch (check.kind) {
    case 'exists':
      return `${check.artifact} exists`
    case 'extension':
      return check.check
    case 'json':
    case 'tool':
      return `${check.kind === 'tool' ? check.call : check.artifact} · ${check.select} · ${check.measure} ${check.operator} ${JSON.stringify(check.value)}`
  }
}

export function StepOverview({
  item,
  decision,
  flow,
  tasks,
  checks,
  outputs,
  executionId,
  capturedExecutionId,
  historical,
  onOpenTicket,
  onOpenOutput,
}: {
  item: TreeStep
  decision?: NonNullable<TreeStep['run']>['branch']
  flow: ResolvedFlow
  tasks: TaskInvocation[]
  checks: CheckResult[]
  outputs: OutputGroup[]
  executionId?: string
  capturedExecutionId?: string
  historical: boolean
  onOpenTicket: (id: string) => void
  onOpenOutput: (key: string) => void
}) {
  const theme = useTheme()
  const client = useProject()
  const router = useRouter()
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  async function recover(request: NonNullable<TaskInvocation['heldRequest']>) {
    if (busy || client.info.access !== 'manager') return
    if (request.action === 'reconnect') {
      const token = rememberDestination(client, {
        kind: 'setting',
        layer: 'user',
        path: ['llm', 'connections', request.connectionId],
      })
      router.push(`/settings?problem=${token}`)
      return
    }
    if (request.action !== 'retry') return
    setBusy(true)
    setNotice('')
    try {
      await client.connections.retryRequest(request.requestId)
    } catch (e) {
      setNotice(e instanceof Error ? e.message : 'Unable to recover request.')
    } finally {
      setBusy(false)
    }
  }
  const { step, run } = item
  const usesEarlierCapture = executionId !== capturedExecutionId
  const hasLlm = step.tasks.some((task) => task.type === 'llm')
  const parents = flow.dependencies
    .filter((edge) => edge.to === step.id)
    .map((edge) => edge.from)
  const outputIds = [...new Set([...step.outputs, ...step.modifies])]
  const sections = [
    { title: 'Description', lines: [step.description || 'No description.'] },
    { title: 'Dependencies', lines: [...new Set(parents)] },
    {
      title: 'Inputs',
      lines: step.inputs.map((input) => {
        const artifact = flow.artifacts.find((a) => a.id === input.id)
        const source = artifact?.source
        return [
          input.id + (input.required ? '' : ' (optional)'),
          artifact?.paths.join(', '),
          source?.kind === 'output' ? `from ${source.stepId}` : null,
        ]
          .filter(Boolean)
          .join(' · ')
      }),
    },
  ]
  const configuration = [
    `Gate · ${item.gate}`,
    !hasLlm && step.model && `Configured model · ${step.model}`,
    ...Object.entries(step.parameters).map(
      ([name, value]) => `${name} · ${JSON.stringify(value)}`,
    ),
  ]
  return (
    <box gap={1} flexShrink={0}>
      <BranchDecision
        options={step.next}
        decision={decision}
        feedback={run?.feedback}
      />
      {item.status === 'skipped' && item.reason && (
        <text fg={theme.mutedForeground}>{`Skipped: ${item.reason}`}</text>
      )}
      {executionId && (usesEarlierCapture || step.internetAccess === true) && (
        <StepWebConsent
          target={{ executionId, stepId: step.id }}
          flow={flow.key}
          declared={usesEarlierCapture ? 'resolve' : true}
          readOnly={historical}
        />
      )}
      {tasks.map(({ id, taskId, waitingQuestion }) =>
        waitingQuestion ? (
          <box key={id} flexShrink={0} alignItems="flex-start">
            <text>
              <strong>
                {taskId} / {id}
              </strong>
            </text>
            <Button
              variant="link"
              paddingX={0}
              focusRing={false}
              onPress={() => onOpenTicket(waitingQuestion.ticketId)}
            >
              Waiting for answer
            </Button>
          </box>
        ) : null,
      )}
      {tasks.map(
        ({ id, taskId, heldRequest: r }) =>
          r && (
            <box key={id} flexShrink={0}>
              <text>
                <strong>
                  {taskId} / {id}
                </strong>
              </text>
              <text>{`${r.connectionId} / ${r.model} - ${r.reason}`}</text>
              {r.quotaResetAt && <text>Quota reset: {r.quotaResetAt}</text>}
              {r.retryAt && <text>Scheduled retry: {r.retryAt}</text>}
              {r.action === 'wait' && <text>Waiting for quota</text>}
              {r.action === 'select_model' && (
                <text>
                  {hasLlm
                    ? 'Change the STEP model for a future dispatch.'
                    : 'Select another model in Settings.'}
                </text>
              )}
              {client.info.access === 'manager' &&
                (r.action === 'retry' || r.action === 'reconnect') && (
                  <Button
                    id={`step-recovery-${id}`}
                    variant="secondary"
                    disabled={busy}
                    onPress={() => void recover(r)}
                  >
                    {r.action === 'retry' ? 'Retry' : 'Reconnect'}
                  </Button>
                )}
            </box>
          ),
      )}
      {notice && <text>{notice}</text>}
      {hasLlm && (
        <StepModelSelector
          executionId={executionId}
          stepId={step.id}
          flow={flow.key}
          readOnly={historical}
        />
      )}
      {sections.map(({ title, lines }) => (
        <box key={title} flexShrink={0}>
          <text>
            <strong>{title}</strong>
          </text>
          <text fg={theme.mutedForeground}>{lines.join('\n') || 'None'}</text>
        </box>
      ))}
      <box flexShrink={0}>
        <text>
          <strong>Outputs</strong>
        </text>
        {!outputIds.length && <text fg={theme.mutedForeground}>None</text>}
        {outputIds.map((id) => {
          const output = outputs.find((o) => o.ref.artifactId === id)
          const name = step.modifies.includes(id) ? `${id} (modified)` : id
          if (!output)
            return (
              <text key={id} fg={theme.mutedForeground}>
                {[
                  name,
                  ...(flow.artifacts.find((a) => a.id === id)?.paths ?? []),
                ].join(' · ')}
              </text>
            )
          return (
            <box key={id} flexShrink={0}>
              {output.files.map((file) => (
                <Pressable
                  key={file.key}
                  label={file.path}
                  paddingX={0}
                  focusRing={false}
                  onPress={() => onOpenOutput(file.key)}
                >
                  <text
                    selectable={false}
                    fg={theme.mutedForeground}
                  >{`${name} · `}</text>
                  <text selectable={false} truncate wrapMode="none">
                    <u>{file.path}</u>
                  </text>
                </Pressable>
              ))}
            </box>
          )
        })}
      </box>
      <box flexShrink={0}>
        <text>
          <strong>Configuration</strong>
        </text>
        <text fg={theme.mutedForeground}>
          {configuration.filter(Boolean).join('\n')}
        </text>
      </box>
      {run && (
        <box flexShrink={0}>
          <text>
            <strong>Timing</strong>
          </text>
          <text fg={theme.mutedForeground}>{`Started · ${run.startedAt}`}</text>
          {run.finishedAt && (
            <text
              fg={theme.mutedForeground}
            >{`Finished · ${run.finishedAt}`}</text>
          )}
        </box>
      )}
      {step.taskFlow.runner === 'builtin' && (
        <box flexShrink={0}>
          <text>
            <strong>Tasks</strong>
          </text>
          {step.tasks.map((task) => {
            const states = tasks
              .filter((t) => t.taskId === task.id)
              .map((t) =>
                t.status === 'interrupted'
                  ? 'Interrupted'
                  : stepStatus[t.status].label,
              )
            return (
              <text
                key={task.id}
              >{`${task.id} · ${task.type} · ${states.join(', ') || 'Not started'}`}</text>
            )
          })}
        </box>
      )}
      <box flexShrink={0}>
        <text>
          <strong>Checks</strong>
        </text>
        {checks.length ? (
          checks.map(({ check, status, reason }) => (
            <text key={JSON.stringify(check)}>
              {[checkLabel(check), status, reason].filter(Boolean).join(' · ')}
            </text>
          ))
        ) : (
          <text fg={theme.mutedForeground}>
            {step.checks.map(checkLabel).join('\n') || 'None'}
          </text>
        )}
      </box>
    </box>
  )
}
