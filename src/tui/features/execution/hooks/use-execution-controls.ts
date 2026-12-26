import { useEffect, useRef, useState } from 'react'
import { usePathname, useRouter } from 'tcn-router/navigation'
import { createStrictContext } from '@tui/lib/ui/create-context'
import type { ProjectClient } from '../../../../api/client'
import type { FlowKey } from '../../../../api/common'
import type {
  DefinitionUpdate,
  ExecutionMode,
  ExecutionPreview,
  ExecutionSummary,
} from '../../../../api/execution'
import type { ProjectSnapshot } from '../../../../api/sync'
import { latestExecution, sameFlow } from '../utils/flow-tree'

type FlowStatus =
  { name: string; summary: ExecutionSummary } | null | 'loading' | 'unavailable'
type SelectedStatus = { key?: FlowKey; value: FlowStatus }
type ExecutionCommand = {
  label: 'Execute' | 'Pause' | 'Resume'
  run: () => void
}
export const [ExecutionControlsProvider, useExecutionContext] =
  createStrictContext<{
    status: FlowStatus
    commands: readonly ExecutionCommand[]
    mode: ExecutionMode
    setMode: (value: ExecutionMode) => void
  }>('ExecutionControls')

export function useExecutionCommands() {
  return useExecutionContext().commands
}

export function useExecutionControls(client: ProjectClient) {
  const router = useRouter()
  const path = usePathname()
  const [mode, setMode] = useState<ExecutionMode>('default')
  const [snapshot, setSnapshot] = useState<ProjectSnapshot>()
  const [status, setStatus] = useState<SelectedStatus>({ value: 'loading' })
  const [target, setTarget] = useState<ProjectSnapshot>()
  const [update, setUpdate] = useState<DefinitionUpdate>()
  const [rerun, setRerun] = useState<ExecutionPreview>()
  const [busy, setBusy] = useState(false)
  const submitting = useRef(false)
  const [error, setError] = useState('')
  useEffect(() => {
    let generation = 0
    let checkUpdate = true
    let updateRequest = 0
    async function load() {
      const request = ++generation
      let key: FlowKey | undefined
      try {
        const current = await client.getSnapshot()
        if (request !== generation) return
        setSnapshot(current)
        const selected = current.selectedFlow
        key = selected?.flow.key
        const selectedKey = key
        setStatus((previous) =>
          sameFlow(previous.key, selectedKey)
            ? previous
            : { key: selectedKey, value: selectedKey ? 'loading' : null },
        )
        const eligible =
          path === '/execution' &&
          current.access === 'manager' &&
          selected?.validation.valid &&
          current.hasExecutionHistory &&
          !['running', 'waiting', 'blocked'].includes(
            current.execution?.execution.status ?? '',
          )
        if (!eligible) {
          updateRequest++
          setUpdate(undefined)
          checkUpdate = true
        } else if (selected && checkUpdate) {
          checkUpdate = false
          const check = ++updateRequest
          client.execution
            .getDefinitionUpdate(selected.flow.key)
            .then((value) => {
              if (check === updateRequest) setUpdate(value ?? undefined)
            })
            .catch((e) => {
              if (check === updateRequest) {
                setUpdate(undefined)
                setError(
                  e instanceof Error
                    ? e.message
                    : 'Unable to check definition updates.',
                )
              }
            })
        }
        const summary = await latestExecution(client, current)
        if (request === generation)
          setStatus({
            key,
            value:
              summary && selected
                ? { name: selected.flow.displayName, summary }
                : null,
          })
      } catch {
        if (request === generation) {
          updateRequest++
          checkUpdate = true
          setUpdate(undefined)
          setSnapshot(undefined)
          setStatus({ key, value: 'unavailable' })
        }
      }
    }
    const unsubscribe = client.subscribe((event) => {
      if (
        event.type === 'connection.changed' ||
        (event.type === 'project.changed' &&
          event.areas.some(
            (area) =>
              area === 'workflow' || area === 'execution' || area === 'project',
          ))
      )
        checkUpdate = true
      if (
        event.type === 'project.changed' ||
        event.type === 'connection.changed'
      )
        void load()
    })
    void load()
    return () => {
      generation++
      updateRequest++
      unsubscribe()
      setSnapshot(undefined)
      setUpdate(undefined)
    }
  }, [client, path])
  const current = snapshot?.execution?.execution
  const flow = snapshot?.selectedFlow
  const active =
    current && ['running', 'waiting', 'blocked'].includes(current.status)
  const commands: ExecutionCommand[] = []
  function close() {
    if (!submitting.current) {
      setError('')
      setTarget(undefined)
      setRerun(undefined)
    }
  }
  async function resolveUpdate(action: 'later' | 'rerun') {
    if (!update || !snapshot || submitting.current) return
    submitting.current = true
    setBusy(true)
    try {
      const preview = await client.execution.resolveDefinitionUpdate({
        flow: update.flow,
        revision: update.revision,
        action,
      })
      if (action === 'later')
        setUpdate((current) =>
          current?.revision === update.revision ? undefined : current,
        )
      else if (preview) {
        setRerun(preview)
        setTarget(snapshot)
      }
    } catch (e) {
      setUpdate(undefined)
      setError(
        e instanceof Error ? e.message : 'Unable to resolve definition update.',
      )
    } finally {
      submitting.current = false
      setBusy(false)
    }
  }
  async function dispatch(
    action: 'pause' | 'resume' | 'execute',
    plan?: ExecutionPreview,
  ) {
    if (submitting.current) return
    submitting.current = true
    setBusy(true)
    setError('')
    try {
      if (plan) {
        const latest = await client.getSnapshot()
        if (
          !sameFlow(latest.selectedFlow?.flow.key, plan.flow) ||
          latest.execution?.execution.id !== target?.execution?.execution.id ||
          latest.execution?.execution.status !==
            target?.execution?.execution.status
        )
          throw Error(
            'Execution changed. Reopen Execute to review the current plan.',
          )
        const result = await client.execution.execute({ previewId: plan.id })
        if (result.outcome === 'already_running')
          throw Error('An execution is already running.')
        setTarget(undefined)
        setRerun(undefined)
        setUpdate(undefined)
        if (path !== '/execution') router.push('/execution')
      } else if (current && action !== 'execute')
        await client.execution[action](current.id)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Execution command failed.')
    } finally {
      submitting.current = false
      setBusy(false)
    }
  }
  if (!busy && snapshot?.access === 'manager') {
    if (active)
      commands.push({ label: 'Pause', run: () => void dispatch('pause') })
    else if (flow?.validation.valid) {
      commands.push({ label: 'Execute', run: () => setTarget(snapshot) })
      if (current?.status === 'paused' && sameFlow(current.flow, flow.flow.key))
        commands.push({ label: 'Resume', run: () => void dispatch('resume') })
    }
  }
  return {
    commands,
    status: status.value,
    mode,
    setMode,
    update:
      path === '/execution' &&
      !active &&
      snapshot?.access === 'manager' &&
      sameFlow(flow?.flow.key, update?.flow)
        ? update
        : undefined,
    dismissUpdate: () => setUpdate(undefined),
    resolveUpdate,
    rerun,
    target,
    error,
    busy,
    close,
    execute: (plan: ExecutionPreview) => dispatch('execute', plan),
  }
}
