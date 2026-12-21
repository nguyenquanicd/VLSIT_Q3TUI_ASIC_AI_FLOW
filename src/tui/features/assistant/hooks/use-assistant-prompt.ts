import { useEffect, useRef, useState } from 'react'
import { usePathname, useRouter } from 'tcn-router/navigation'
import { rememberDestination } from '@tui/features/problems/lib/destination'
import { useProject } from '@tui/features/project/lib/client'
import type {
  AssistantContext,
  AssistantEvent,
  AssistantMessage,
  AssistantSession,
} from '../../../../api/assistant'
import type { StepRun } from '../../../../api/execution'
import type { HeldModelRequest } from '../../../../api/settings'
import type { ProjectSnapshot } from '../../../../api/sync'

function assistantContext(
  path: string,
  snapshot: ProjectSnapshot,
  run?: StepRun,
): AssistantContext {
  switch (path) {
    case '/group-chat':
      return { workbench: 'group_chat' }
    case '/task-manager':
      return { workbench: 'task_manager' }
    case '/flow-manager':
      return { workbench: 'flow_manager' }
    case '/execution':
      if (snapshot.execution)
        return {
          workbench: 'execution',
          executionId: snapshot.execution.execution.id,
          ...(run?.executionId === snapshot.execution.execution.id
            ? { stepRunId: run.id, revision: run.revision }
            : {}),
        }
  }
  // Before the first execution the session still has only project and flow context.
  return { workbench: 'home', flow: snapshot.selectedFlow?.flow.key }
}

