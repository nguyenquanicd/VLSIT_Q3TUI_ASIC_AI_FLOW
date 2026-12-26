import { useEffect, useMemo, useState } from 'react'
import type { ProjectClient } from '../../../../api/client'
import type { FlowKey } from '../../../../api/common'
import type {
  ExecuteRequest,
  ExecutionMode,
  ExecutionPreview,
  ExecutionSelection,
} from '../../../../api/execution'
import type { ResolvedFlow, StepInstanceId } from '../../../../api/workflow'
import { sameFlow } from '../utils/flow-tree'

// Writes outlive the dialog; a quick reopen must not read ahead of them.
const writes = new WeakMap<ProjectClient, Promise<void>>()

function save(client: ProjectClient, selection: ExecutionSelection) {
  const result = (writes.get(client) ?? Promise.resolve())
    .catch(() => {})
    .then(() => client.execution.saveSelection(selection))
  writes.set(client, result)
  return result
}

const message = (error: unknown, fallback: string) =>
  error instanceof Error ? error.message : fallback

export function useExecutionSelection(
  client: ProjectClient,
  flow: FlowKey,
  mode: ExecutionMode,
) {
  const [resolved, setResolved] = useState<ResolvedFlow>()
  const [selected, setSelected] = useState<StepInstanceId[]>([])
  const [force, setForce] = useState(false)
  const [from, setFrom] = useState<StepInstanceId>()
  const [to, setTo] = useState<StepInstanceId>()
  const [loadError, setLoadError] = useState<{
    attempt: number
    error: string
  }>()
  const [attempt, retry] = useState(0)
  const [saveStatus, setSaveStatus] = useState<{
    ids: StepInstanceId[]
    error: string
  }>()
  const [reply, setReply] = useState<{
    request: ExecuteRequest
    attempt: number
    preview?: ExecutionPreview
    error?: string
  }>()
  const order = useMemo(
    () => resolved?.stages.flatMap(({ steps }) => steps.map(({ id }) => id)),
    [resolved],
  )
  useEffect(() => {
    if (resolved) return
    const controller = new AbortController()
    const { signal } = controller
    const pending = writes.get(client)
    Promise.all([
      client.workflow.resolveFlow(flow, { signal }).catch((error) => {
        throw Error(`Could not load flow: ${message(error, 'Unavailable.')}`)
      }),
      (pending ?? Promise.resolve())
        .catch(() => {})
        .then(() => {
          signal.throwIfAborted()
          return client.execution.getSelection(flow, { signal })
        })
        .catch((error) => {
          throw Error(
            `Could not load saved selection: ${message(error, 'Unavailable.')}`,
          )
        }),
    ]).then(
      ([definition, saved]) => {
        if (signal.aborted) return
        const ids = definition.stages.flatMap(({ steps }) =>
          steps.map(({ id }) => id),
        )
        const wanted = saved && new Set(saved.stepIds)
        setSelected(wanted ? ids.filter((id) => wanted.has(id)) : ids)
        setResolved(definition)
      },
      (error) => {
        if (!signal.aborted)
          setLoadError({
            attempt,
            error: message(error, 'Unable to load the flow and selection.'),
          })
      },
    )
    return () => controller.abort()
  }, [attempt, client, flow, resolved])

  const request = useMemo<ExecuteRequest | undefined>(
    () =>
      order && {
        flow,
        mode,
        force,
        scope: { type: 'selected', stepIds: selected },
      },
    [flow, force, mode, order, selected],
  )
  useEffect(() => {
    if (!request) return
    const controller = new AbortController()
    const { signal } = controller
    client.execution.preview(request, { signal }).then(
      (preview) => {
        if (signal.aborted) return
        const requested = new Set(selected)
        const valid =
          sameFlow(preview.flow, request.flow) &&
          preview.mode === request.mode &&
          preview.force === request.force &&
          preview.scope.type === 'selected' &&
          new Set(preview.scope.stepIds).size === requested.size &&
          preview.scope.stepIds.every((id) => requested.has(id)) &&
          (preview.selection !== undefined || preview.blockers.length > 0)
        setReply(
          valid
            ? { request, attempt, preview }
            : {
                request,
                attempt,
                error: 'The preview did not match this selection.',
              },
        )
      },
      (error) => {
        if (!signal.aborted)
          setReply({
            request,
            attempt,
            error: message(error, 'Preview unavailable.'),
          })
      },
    )
    return () => controller.abort()
  }, [attempt, client, request, selected])

  function persist(ids: StepInstanceId[]) {
    setSaveStatus({ ids, error: '' })
    void save(client, { flow, stepIds: ids }).catch((error) =>
      setSaveStatus((status) =>
        status?.ids === ids
          ? { ids, error: message(error, 'Selection could not be saved.') }
          : status,
      ),
    )
  }

  function choose(ids: StepInstanceId[]) {
    setSelected(ids)
    persist(ids)
  }

  function chooseDirectly(ids: StepInstanceId[]) {
    setFrom(undefined)
    setTo(undefined)
    choose(ids)
  }

  function toggle(ids: readonly StepInstanceId[], checked: boolean) {
    const next = new Set(selected)
    for (const id of ids) {
      if (checked) next.add(id)
      else next.delete(id)
    }
    chooseDirectly((order ?? []).filter((id) => next.has(id)))
  }

  function range(label: 'From' | 'To', value: StepInstanceId | undefined) {
    if (!order) return
    const start = label === 'From' ? value : from
    const end = label === 'To' ? value : to
    setFrom(start)
    setTo(end)
    choose(
      order.slice(
        start ? order.indexOf(start) : 0,
        end ? order.indexOf(end) + 1 : undefined,
      ),
    )
  }

  const current =
    reply?.request === request && reply?.attempt === attempt ? reply : undefined
  return {
    resolved,
    order,
    selected,
    force,
    setForce,
    from,
    to,
    range,
    reversed: !!(
      from &&
      to &&
      order &&
      order.indexOf(from) > order.indexOf(to)
    ),
    toggle,
    selectAll: () => chooseDirectly(order ?? []),
    deselectAll: () => chooseDirectly([]),
    preview: current?.preview,
    error: loadError?.attempt === attempt ? loadError.error : current?.error,
    retry: () => retry((n) => n + 1),
    saveError: saveStatus?.error,
    retrySave: () => persist(selected),
  }
}
