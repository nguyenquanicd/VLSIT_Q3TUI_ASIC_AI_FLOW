import { useLayoutEffect, useMemo, useState } from 'react'
import { useProject } from '@tui/features/project/lib/client'
import type { ProjectClient } from '../../../../api/client'
import type { FlowKey } from '../../../../api/common'
import { ApiError } from '../../../../api/error'
import type {
  DecideStepWebAccessRequest,
  StepWebAccessState,
  StepWebAccessTarget,
} from '../../../../api/execution'

// An in-flight decision survives leaving and returning to Overview.
const writes = new WeakMap<ProjectClient, Map<string, Promise<void>>>()

function flowScope(flow: FlowKey | undefined) {
  return (
    flow &&
    JSON.stringify([
      flow.id,
      flow.source.kind,
      flow.source.kind === 'site' ? flow.source.siteId : null,
    ])
  )
}

export function useStepWebConsent(
  { executionId, stepId }: StepWebAccessTarget,
  flow: FlowKey,
  declared: true | 'resolve',
  readOnly: boolean,
) {
  const client = useProject()
  const scope = flowScope(flow)
  const owner = useMemo(
    () => ({
      client,
      target: { executionId, stepId },
      key: JSON.stringify([executionId, stepId]),
      scope,
      declared,
      readOnly,
      current: undefined as StepWebAccessState | undefined,
      reload: undefined as
        | ((preserveStops?: boolean) => Promise<void>)
        | undefined,
      saving: false,
    }),
    [client, executionId, stepId, scope, declared, readOnly],
  )
  const [read, setRead] = useState<{
    owner: typeof owner
    visible: boolean
    value?: StepWebAccessState
    pending: boolean
    preserveStops?: boolean
    error?: string
  }>()
  const [write, setWrite] = useState<{ owner: typeof owner; error: string }>()
  const [saving, setSaving] = useState<typeof owner>()
  const view = read?.owner === owner ? read : undefined
  const value = view?.value
  const editable =
    !!value?.editable && !owner.readOnly && client.info.access === 'manager'

  useLayoutEffect(() => {
    const { client, target, scope, declared } = owner
    const { executionId, stepId } = target
    let request: AbortController | undefined
    let ended = false
    let online = client.connectionState === 'connected'
    let checkScope = false
    let captured = declared === true ? true : undefined

    function invalidate(error?: string, preserveStops = false) {
      request?.abort()
      owner.current = undefined
      setRead((previous) => ({
        owner,
        visible: captured === true,
        value: previous?.owner === owner ? previous.value : undefined,
        pending: !error,
        preserveStops:
          preserveStops &&
          previous?.owner === owner &&
          !previous.error &&
          (!previous.pending || previous.preserveStops),
        error,
      }))
    }

    async function reload(preserveStops = false) {
      if (ended || !online || captured === false) return
      // Routine progress must not move a focused decision. This clears write
      // authority synchronously, independent of the rendered tab stops.
      invalidate(undefined, preserveStops)
      const controller = new AbortController()
      request = controller
      const { signal } = controller
      try {
        if (checkScope) {
          const snapshot = await client.getSnapshot({ signal })
          if (signal.aborted) return
          if (flowScope(snapshot.selectedFlow?.flow.key) !== scope) {
            invalidate('The displayed flow is no longer selected.')
            return
          }
          checkScope = false
        }
        if (captured === undefined) {
          const definition = await client.execution.getResolvedFlow(
            executionId,
            { signal },
          )
          if (signal.aborted) return
          captured = definition.stages.some(({ steps }) =>
            steps.some(
              (step) => step.id === stepId && step.internetAccess === true,
            ),
          )
          if (!captured) {
            setRead({ owner, visible: false, pending: false })
            return
          }
          setRead({ owner, visible: true, pending: true })
        }
        const writing = writes.get(client)?.get(owner.key)
        if (writing) await writing.catch(() => undefined)
        if (signal.aborted) return
        const next = await client.execution.getStepWebAccess(target, { signal })
        if (signal.aborted) return
        if (next.executionId !== executionId || next.stepId !== stepId)
          throw Error('Unexpected STEP Internet consent target')
        owner.current = next
        setRead({ owner, visible: true, value: next, pending: false })
      } catch {
        if (!signal.aborted)
          invalidate('Unable to load STEP Internet permission.')
      }
    }

    owner.reload = reload
    if (online) void reload()
    else
      invalidate('STEP Internet permission is unavailable while disconnected.')
    const stop = client.subscribe((event) => {
      if (event.type === 'session.ended') {
        ended = true
        owner.reload = undefined
        invalidate('Project session ended.')
      } else if (event.type === 'connection.changed') {
        online = event.state === 'connected'
        if (online) {
          checkScope = true
          void reload()
        } else
          invalidate(
            'STEP Internet permission is unavailable while disconnected.',
          )
      } else if (event.type === 'project.changed') {
        if (event.areas.includes('project') || event.areas.includes('workflow'))
          checkScope = true
        if (checkScope) void reload()
        else if (event.areas.includes('execution')) void reload(true)
      }
    })
    return () => {
      request?.abort()
      owner.current = undefined
      owner.reload = undefined
      stop()
    }
  }, [owner])

  async function decide(decision: DecideStepWebAccessRequest['decision']) {
    const { reload } = owner
    if (
      !reload ||
      !editable ||
      client.info.access !== 'manager' ||
      client.connectionState !== 'connected' ||
      value?.status !== 'confirmation-required' ||
      owner.current !== value ||
      owner.saving
    )
      return

    let pending = writes.get(client)
    if (!pending) {
      pending = new Map()
      writes.set(client, pending)
    }
    if (pending.has(owner.key)) return
    const active = () => owner.reload === reload
    owner.current = undefined
    owner.saving = true
    setSaving(owner)
    setWrite(undefined)
    const command = (async () =>
      client.execution.decideStepWebAccess({ ...owner.target, decision }))()
    pending.set(owner.key, command)
    try {
      await command
    } catch (error) {
      if (active())
        setWrite({
          owner,
          error:
            error instanceof ApiError && error.code === 'CONFLICT'
              ? 'The decision is no longer current. Review the refreshed permission.'
              : 'Unable to save the decision. Review the refreshed permission before trying again.',
        })
    } finally {
      pending.delete(owner.key)
      if (active()) await reload()
      owner.saving = false
      if (active()) setSaving(undefined)
    }
  }

  return {
    visible: view?.visible ?? declared === true,
    value,
    editable,
    saving: saving === owner,
    pending: !view || view.pending,
    preserveStops: !!view?.preserveStops && saving !== owner,
    readError: view?.error,
    writeError: write?.owner === owner ? write.error : undefined,
    decide,
    reload: () => owner.reload?.(),
    canReload: !!owner.reload && client.connectionState === 'connected',
  }
}
