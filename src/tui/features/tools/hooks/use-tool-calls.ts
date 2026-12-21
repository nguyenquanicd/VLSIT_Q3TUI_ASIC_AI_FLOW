import { useEffect, useRef, useState } from 'react'
import { useProject } from '@tui/features/project/lib/client'
import type { ToolCall, ToolCallDetails } from '../../../../api/tools'

export function useToolCalls() {
  const client = useProject()
  const [history, setHistory] = useState(false)
  const [calls, setCalls] = useState<ToolCall[]>([])
  const [cursor, setCursor] = useState<string>()
  const [more, setMore] = useState<string>()
  const [id, select] = useState<string>()
  const [details, setDetails] = useState<ToolCallDetails>()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [actionError, setActionError] = useState('')
  const [version, refresh] = useState(0)
  const [busy, setBusy] = useState(false)
  const lock = useRef(false)
  const restoreRow = useRef<string | undefined>(undefined)
  const [retryAllowed, setRetryAllowed] = useState(false)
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
  // biome-ignore lint/correctness/useExhaustiveDependencies: Refresh details on lifecycle changes, not every resource sample.
  useEffect(() => {
    if (!id) return
    const controller = new AbortController()
    const { signal } = controller
    async function inspect(callId: string) {
      try {
        const info = await client.tools.getCall(callId, { signal })
        if (signal.aborted) return
        setDetails(info)
      } catch {
        if (!signal.aborted) setActionError('Unable to inspect this call.')
      }
    }
    void inspect(id)
    return () => controller.abort()
  }, [client, id, row?.statusAt, row?.status, actions, version])
  const selected = details?.id === id ? details : undefined
  const retryExecution = selected?.actions.includes('retry')
    ? selected.executionId
    : undefined
  useEffect(() => {
    setRetryAllowed(false)
    if (!retryExecution) return
    let generation = 0
    async function check() {
      const token = ++generation
      try {
        const current = (await client.getSnapshot()).execution?.execution
        if (token === generation)
          setRetryAllowed(
            !!current &&
              current.id === retryExecution &&
              ['running', 'waiting', 'blocked'].includes(current.status),
          )
      } catch {
        if (token === generation) setRetryAllowed(false)
      }
    }
    const unsubscribe = client.subscribe((event) => {
      if (
        event.type === 'connection.changed' ||
        (event.type === 'project.changed' && event.areas.includes('execution'))
      )
        void check()
    })
    void check()
    return () => {
      generation++
      unsubscribe()
    }
  }, [client, retryExecution])
  function open(next?: string) {
    if (next === id && !actionError) return
    if (next === id) reload()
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
    if (lock.current || observer || callId !== id) return
    lock.current = true
    setBusy(true)
    setActionError('')
    try {
      if (action === 'interrupt') {
        const stopped = await client.tools.interrupt(callId)
        setDetails(stopped)
        restoreRow.current = stopped.id
        if (stopped.status !== 'interrupted')
          setActionError(`Call status: ${stopped.status}`)
      } else {
        const next = await client.tools.retry(callId)
        changeTab(false)
        open(next.id)
        restoreRow.current = next.id
      }
      reload()
    } catch (e) {
      setActionError(
        e instanceof Error ? e.message : 'Unable to update this call.',
      )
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
    details: selected && row && !history ? { ...selected, ...row } : selected,
    loading,
    error,
    actionError,
    reload,
    busy,
    observer,
    retryAllowed,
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