export function useAssistantPrompt(
  onAccepted?: () => void,
  run?: StepRun,
  context?: AssistantContext,
) {
  const router = useRouter()
  const pathname = usePathname()
  const home = pathname === '/'
  const client = useProject()
  const [value, setValue] = useState('')
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  const [session, setSession] = useState<AssistantSession>()
  const [draftId, setDraftId] = useState<string>()
  const [modelOpen, setModelOpen] = useState(false)
  const [selected, setSelected] = useState<AssistantSession>()
  const restoring = !session || session.id !== draftId
  const busy = useRef(false)
  const mounted = useRef(false)
  const saves = useRef(Promise.resolve())
  const saving = useRef(0)
  const saveFailed = useRef(false)
  const observer = client.info.access === 'read_only'
  const [messages, setMessages] = useState<AssistantMessage[]>([])
  const [historyError, setHistoryError] = useState('')
  const active = messages.find((m) => m.state.status === 'running')
  useEffect(() => {
    type Delta = Extract<
      AssistantEvent,
      { type: 'assistant.delta' | 'assistant.operation' }
    >
    let disposed = false
    let sessionId: string | undefined
    let history: AssistantMessage[] = []
    let loading: Delta[] | undefined
    let reload = false

    function append(event: Delta) {
      if (event.sessionId !== sessionId) return true
      const index = history.findLastIndex((m) => m.id === event.messageId)
      const message = history[index]
      if (message?.role !== 'assistant' || message.turnId !== event.turnId)
        return false
      if (event.type === 'assistant.operation') {
        const operations = message.operations ?? []
        const position = operations.findIndex(
          (op) => op.id === event.operation.id,
        )
        const old = operations[position]
        // Buffered events can predate an already settled operation.
        if (old && old.status !== 'running' && old.status !== 'confirmation')
          return true
        history = history.with(index, {
          ...message,
          operations: old
            ? operations.with(position, event.operation)
            : [...operations, event.operation],
        })
        return true
      }
      if (message.text.length < event.offset) return false
      // A snapshot may already include some or all of this UTF-16 range.
      const tail = event.text.slice(message.text.length - event.offset)
      if (tail)
        history = history.with(index, { ...message, text: message.text + tail })
      return true
    }
    async function refresh(
      checkSessionOnly = false,
      initial?: AssistantSession,
    ) {
      if (loading) {
        reload = true
        return
      }
      loading = []
      try {
        const session = initial ?? (await client.assistant.getSession())
        if (disposed) return
        if (checkSessionOnly && sessionId === session.id && !loading.length) {
          setSession(session)
          return
        }
        const next: AssistantMessage[] = []
        let cursor: string | undefined
        do {
          const page = await client.assistant.listMessages(session.id, {
            cursor,
          })
          if (disposed) return
          next.push(...page.items)
          cursor = page.nextCursor
        } while (cursor)
        setSession(session)
        sessionId = session.id
        // Preserve completed message identities across turn updates and reconnects.
        history = next.map((message, index) => {
          const previous = history[index]
          return previous?.id === message.id &&
            previous.state.status === 'completed' &&
            message.state.status === 'completed' &&
            previous.text === message.text
            ? previous
            : message
        })
        for (const delta of loading) if (!append(delta)) reload = true
        setMessages(history)
        setHistoryError('')
      } catch {
        if (!disposed) setHistoryError('Unable to load conversation.')
      } finally {
        loading = undefined
        if (!disposed && reload) {
          reload = false
          void refresh()
        }
      }
    }
    const unsubscribe = client.subscribe((event) => {
      if (event.type === 'assistant.updated') {
        if (!sessionId || sessionId === event.turn.sessionId) void refresh()
      } else if (
        event.type === 'project.changed' &&
        event.areas.includes('assistant')
      ) {
        // Draft writes invalidate the Assistant area without changing history.
        void refresh(home || saving.current > 0)
      } else if (
        !home &&
        (event.type === 'assistant.delta' ||
          event.type === 'assistant.operation')
      ) {
        if (loading) loading.push(event)
        else if (event.sessionId !== sessionId) return
        else if (append(event)) setMessages(history)
        else void refresh()
      }
    })
    void refresh(false, selected)
    return () => {
      disposed = true
      unsubscribe()
    }
  }, [client, home, selected])
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const id = session?.id
  useEffect(() => {
    if (!id) return
    let live = true
    setError('')
    setValue('')
    setModelOpen(false)
    saves.current
      .then(() => client.assistant.getDraft())
      .then(
        (text) => {
          if (live) {
            setValue(text)
            setDraftId(id)
          }
        },
        () => {
          if (live) setError('Unable to restore the conversation draft.')
        },
      )
    return () => {
      live = false
    }
  }, [client, id])
  function onChange(text: string) {
    if (observer || busy.current || pending || !id || restoring) return
    setValue(text)
    setError('')
    saving.current++
    saves.current = saves.current
      .then(async () => {
        await client.assistant.saveDraft(text, id)
        saveFailed.current = false
      })
      .catch(() => {
        saveFailed.current = true
        setError('Could not save draft.')
      })
      .finally(() => {
        saving.current--
      })
  }
  async function changeSession(next?: string, command = false) {
    if (observer || busy.current || !id || restoring || next === id) return
    busy.current = true
    setPending(true)
    setError('')
    try {
      await saves.current
      // A failed autosave must not discard the editor when switching.
      if (command || saveFailed.current) {
        await client.assistant.saveDraft(command ? '' : value, id)
        saveFailed.current = false
      }
      const selected = next
        ? await client.assistant.switchSession(next)
        : await client.assistant.newSession()
      setMessages([])
      setSession(selected)
      setSelected(selected)
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : 'Could not switch conversation.',
      )
    } finally {
      busy.current = false
      setPending(false)
    }
  }
  async function selectModel(model: string | null) {
    if (observer || busy.current || !session) return
    busy.current = true
    setPending(true)
    setError('')
    try {
      setModelOpen(false)
      setSession(await client.assistant.setModel(model))
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : 'Could not change model.',
      )
    } finally {
      busy.current = false
      setPending(false)
    }
  }
  async function recover(request: HeldModelRequest) {
    if (observer || busy.current || restoring || request.action === 'wait')
      return
    if (request.action === 'select_model') {
      setModelOpen(true)
      return
    }
    if (request.action === 'reconnect') {
      const token = rememberDestination(client, {
        kind: 'setting',
        layer: 'user',
        path: ['llm', 'connections', request.connectionId],
      })
      router.push(`/settings?problem=${token}`)
      return
    }
    busy.current = true
    setPending(true)
    setError('')
    try {
      await client.connections.retryRequest(request.requestId)
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : 'Could not retry request.',
      )
    } finally {
      busy.current = false
      setPending(false)
    }
  }
  async function onStop() {
    if (!active || observer || busy.current || pending) return
    busy.current = true
    setPending(true)
    setError('')
    try {
      await client.assistant.stop(active.turnId)
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : 'Unable to stop Assistant.',
      )
    } finally {
      busy.current = false
      setPending(false)
    }
  }
  async function onSend(delivery: 'steer' | 'queue' = 'steer') {
    if (
      observer ||
      pending ||
      busy.current ||
      !value.trim() ||
      !id ||
      restoring
    )
      return
    if (value.trim() === '/new') return changeSession(undefined, true)
    if (value.trim() === '/model') {
      onChange('')
      setModelOpen(true)
      return
    }
    busy.current = true
    setPending(true)
    setError('')
    try {
      await saves.current
      const snapshot = await client.getSnapshot()
      const turn = await client.assistant.send({
        sessionId: id,
        message: value,
        delivery,
        context: context ?? assistantContext(pathname, snapshot, run),
      })
      if (turn.state.status === 'failed' || turn.state.status === 'rejected') {
        setError(turn.state.reason)
        return
      }
      setValue('')
      if (mounted.current) onAccepted?.()
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : 'Unable to send message.',
      )
    } finally {
      busy.current = false
      setPending(false)
    }
  }
  return {
    home,
    session,
    changeSession,
    modelOpen,
    setModelOpen,
    selectModel,
    recover,
    messages,
    historyError,
    running: Boolean(active),
    onStop,
    value,
    onChange,
    onSend,
    error: error || (home ? historyError : ''),
    readOnly: observer || pending || restoring,
  }
}
