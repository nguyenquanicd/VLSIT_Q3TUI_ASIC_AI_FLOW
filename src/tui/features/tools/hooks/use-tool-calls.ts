import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useProject } from '@tui/features/project/lib/client'
import type { ExecutionState } from '../../../../api/execution'
import type { ToolCall, ToolCallDetails } from '../../../../api/tools'

function canRetry(info: ToolCallDetails, execution: ExecutionState | null) {
  return (
    execution?.execution.id === info.executionId &&
    ['running', 'waiting', 'blocked'].includes(execution.execution.status)
  )
}

export function useToolCalls() {
  const client = useProject()
  const [history, setHistory] = useState(false)
  const [calls, setCalls] = useState<ToolCall[]>([])
  const [cursor, setCursor] = useState<string>()
  const [more, setMore] = useState<string>()
  const [id, select] = useState<string>()
  const [details, setDetails] = useState<{
    client: typeof client
    info: ToolCallDetails
  }>()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [actionError, setActionError] = useState('')
  const [version, refresh] = useState(0)
  const [inspectionVersion, refreshInspection] = useState(0)
  const [busy, setBusy] = useState(false)
  const lock = useRef(false)
  const restoreRow = useRef<string | undefined>(undefined)
  const [inspectionError, setInspectionError] = useState<{
    client: typeof client
    id: string
    message: string
  }>()
  type Authorization = {
    client: typeof client
    id: string
    actions: ToolCallDetails['actions']
    retryAllowed: boolean
  }
  const authorized = useRef<Authorization>(undefined)
  const actionScope = useRef<object | undefined>(undefined)
  const selectionScope = useRef<object | undefined>(undefined)
  const [available, setAvailable] = useState<Authorization>()
  const reload = () => refresh((n) => n + 1)

  // biome-ignore lint/correctness/useExhaustiveDependencies: Reload after a call mutation or a manual refresh.
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    let timer: ReturnType<typeof setTimeout> | undefined
    let reading = false
    let pending = false
    async function read() {
      if (reading) {
        pending = true
        return
      }
      reading = true
      try {
        if (history) {
          const page = await client.tools.listHistory(
            { cursor, limit: 50 },
            { signal },
          )
          if (signal.aborted) return
          setCalls((old) =>
            cursor
              ? [
                  ...old,
                  ...page.items.filter(
                    (row) => !old.some((c) => c.id === row.id),
                  ),
                ]
              : page.items,
          )
          setMore(page.nextCursor)
        } else {
          const rows = await client.tools.listCalls({ signal })
          if (signal.aborted) return
          setCalls(rows)
        }
        setError('')
      } catch {
        if (!signal.aborted) setError('Unable to load tool calls.')
      } finally {
        reading = false
        if (!signal.aborted) {
          setLoading(false)
          if (pending) {
            pending = false
            schedule()
          }
        }
      }
    }
    function schedule() {
      if (timer) return
      timer = setTimeout(() => {
        timer = undefined
        void read()
      }, 150)
    }
    const unsubscribe = client.subscribe((event) => {
      if (
        !history &&
        (event.type === 'tools.log_available' ||
          (event.type === 'connection.changed' &&
            event.state === 'connected') ||
          (event.type === 'project.changed' &&
            event.areas.some(
              (area) => area === 'tools' || area === 'execution',
            )))
      )
        schedule()
    })
    void read()
    return () => {
      controller.abort()
      clearTimeout(timer)
      unsubscribe()
    }
  }, [client, history, cursor, version])

  const row = calls.find((c) => c.id === id)
  const actions = row?.actions.join()
  useLayoutEffect(() => {
    selectionScope.current = { client, id, history }
    return () => {
      selectionScope.current = undefined
    }
  }, [client, id, history])
  // biome-ignore lint/correctness/useExhaustiveDependencies: Row lifecycle and manual refresh invalidate inspected details without following resource samples.
  useLayoutEffect(() => {
    authorized.current = undefined
    actionScope.current = {}
    setAvailable(undefined)
    setInspectionError(undefined)
    if (!id) return
    let active = true
    let connected = client.connectionState === 'connected'
    let generation = 0
    let controller: AbortController | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let pending = false
    function invalidate() {
      generation++
      actionScope.current = {}
      authorized.current = undefined
      setAvailable(undefined)
    }
    async function inspect(callId: string) {
      if (!connected || !active) return
      const request = ++generation
      const read = new AbortController()
      controller = read
      const { signal } = read
      const current = () => active && !signal.aborted && request === generation
      let message = 'Unable to inspect this call.'
      try {
        const info = await client.tools.getCall(callId, { signal })
        if (!current()) return
        if (info.id !== callId) throw Error('Unexpected tool call')
        setDetails({ client, info })
        let retryAllowed = false
        if (info.actions.includes('retry')) {
          message = 'Unable to confirm retry availability.'
          const { execution } = await client.getSnapshot({ signal })
          if (!current()) return
          retryAllowed = canRetry(info, execution)
        }
        const next = { client, id: callId, actions: info.actions, retryAllowed }
        const previous = authorized.current
        if (
          previous &&
          ((previous.retryAllowed && !retryAllowed) ||
            previous.actions.some((action) => !info.actions.includes(action)))
        )
          actionScope.current = {}
        authorized.current = next
        setAvailable(next)
        setInspectionError(undefined)
      } catch {
        if (current()) {
          invalidate()
          setInspectionError({ client, id: callId, message })
        }
      } finally {
        if (controller === read) {
          controller = undefined
          if (pending) {
            pending = false
            schedule(callId)
          }
        }
      }
    }
    function schedule(callId: string) {
      if (!connected || timer) return
      if (controller) {
        pending = true
        return
      }
      timer = setTimeout(() => {
        timer = undefined
        void inspect(callId)
      }, 150)
    }
    const unsubscribe = client.subscribe((event) => {
      if (event.type === 'connection.changed') {
        connected = event.state === 'connected'
        invalidate()
        controller?.abort()
        controller = undefined
        pending = false
        clearTimeout(timer)
        timer = undefined
        if (connected) void inspect(id)
        return
      }
      if (event.type !== 'project.changed') return
      const execution = event.areas.includes('execution')
      const tools = event.areas.includes('tools')
      if (execution && !tools) {
        invalidate()
        schedule(id)
      } else if (history && tools) {
        // Combined notifications include process samples. Keep confirmed
        // controls while refreshing; a final ended call cannot gain actions.
        const info = latest.current
        if (info?.id === id && info.endedAt && !info.actions.length) return
        schedule(id)
      }
    })
    void inspect(id)
    return () => {
      active = false
      actionScope.current = undefined
      authorized.current = undefined
      controller?.abort()
      clearTimeout(timer)
      unsubscribe()
    }
  }, [
    client,
    history,
    id,
    row?.statusAt,
    row?.status,
    actions,
    version,
    inspectionVersion,
  ])
  const selected =
    details?.client === client && details.info.id === id
      ? details.info
      : undefined
  const latest = useRef(selected)
  latest.current = selected
  const availability =
    available?.client === client && available.id === id ? available : undefined
  const inspectFailure =
    inspectionError?.client === client && inspectionError.id === id
      ? inspectionError.message
      : ''
  function open(next?: string) {
    if (next === id && !actionError && !inspectFailure) return
    if (next === id) refreshInspection((n) => n + 1)
    actionScope.current = undefined
    if (next !== id) selectionScope.current = undefined
    authorized.current = undefined
    setAvailable(undefined)
    setActionError('')
    restoreRow.current = undefined
    select(next)
  }
  function changeTab(next: boolean) {
    if (next === history) return
    open()
    setHistory(next)
    setLoading(true)
    setError('')
    setCalls([])
    setCursor(undefined)
    setMore(undefined)
  }
  const observer = client.info.access === 'read_only'
  async function perform(action: 'retry' | 'interrupt', callId: string) {
    const allowed = authorized.current
    if (
      lock.current ||
      observer ||
      callId !== id ||
      allowed?.client !== client ||
      allowed.id !== callId ||
      !allowed.actions.includes(action) ||
      (action === 'retry' && !allowed.retryAllowed)
    )
      return
    lock.current = true
    setBusy(true)
    setActionError('')
    const scope = actionScope.current
    const selection = selectionScope.current
    const stillSelected = () =>
      selection !== undefined &&
      selectionScope.current === selection &&
      client.connectionState === 'connected'
    const current = () =>
      scope !== undefined && actionScope.current === scope && stillSelected()
    let sent = false
    try {
      // A sample notification can also mean the server changed this call.
      // Check exact eligibility again before sending any mutation.
      if (!current()) return
      const info = await client.tools.getCall(callId)
      if (!current()) return
      if (info.id !== callId || !info.actions.includes(action))
        throw Error('This call action is no longer available.')
      if (action === 'retry') {
        const { execution } = await client.getSnapshot()
        if (!current()) return
        if (!canRetry(info, execution))
          throw Error('Retry is no longer available for this execution.')
      }
      sent = true
      if (action === 'interrupt') {
        const stopped = await client.tools.interrupt(callId)
        if (!stillSelected()) return
        setDetails({ client, info: stopped })
        restoreRow.current = stopped.id
        if (stopped.status !== 'interrupted')
          setActionError(`Call status: ${stopped.status}`)
      } else {
        const next = await client.tools.retry(callId)
        if (!stillSelected()) return
        changeTab(false)
        open(next.id)
        restoreRow.current = next.id
      }
      reload()
    } catch (e) {
      if (!(sent ? stillSelected() : current())) return
      setActionError(
        e instanceof Error ? e.message : 'Unable to update this call.',
      )
      authorized.current = undefined
      setAvailable(undefined)
      refreshInspection((n) => n + 1)
    } finally {
      lock.current = false
      setBusy(false)
    }
  }
  return {
    history,
    changeTab,
    calls,
    id,
    open,
    details: selected
      ? {
          ...selected,
          ...(row && !history
            ? {
                cpuCores: row.cpuCores,
                ramBytes: row.ramBytes,
                readBytesPerSecond: row.readBytesPerSecond,
                writeBytesPerSecond: row.writeBytesPerSecond,
                lastLogAt: row.lastLogAt,
                progress: row.progress,
                waitReason: row.waitReason,
              }
            : {}),
          actions: availability?.actions ?? [],
        }
      : undefined,
    loading,
    error,
    actionError: actionError || inspectFailure,
    reload,
    busy,
    observer,
    retryAllowed: availability?.retryAllowed ?? false,
    restoreRow,
    perform,
    loadMore:
      history && more
        ? () => {
            setLoading(true)
            setCursor(more)
          }
        : undefined,
  }
}
