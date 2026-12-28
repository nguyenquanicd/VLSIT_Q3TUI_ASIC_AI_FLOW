import { useEffect, useLayoutEffect, useReducer, useRef, useState } from 'react'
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
import { useAssistantSubmissionScope } from './assistant-submission-scope'
import type { ModelPickerTarget } from './use-model-catalog'
import { useReasoning } from './use-reasoning'

type DraftEdit = { text: string }
const draftSaveError = 'Could not save draft. Edit the prompt to save it again.'

function createDraftWork() {
  return {
    saves: Promise.resolve(),
    saving: 0,
    latest: new Map<string, DraftEdit>(),
    failed: new Map<string, DraftEdit>(),
    submitting: new Set<Promise<void>>(),
    reserved: new Set<string>(),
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
  snapshot: ProjectSnapshot | undefined,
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
      if (snapshot?.execution)
        return {
          workbench: 'execution',
          executionId: snapshot.execution.execution.id,
          ...(run?.executionId === snapshot.execution.execution.id
            ? { stepRunId: run.id, revision: run.revision }
            : {}),
        }
  }
  // Before the first execution the session still has only project and flow context.
  return { workbench: 'home', flow: snapshot?.selectedFlow?.flow.key }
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
  const { reserve, displayedSnapshot } = useAssistantSubmissionScope()
  const [value, setValue] = useState('')
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  const [savingModel, setSavingModel] = useState(false)
  const [savingReasoning, setSavingReasoning] = useState(false)
  type BoundSession = { client: ProjectClient; session: AssistantSession }
  const [resolvedSession, setResolvedSession] = useState<BoundSession>()
  const session =
    resolvedSession?.client === client ? resolvedSession.session : undefined
  const [restoredDraft, setRestoredDraft] = useState<{
    client: ProjectClient
    id: string
  }>()
  type Picker = {
    id: string
    authorized: () => boolean
    target: ModelPickerTarget
  }
  const pickerRef = useRef<Picker>(null)
  const [picker, setPicker] = useState<Picker | null>(null)
  const [selection, setSelection] = useState<BoundSession>()
  const selected = selection?.client === client ? selection.session : undefined
  const restoring =
    !session ||
    restoredDraft?.id !== session.id ||
    restoredDraft.client !== client
  const busy = useRef(false)
  const owner = useRef<ProjectClient>(null)
  const displayed = useRef<string>(undefined)
  const id = session?.id
  const ownsClient = () => owner.current === client
  const ownsSession = () => ownsClient() && displayed.current === id
  const work = draftWork(client)
  const observer = client.info.access === 'read_only'
  const [messages, setMessages] = useState<AssistantMessage[]>([])
  const [historyError, setHistoryError] = useState('')
  const active = messages.find((m) => m.state.status === 'running')
  const [reasoningRevision, refreshReasoning] = useReducer(
    (n: number) => n + 1,
    0,
  )
  const reasoning = useReasoning(
    client,
    session,
    reasoningRevision,
    changeReasoning,
  )
  function setModelOpen(
    open: boolean,
    target: ModelPickerTarget = { kind: 'all' },
  ) {
    if (!open) {
      pickerRef.current = null
      setPicker(null)
      return
    }
    if (!id || observer || restoring || busy.current || work.reserved.has(id))
      return
    const authorized = reserve(client)
    if (!authorized || !ownsSession()) return
    const opened = { id, authorized, target }
    pickerRef.current = opened
    setPicker(opened)
  }
  useEffect(() => {
    type Delta = Extract<
      AssistantEvent,
      { type: 'assistant.delta' | 'assistant.operation' }
    >
    let disposed = false
    let generation = 0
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
      const request = ++generation
      const current = () => !disposed && request === generation
      loading = []
      try {
        const session = initial ?? (await client.assistant.getSession())
        if (!current()) return
        if (checkSessionOnly && sessionId === session.id && !loading.length) {
          setResolvedSession({ client, session })
          return
        }
        const next: AssistantMessage[] = []
        let cursor: string | undefined
        do {
          const page = await client.assistant.listMessages(session.id, {
            cursor,
          })
          if (!current()) return
          next.push(...page.items)
          cursor = page.nextCursor
        } while (cursor)
        setResolvedSession({ client, session })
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
        if (current()) setHistoryError('Unable to load conversation.')
      } finally {
        if (current()) {
          loading = undefined
          if (reload) {
            reload = false
            void refresh()
          }
        }
      }
    }
    const unsubscribe = client.subscribe((event) => {
      if (event.type === 'connection.changed' && event.state === 'connected') {
        // A read from the previous connection can still be pending.
        loading = undefined
        reload = false
        void refresh()
      } else if (event.type === 'assistant.updated') {
        if (!sessionId || sessionId === event.turn.sessionId) void refresh()
      } else if (
        event.type === 'project.changed' &&
        (event.areas.includes('assistant') ||
          event.areas.includes('assistant_selection'))
      ) {
        // Draft writes invalidate the Assistant area without changing history.
        void refresh(
          home || work.saving > 0 || !event.areas.includes('assistant'),
        )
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
  useLayoutEffect(() => {
    owner.current = client
    pickerRef.current = null
    setPicker(null)
    busy.current = false
    setPending(false)
    setSavingModel(false)
    setSavingReasoning(false)
    setError('')
    setHistoryError('')
    const stop = client.subscribe((event) => {
      if (
        event.type === 'connection.changed' ||
        event.type === 'session.ended'
      ) {
        pickerRef.current = null
        setPicker(null)
      }
    })
    return () => {
      owner.current = null
      stop()
    }
  }, [client])
  useLayoutEffect(() => {
    displayed.current = id
    return () => {
      displayed.current = undefined
    }
  }, [id])
  useLayoutEffect(() => {
    if (!id) return
    let generation = 0
    let restored = false
    let pending: AbortController | undefined
    setRestoredDraft(undefined)
    setError('')
    setValue('')
    pickerRef.current = null
    setPicker(null)
    async function restore(sessionId: string, reconnect = false) {
      const request = ++generation
      pending?.abort()
      const controller = new AbortController()
      pending = controller
      const { signal } = controller
      const current = () => request === generation && !signal.aborted
      try {
        await Promise.all(work.submitting)
        await work.saves
        if (!current()) return
        const failed = work.failed.get(sessionId)
        const text =
          failed?.text ?? (await client.assistant.getDraft({ signal }))
        if (!current()) return
        // A reconnect can restore a different active session while this
        // prompt still displays the prior session. getDraft is active-only.
        if (reconnect && !failed) {
          const active = await client.assistant.getSession({ signal })
          if (!current() || active.id !== sessionId) return
        }
        restored = true
        setValue(text)
        setRestoredDraft({ client, id: sessionId })
        setError(failed ? draftSaveError : '')
      } catch {
        if (current()) setError('Unable to restore the conversation draft.')
      }
    }
    const stop = client.subscribe((event) => {
      if (
        !restored &&
        event.type === 'connection.changed' &&
        event.state === 'connected'
      )
        void restore(id, true)
    })
    void restore(id)
    return () => {
      generation++
      pending?.abort()
      stop()
    }
  }, [client, id, work])
  function onChange(text: string) {
    if (
      observer ||
      busy.current ||
      pending ||
      !id ||
      work.reserved.has(id) ||
      restoring ||
      !ownsSession()
    )
      return
    const edit = { text }
    work.latest.set(id, edit)
    setValue(text)
    setError(work.failed.has(id) ? draftSaveError : '')
    work.saving++
    work.saves = work.saves
      .then(async () => {
        await client.assistant.saveDraft(text, id)
        work.failed.delete(id)
        if (ownsSession())
          setError((error) => (error === draftSaveError ? '' : error))
      })
      .catch(() => {
        work.failed.set(id, edit)
        if (ownsSession()) setError(draftSaveError)
      })
      .finally(() => {
        work.saving--
      })
  }
  async function changeSession(next?: string, command = false) {
    if (
      observer ||
      busy.current ||
      !id ||
      work.reserved.has(id) ||
      restoring ||
      next === id ||
      !ownsSession()
    )
      return
    const authorized = reserve(client)
    if (!authorized) return
    const edit = work.latest.get(id)
    const current = () => authorized() && ownsSession()
    work.reserved.add(id)
    const finish = submitting(work)
    busy.current = true
    setPending(true)
    setError('')
    try {
      await work.saves
      if (!current() || (await client.assistant.getSession()).id !== id) return
      if (!current()) return
      // A failed autosave must not discard the editor when switching.
      if (work.failed.has(id)) {
        try {
          await client.assistant.saveDraft(value, id)
          work.failed.delete(id)
        } catch (cause) {
          work.failed.set(id, { text: value })
          throw cause
        }
        if (!current() || (await client.assistant.getSession()).id !== id)
          return
      }
      if (!current()) return
      let clearCommand = false
      if (command) {
        clearCommand = (await client.assistant.getDraft()) === value
        if (!current() || (await client.assistant.getSession()).id !== id)
          return
        if (!current()) return
      }
      const selected = next
        ? await client.assistant.switchSession(next)
        : await client.assistant.newSession()
      if (!authorized() || selected.id === id) return
      if (ownsSession()) {
        setMessages([])
        const bound = { client, session: selected }
        setResolvedSession(bound)
        setSelection(bound)
      }
      // A failed/uncertain create leaves the command intact. Once creation is
      // confirmed, only the matching old command may be cleaned up.
      if (clearCommand && work.latest.get(id) === edit && authorized()) {
        try {
          await client.assistant.saveDraft('', id)
          if (work.latest.get(id) === edit) work.latest.delete(id)
        } catch {
          // The old draft stays recoverable; the new session already exists.
        }
      }
    } catch (cause) {
      if (!current()) return
      setError(
        cause instanceof Error
          ? cause.message
          : 'Could not switch conversation.',
      )
    } finally {
      work.reserved.delete(id)
      if (ownsClient()) {
        busy.current = false
        setPending(false)
      }
      finish()
    }
  }
  async function selectModel(model: string | null) {
    const opened = pickerRef.current
    if (
      observer ||
      busy.current ||
      !id ||
      !opened ||
      opened !== picker ||
      opened.id !== id ||
      opened.target.kind === 'connections' ||
      (opened.target.kind === 'connection' &&
        !model?.startsWith(`${opened.target.connection.id}/`)) ||
      work.reserved.has(id) ||
      restoring ||
      !ownsSession() ||
      !opened.authorized()
    )
      return
    const current = () => opened.authorized() && ownsSession()
    work.reserved.add(id)
    const finish = submitting(work)
    busy.current = true
    setSavingModel(true)
    setPending(true)
    setError('')
    try {
      const active = await client.assistant.getSession()
      if (!current() || pickerRef.current !== opened) return
      setModelOpen(false)
      if (active.id !== id) return
      const selected = await client.assistant.setModel(model)
      if (current() && selected.id === id) {
        setResolvedSession({ client, session: selected })
        if (selected.modelOverride === session?.modelOverride)
          refreshReasoning()
      }
    } catch (cause) {
      if (!current()) return
      setError(
        cause instanceof Error ? cause.message : 'Could not change model.',
      )
    } finally {
      work.reserved.delete(id)
      if (ownsClient()) {
        busy.current = false
        setSavingModel(false)
        setPending(false)
      }
      finish()
    }
  }
  async function changeReasoning(
    request: Parameters<ProjectClient['assistant']['setReasoning']>[0],
    hasChoice: () => boolean,
  ) {
    if (
      !id ||
      request.sessionId !== id ||
      observer ||
      busy.current ||
      restoring ||
      work.reserved.has(id) ||
      !ownsSession()
    )
      return false
    const authorized = reserve(client)
    if (!authorized) return false
    const current = () => authorized() && ownsSession() && hasChoice()
    work.reserved.add(id)
    const finish = submitting(work)
    busy.current = true
    setSavingReasoning(true)
    setPending(true)
    setError('')
    try {
      const active = await client.assistant.getSession()
      if (
        !current() ||
        active.id !== id ||
        active.modelOverride !== session?.modelOverride
      )
        return false
      await client.assistant.setReasoning(request)
      if (!authorized() || !ownsSession()) return false
      // A capability refresh may have read before the write committed.
      if (!hasChoice()) refreshReasoning()
      return true
    } catch (cause) {
      if (current())
        setError(
          cause instanceof Error
            ? cause.message
            : 'Could not change reasoning.',
        )
      return false
    } finally {
      work.reserved.delete(id)
      if (ownsClient()) {
        busy.current = false
        setSavingReasoning(false)
        setPending(false)
      }
      finish()
    }
  }
  async function recover(request: HeldModelRequest) {
    if (
      observer ||
      busy.current ||
      restoring ||
      !ownsSession() ||
      request.action === 'wait'
    )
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
      if (!ownsSession()) return
      setError(
        cause instanceof Error ? cause.message : 'Could not retry request.',
      )
    } finally {
      if (ownsClient()) {
        busy.current = false
        setPending(false)
      }
    }
  }
  async function onStop() {
    if (
      !active ||
      observer ||
      busy.current ||
      pending ||
      restoring ||
      !ownsSession()
    )
      return
    busy.current = true
    setPending(true)
    setError('')
    try {
      await client.assistant.stop(active.turnId)
    } catch (cause) {
      if (!ownsSession()) return
      setError(
        cause instanceof Error ? cause.message : 'Unable to stop Assistant.',
      )
    } finally {
      if (ownsClient()) {
        busy.current = false
        setPending(false)
      }
    }
  }
  async function onSend(delivery: 'steer' | 'queue' = 'steer') {
    if (
      observer ||
      pending ||
      busy.current ||
      !value.trim() ||
      !id ||
      work.reserved.has(id) ||
      restoring ||
      !ownsSession()
    )
      return
    if (value.trim() === '/new') return changeSession(undefined, true)
    if (value.trim() === '/model') {
      onChange('')
      setModelOpen(true)
      return
    }
    const authorized = reserve(client)
    if (!authorized) return
    const sessionId = client.project.session.id
    const message = value
    const displayed = displayedSnapshot(client)
    if (!context && !displayed) {
      setError(
        'Workbench context is unavailable. Review the view and send again.',
      )
      return
    }
    const binding = structuredClone(
      context ?? assistantContext(pathname, displayed, run),
    )
    work.reserved.add(id)
    const finish = submitting(work)
    const edit = work.latest.get(id)
    busy.current = true
    setPending(true)
    setError('')
    try {
      // Observe a rejected snapshot immediately, even while autosave is held.
      const before = client.getSnapshot().then(
        (snapshot) => ({ snapshot }),
        (error: unknown) => ({ error }),
      )
      await work.saves
      if (!authorized()) return
      const observed = await before
      if (!authorized()) return
      if ('error' in observed) throw observed.error
      const { snapshot } = observed
      if (snapshot.session.id !== sessionId || snapshot.access !== 'manager')
        return
      if ((await client.assistant.getSession()).id !== id || !authorized())
        return
      const failed = work.failed.get(id)
      if (failed && failed.text === message && work.latest.get(id) === edit) {
        try {
          // Let the server clear the matching durable draft on acceptance.
          await client.assistant.saveDraft(message, id)
          if (work.failed.get(id) === failed) work.failed.delete(id)
        } catch {
          // The unsaved text remains recoverable if submission is rejected.
        }
        if (!authorized()) return
        if ((await client.assistant.getSession()).id !== id || !authorized())
          return
      }
      const turn = await client.assistant.send({
        sessionId: id,
        message,
        delivery,
        context: binding,
      })
      if (turn.state.status === 'failed' || turn.state.status === 'rejected') {
        if (authorized() && ownsSession()) setError(turn.state.reason)
        return
      }
      if (failed?.text === message && work.failed.get(id) === failed)
        work.failed.delete(id)
      if (work.latest.get(id) === edit) {
        work.latest.delete(id)
        if (authorized() && ownsSession()) setValue('')
      }
      if (authorized() && ownsSession()) onAccepted?.()
    } catch (cause) {
      if (!authorized() || !ownsSession()) return
      setError(
        cause instanceof Error ? cause.message : 'Unable to send message.',
      )
    } finally {
      work.reserved.delete(id)
      if (ownsClient()) {
        busy.current = false
        setPending(false)
      }
      finish()
    }
  }
  return {
    home,
    session,
    changeSession,
    modelTarget:
      id && picker?.id === id && picker.authorized()
        ? picker.target
        : undefined,
    setModelOpen,
    selectModel,
    modelDisabled: observer || restoring || (pending && !savingModel),
    refreshReasoning,
    reasoning,
    reasoningDisabled: observer || restoring || (pending && !savingReasoning),
    recover,
    messages: session ? messages : [],
    historyError,
    running: !!session && Boolean(active),
    onStop,
    value: restoring ? '' : value,
    onChange,
    onSend,
    error:
      error ||
      (id && work.failed.has(id) ? draftSaveError : '') ||
      (home ? historyError : ''),
    readOnly: observer || pending || restoring,
  }
}
