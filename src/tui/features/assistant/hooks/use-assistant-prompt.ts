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
import type { ProjectClient } from '../../../../api/client'
import type { StepRun } from '../../../../api/execution'
import type { HeldModelRequest } from '../../../../api/settings'
import type { ProjectSnapshot } from '../../../../api/sync'

type DraftEdit = { text: string }
const draftSaveError = 'Could not save draft. Edit the prompt to save it again.'

function createDraftWork() {
  return {
    saves: Promise.resolve(),
    saving: 0,
    latest: new Map<string, DraftEdit>(),
    failed: new Map<string, DraftEdit>(),
    submitting: new Set<Promise<void>>(),
  }
}

const drafts = new WeakMap<
  ProjectClient['project'],
  ReturnType<typeof createDraftWork>
>()

function draftWork(client: ProjectClient) {
  let work = drafts.get(client.project)
  if (!work) {
    work = createDraftWork()
    drafts.set(client.project, work)
  }
  return work
}

function submitting(work: ReturnType<typeof draftWork>) {
  const done = Promise.withResolvers<void>()
  work.submitting.add(done.promise)
  return () => {
    work.submitting.delete(done.promise)
    done.resolve()
  }
}

export async function finishAssistantDrafts(client: ProjectClient) {
  const work = drafts.get(client.project)
  if (!work) return
  await Promise.all(work.submitting)
  await work.saves
  if (work.failed.size)
    throw Error(
      'An Assistant draft could not be saved. Edit the affected prompt to save it again before switching projects.',
    )
}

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
  const work = draftWork(client)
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
        void refresh(home || work.saving > 0)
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
  }, [client, home, selected, work])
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
    Promise.all(work.submitting)
      .then(() => work.saves)
      .then(() => work.failed.get(id)?.text ?? client.assistant.getDraft())
      .then(
        (text) => {
          if (live) {
            setValue(text)
            setDraftId(id)
            if (work.failed.has(id)) setError(draftSaveError)
          }
        },
        () => {
          if (live) setError('Unable to restore the conversation draft.')
        },
      )
    return () => {
      live = false
    }
  }, [client, id, work])
  function onChange(text: string) {
    if (observer || busy.current || pending || !id || restoring) return
    const edit = { text }
    work.latest.set(id, edit)
    setValue(text)
    setError(work.failed.has(id) ? draftSaveError : '')
    work.saving++
    work.saves = work.saves
      .then(async () => {
        await client.assistant.saveDraft(text, id)
        work.failed.delete(id)
        setError((error) => (error === draftSaveError ? '' : error))
      })
      .catch(() => {
        work.failed.set(id, edit)
        setError(draftSaveError)
      })
      .finally(() => {
        work.saving--
      })
  }
  async function changeSession(next?: string, command = false) {
    if (observer || busy.current || !id || restoring || next === id) return
    const finish = submitting(work)
    busy.current = true
    setPending(true)
    setError('')
    try {
      await work.saves
      // A failed autosave must not discard the editor when switching.
      if (command || work.failed.has(id)) {
        const text = command ? '' : value
        try {
          await client.assistant.saveDraft(text, id)
          work.failed.delete(id)
        } catch (cause) {
          work.failed.set(id, { text: value })
          throw cause
        }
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
      finish()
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
    const finish = submitting(work)
    const edit = work.latest.get(id)
    busy.current = true
    setPending(true)
    setError('')
    try {
      await work.saves
      const failed = work.failed.get(id)
      if (failed && failed.text === value && work.latest.get(id) === edit) {
        try {
          // Let the server clear the matching durable draft on acceptance.
          await client.assistant.saveDraft(value, id)
          if (work.failed.get(id) === failed) work.failed.delete(id)
        } catch {
          // The unsaved text remains recoverable if submission is rejected.
        }
      }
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
      if (failed?.text === value && work.failed.get(id) === failed)
        work.failed.delete(id)
      if (work.latest.get(id) === edit) {
        work.latest.delete(id)
        setValue('')
      }
      if (mounted.current) onAccepted?.()
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : 'Unable to send message.',
      )
    } finally {
      busy.current = false
      setPending(false)
      finish()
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
    error:
      error ||
      (id && work.failed.has(id) ? draftSaveError : '') ||
      (home ? historyError : ''),
    readOnly: observer || pending || restoring,
  }
}
