import { useEffect, useState } from 'react'
import { sameFlow } from '@tui/features/execution/utils/flow-tree'
import { useProject } from '@tui/features/project/lib/client'
import type { FlowKey } from '../../../../api/common'
import type { ExecutionSummary, StepRun } from '../../../../api/execution'
import type { CreateFeedbackRequest } from '../../../../api/tickets'
import { collect } from '../utils/ticket'

export function useNewTicket(flow: FlowKey, created: (id: string) => void) {
  const client = useProject()
  const readOnly = client.info.access === 'read_only'
  const [executions, setExecutions] = useState<ExecutionSummary[]>([])
  const [execution, setExecution] = useState<string>()
  const [runs, setRuns] = useState<StepRun[]>([])
  const [step, setStep] = useState('')
  const [runId, setRunId] = useState('')
  const [intent, setIntent] =
    useState<CreateFeedbackRequest['intent']>('discuss')
  const [blocking, setBlocking] = useState(false)
  const [content, setContent] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    collect(
      (cursor) =>
        client.execution.listExecutions(
          { flow, cursor, limit: 100 },
          { signal },
        ),
      signal,
    ).then(
      (rows) => {
        if (signal.aborted) return
        setExecutions(rows)
        if (rows[0]) setExecution(rows[0].id)
        else {
          setError('Run a step in this flow before creating a ticket.')
          setLoading(false)
        }
      },
      () => {
        if (!signal.aborted) {
          setError('Unable to load executions.')
          setLoading(false)
        }
      },
    )
    return () => controller.abort()
  }, [client, flow])
  useEffect(() => {
    if (!execution) return
    const controller = new AbortController()
    const { signal } = controller
    setLoading(true)
    setError('')
    setRuns([])
    setStep('')
    setRunId('')
    collect(
      (cursor) =>
        client.execution.listStepRuns(
          { executionId: execution, cursor, limit: 100 },
          { signal },
        ),
      signal,
    ).then(
      (rows) => {
        if (signal.aborted) return
        setRuns(rows)
        if (!rows.length) setError('This execution has no step runs.')
        else if (rows.every((r) => r.stepId === rows[0]?.stepId))
          setStep(rows[0]?.stepId ?? '')
        setLoading(false)
      },
      () => {
        if (!signal.aborted) {
          setError('Unable to load step runs.')
          setLoading(false)
        }
      },
    )
    return () => controller.abort()
  }, [client, execution])
  const steps = Array.from(new Set(runs.map((r) => r.stepId)))
  const choices = runs.filter((r) => r.stepId === step)
  const run =
    choices.length === 1 ? choices[0] : choices.find((r) => r.id === runId)
  async function send() {
    if (readOnly || busy || !run || !content.trim() || loading) return
    setBusy(true)
    setError('')
    try {
      const current = await client.getSnapshot()
      if (current.access === 'read_only') {
        setError('Another client manages this project.')
        return
      }
      if (!sameFlow(current.selectedFlow?.flow.key, flow)) {
        setError('The selected flow changed. Check the target.')
        return
      }
      const ticket = await client.tickets.createFeedback({
        context: {
          stepRunId: run.id,
          workId: run.workId,
          revision: run.revision,
        },
        target: { kind: 'step' },
        intent,
        blocking,
        content: content.trim(),
      })
      created(ticket.id)
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : 'Unable to create the ticket. Check the target and revision.',
      )
    } finally {
      setBusy(false)
    }
  }
  return {
    executions,
    execution,
    setExecution,
    steps,
    step,
    selectStep: (value: string) => {
      setStep(value)
      setRunId('')
    },
    choices,
    run,
    setRunId,
    intent,
    selectIntent: (value: string) => {
      const changes = value === 'request_changes'
      setIntent(changes ? 'request_changes' : 'discuss')
      setBlocking(changes)
    },
    blocking,
    setBlocking,
    content,
    setContent,
    busy,
    readOnly,
    error: readOnly ? 'Another client manages this project.' : error,
    loading,
    send,
  }
}
