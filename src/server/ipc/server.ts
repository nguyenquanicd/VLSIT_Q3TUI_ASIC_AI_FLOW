import { isDeepStrictEqual } from 'node:util'
import type {
  ArtifactFile,
  ArtifactRevision,
  OutputView,
} from '../../api/artifacts'
import type { Page } from '../../api/common'
import { ApiError, type ApiErrorCode } from '../../api/error'
import type { ProblemCounts, ProblemDetails } from '../../api/problems'
import type {
  ClientInfo,
  EndSessionRequest,
  ProjectInfo,
  ProjectSession,
} from '../../api/project'
import type {
  ChangedArea,
  ClientEvent,
  ProjectSnapshot,
  ProjectUpdate,
} from '../../api/sync'
import { createOperations } from '../application/operations'
import type { Agent } from '../assistant/agent'
import { ownsSlot } from '../engine/scheduler'
import type { ProjectState } from '../persistence/project-state'
import type { StepWebTransportDependencies } from '../runtime/models/step-web-effects'
import type { ModelSend } from '../runtime/models/types'
import { summary } from '../runtime/usage'

interface Client {
  info: ClientInfo
  stream: ReadableStreamDefaultController<Uint8Array>
  lifetime: AbortController
}

// These requests do not need the project command queue. STEP edits commit
// synchronously after rechecking attachment, execution and their preconditions.
const independentRequests = new Set([
  'GET /connections/list',
  'GET /connections/listModels',
  'GET /assistant/cachedModels',
  'GET /assistant/getReasoning',
  'GET /execution/getStepModel',
  'GET /execution/getStepModelVariants',
  'POST /execution/setStepModel',
  'GET /execution/getStepWebAccess',
  'POST /execution/decideStepWebAccess',
])

const statuses: Record<ApiErrorCode, number> = {
  VALIDATION_ERROR: 400,
  NOT_FOUND: 404,
  PERMISSION_DENIED: 403,
  CONFLICT: 409,
  BLOCKED: 409,
  UNAVAILABLE: 503,
  INTERNAL_ERROR: 500,
}

function failure(status: number, code: ApiErrorCode, message: string) {
  return Response.json({ code, message }, { status })
}

function isEndRequest(body: unknown): body is EndSessionRequest {
  return (
    typeof body === 'object' &&
    body !== null &&
    'sessionId' in body &&
    typeof body.sessionId === 'string' &&
    !!body.sessionId.trim() &&
    (!('pauseExecutionId' in body) ||
      (typeof body.pauseExecutionId === 'string' &&
        !!body.pauseExecutionId.trim())) &&
    Object.keys(body).every(
      (key) => key === 'sessionId' || key === 'pauseExecutionId',
    )
  )
}

function pendingApprovals(
  state: ProjectState,
  execution: ProjectSnapshot['execution'],
) {
  const pending: ProjectSnapshot['pendingApprovals'] = []
  if (!execution || !ownsSlot(execution.execution.status)) return pending
  for (const step of Object.values(execution.steps)) {
    if (step.status !== 'waiting' || !step.currentRunId) continue
    try {
      const { result, flow, approvable } = state.results.get(step.currentRunId)
      if (!approvable || result.approval || result.repairStarted) continue
      const { ref, stepId, gate, canApprove } = result
      pending.push({ ref, stepId, gate, canApprove, flow })
    } catch (error) {
      // A tool can be waiting for retry before the step has a result.
      if (!(error instanceof ApiError && error.code === 'NOT_FOUND'))
        throw error
    }
  }
  return pending
}

function snapshot(
  project: ProjectInfo,
  session: ProjectSession,
  info: ClientInfo,
  selectedFlow: ProjectSnapshot['selectedFlow'],
  state: ProjectState,
  execution: ProjectSnapshot['execution'],
  revision: number,
  problems: ProblemCounts,
  tools: ProjectSnapshot['tools'],
): ProjectSnapshot {
  return {
    revision,
    project,
    session,
    access: info.access,
    selectedFlow,
    hasExecutionHistory: !!execution,
    execution,
    pendingTickets: state.tickets
      .all()
      .map(({ ticket }) => ticket)
      .filter(
        (ticket) =>
          ticket.status !== 'done' &&
          (ticket.blocking || ticket.needsUserReply),
      )
      .map(
        ({
          id,
          title,
          flow,
          executionId,
          status,
          blocking,
          needsUserReply,
        }) => ({
          id,
          title,
          flow,
          executionId,
          status,
          blocking,
          needsUserReply,
        }),
      ),
    pendingApprovals: pendingApprovals(state, execution),
    tools,
    assistantSessionId: state.assistant.session().id,
    usage: summary(state),
    problems,
  }
}

// Strip local editing capabilities without touching the stored revision or table data.
function observerArtifact(route: string, value: unknown) {
  const file = ({ path, size, binary }: ArtifactFile) => ({
    path,
    size,
    binary,
  })
  const revision = (item: ArtifactRevision) => ({
    ...item,
    files: item.files.map(file),
  })
  if (route === 'GET /artifacts/getRevision')
    return revision(value as ArtifactRevision)
  if (route === 'GET /artifacts/listRevisions') {
    const page = value as Page<ArtifactRevision>
    return { ...page, items: page.items.map(revision) }
  }
  if (route === 'GET /artifacts/getOutputView') {
    const view = value as OutputView
    if (view.kind === 'document') return { ...view, file: file(view.file) }
    if (view.kind === 'files')
      return {
        ...view,
        files: { ...view.files, items: view.files.items.map(file) },
      }
  }
  return value
}

function frame(data: unknown) {
  return new TextEncoder().encode(`data: ${JSON.stringify(data)}\n\n`)
}

export function serveProject(
  socket: string,
  project: ProjectInfo,
  state: ProjectState,
  onIdle: () => void,
  idleMs = 15000,
  send?: ModelSend,
  agent?: Agent,
  /** Trusted in-process transport supplied by the Linux daemon or offline fixtures. */
  stepWebTransport?: StepWebTransportDependencies,
) {
  const clients = new Map<string, Client>()
  let active: ReturnType<typeof createOperations> | undefined
  function operations() {
    const owner = session
    active ??= createOperations(
      project.path,
      state,
      (areas) => {
        if (owner && owner === session)
          publish(
            areas ?? ['execution', 'review', 'artifacts', 'tickets', 'project'],
          )
      },
      (callId) => {
        if (owner && owner === session) publish(['tools', 'execution'], callId)
      },
      send,
      (event) => {
        // An old turn may finish while its project session is shutting down.
        if (owner && owner === session) {
          broadcast({ ...event, revision: state.advanceEvent() })
          if (event.type !== 'assistant.delta') scheduleProblems()
        }
      },
      agent,
      stepWebTransport,
    )
    return active
  }
  let queue = Promise.resolve()

  let busy = 0
  let stopping = false
  const stoppingSignal = new AbortController()
  const independent = new Set<Promise<Response>>()
  function serialize<T>(run: () => Promise<T>) {
    busy++
    const result = queue.then(run)
    // A failed request must not block subsequent operations.
    const done = () => {
      busy--
    }
    queue = result.then(done, done)
    return result
  }

  let session: ProjectSession | null = state.session
  let idle: ReturnType<typeof setTimeout>
  let polling = false
  // Serialize external saves with client writes and End Session. Never queue a
  // backlog of polls behind a long-running command.
  function pollSharedFiles() {
    if (polling || stopping || !active) return
    const owner = active
    polling = true
    void serialize(async () => {
      if (!stopping && active === owner) await owner.refreshSharedFiles()
    })
      .catch(() => {
        // Retry transient filesystem or session failures on the next tick.
      })
      .finally(() => {
        polling = false
      })
  }

  let known: Map<string, ProblemDetails> | undefined
  let refresh: ReturnType<typeof setTimeout> | undefined

  function cancelRefresh() {
    clearTimeout(refresh)
    refresh = undefined
  }

  function scheduleProblems() {
    if (refresh || !clients.size || stopping) return
    const owner = session
    refresh = setTimeout(() => {
      void serialize(async () => {
        if (owner !== session || !refresh) return
        cancelRefresh()
        if (!clients.size || stopping || !active) return
        applyProblems(await active.refreshProblems())
      }).catch(() => {
        // Keep the last successful baseline. A snapshot retries and surfaces errors.
      })
    }, 50)
  }

  function applyProblems(details: ProblemDetails[]) {
    const next = new Map(details.map((p) => [p.id, p]))
    const counts = { errors: 0, warnings: 0 }
    for (const { severity } of next.values()) {
      if (severity === 'error') counts.errors++
      if (severity === 'warning') counts.warnings++
    }
    // The first snapshot establishes a baseline without inventing change events.
    if (!known) {
      known = next
      return counts
    }
    for (const [id, item] of next) {
      if (isDeepStrictEqual(known.get(id), item)) continue
      const { actions: _, ...problem } = item
      broadcast({
        type: 'problems.updated',
        problem,
        counts,
        revision: state.advanceEvent(),
      })
    }
    for (const id of known.keys()) {
      if (!next.has(id))
        broadcast({
          type: 'problems.cleared',
          id,
          counts,
          revision: state.advanceEvent(),
        })
    }
    known = next
    return counts
  }

  function publish(areas: ChangedArea[], callId?: string, draft = false) {
    if (areas.includes('execution') && !areas.includes('usage'))
      areas = [...areas, 'usage']
    const revision = state.advanceEvent()
    const event: ProjectUpdate = callId
      ? { type: 'tools.log_available', revision, toolCallId: callId }
      : { type: 'project.changed', revision, areas }
    broadcast(event)
    if (!callId && !draft && areas.some((area) => area !== 'usage'))
      scheduleProblems()
  }
  function broadcast(event: ProjectUpdate) {
    sendFrame(frame(event))
  }
  function sendFrame(data: Uint8Array) {
    for (const [key, peer] of clients) {
      try {
        peer.stream.enqueue(data)
      } catch {
        detach(key)
      }
    }
  }
  function idleCheck() {
    if (clients.size || stopping) return
    if (busy || independent.size || active?.background())
      idle = setTimeout(idleCheck, idleMs)
    else onIdle()
  }
  function detach(token: string, event?: ClientEvent) {
    const client = clients.get(token)
    if (!client) return
    clients.delete(token)
    client.lifetime.abort()
    if (!clients.size && !stopping) idle = setTimeout(idleCheck, idleMs)
    try {
      if (event) client.stream.enqueue(frame(event))
      client.stream.close()
    } catch {
      // Cancellation may have closed this stream before the abort notification.
    }
  }

  function connect(request: Request) {
    const expected = request.headers.get('x-q3-session')
    if (expected !== null && expected !== session?.id)
      return failure(409, 'CONFLICT', 'Session changed')
    session ??= state.startSession()
    operations()
    const managing = Array.from(clients.values()).some(
      (c) => c.info.access === 'manager',
    )
    const info: ClientInfo = {
      id: crypto.randomUUID(),
      access: managing ? 'read_only' : 'manager',
    }
    const token = crypto.randomUUID()
    const body = new ReadableStream<Uint8Array>({
      start(stream) {
        stream.enqueue(frame({ info, project, session, token }))
        clearTimeout(idle)
        clients.set(token, { info, stream, lifetime: new AbortController() })
        request.signal.addEventListener('abort', () => detach(token), {
          once: true,
        })
        if (request.signal.aborted) detach(token)
      },
      cancel() {
        detach(token)
      },
    })
    return new Response(body, {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-store',
      },
    })
  }

  const server = Bun.serve({
    unix: socket,
    async fetch(request, server) {
      const { pathname } = new URL(request.url)
      const route = `${request.method} ${pathname}`
      if (route === 'GET /health') return Response.json(project)
      if (route === 'GET /events') {
        server.timeout(request, 0)
        return connect(request)
      }

      const token =
        /^Bearer (\S+)$/i.exec(
          request.headers.get('authorization') ?? '',
        )?.[1] ?? ''
      const client = clients.get(token)
      if (!client || !session)
        return failure(401, 'PERMISSION_DENIED', 'Client disconnected')
      if (route === 'POST /close') {
        detach(token)
        return new Response(null, { status: 204 })
      }
      const results =
        pathname.startsWith('/artifacts/') || pathname.startsWith('/review/')
      const tickets = pathname.startsWith('/tickets/')
      const accounting = pathname.startsWith('/usage/')
      // Repair previews reserve authority-sensitive plans. Draft patches are private.
      if (
        (results ||
          tickets ||
          accounting ||
          route === 'POST /connections/retryRequest') &&
        client.info.access !== 'manager' &&
        (request.method !== 'GET' ||
          route === 'GET /artifacts/listManualEdits' ||
          route === 'GET /review/previewRepair')
      )
        return failure(
          403,
          'PERMISSION_DENIED',
          'This operation requires manager access.',
        )
      const stillAttached = () => clients.has(token)
      if (independentRequests.has(route)) {
        const owner = session
        const attached = () => !stopping && owner === session && stillAttached()
        if (!attached())
          return failure(401, 'PERMISSION_DENIED', 'Client disconnected')
        const signal = AbortSignal.any([
          request.signal,
          client.lifetime.signal,
          stoppingSignal.signal,
        ])
        const pending = operations()
          .dispatch(request, client.info.access, attached, undefined, signal)
          .then(({ value, changed }) => {
            if (changed?.length && owner === session) publish(changed)
            if (!attached())
              return failure(401, 'PERMISSION_DENIED', 'Client disconnected')
            signal.throwIfAborted()
            return value === undefined
              ? new Response(null, { status: 204 })
              : Response.json(value)
          })
        independent.add(pending)
        try {
          return await pending
        } finally {
          independent.delete(pending)
        }
      }
      return serialize(async () => {
        if (!stillAttached() || !session)
          return failure(401, 'PERMISSION_DENIED', 'Client disconnected')
        if (route === 'GET /snapshot') {
          await operations().engine.checkStale()
          cancelRefresh()
          const start = state.eventRevision
          const selected = await operations().selected()
          const details = await operations().refreshProblems()
          // Leave concurrent changes above the snapshot watermark for client replay.
          const concurrent = start !== state.eventRevision
          const counts = applyProblems(details)
          if (!stillAttached())
            return failure(401, 'PERMISSION_DENIED', 'Client disconnected')
          return Response.json(
            snapshot(
              project,
              session,
              client.info,
              selected,
              state,
              operations().executionState(),
              concurrent ? start : state.eventRevision,
              counts,
              operations()
                .visibleTools()
                .map((c) => ({
                  ...c,
                  flow: state.executions.get(c.executionId).flow.key,
                })),
            ),
          )
        }
        if (
          results ||
          tickets ||
          accounting ||
          route === 'GET /problems/list' ||
          route === 'GET /problems/get' ||
          pathname.startsWith('/workspace/') ||
          pathname.startsWith('/assistant/') ||
          pathname.startsWith('/tools/') ||
          pathname.startsWith('/execution/') ||
          pathname.startsWith('/workflow/') ||
          pathname.startsWith('/connections/') ||
          pathname.startsWith('/settings/')
        ) {
          const { value, changed } = await operations().dispatch(
            request,
            client.info.access,
            stillAttached,
          )
          if (changed?.length) {
            if (changed.includes('settings') || changed.includes('workflow'))
              await operations().engine.checkStale()
            publish(changed, undefined, route === 'POST /assistant/saveDraft')
          }
          return value === undefined
            ? new Response(null, { status: 204 })
            : Response.json(
                results && client.info.access === 'read_only'
                  ? observerArtifact(route, value)
                  : value,
              )
        }
        if (route !== 'POST /end-session')
          return failure(404, 'NOT_FOUND', 'Unknown operation')
        if (client.info.access !== 'manager')
          return failure(
            403,
            'PERMISSION_DENIED',
            'Only the manager can end a session',
          )

        const body: unknown = await request.json().catch(() => null)
        if (!isEndRequest(body))
          return failure(400, 'VALIDATION_ERROR', 'Invalid End Session request')
        // The stream can disappear while the command body is arriving.
        if (!stillAttached())
          return failure(401, 'PERMISSION_DENIED', 'Client disconnected')
        if (body.sessionId !== session.id)
          return failure(409, 'CONFLICT', 'Session changed')
        const current = state.executions.latest()?.state.execution
        const expected =
          current && ownsSlot(current.status) ? current.id : undefined
        if (body.pauseExecutionId !== expected)
          return failure(409, 'CONFLICT', 'Execution changed')
        if (expected) await operations().engine.pause(expected)

        state.endSession(session.id)
        const event: ClientEvent = {
          type: 'session.ended',
          sessionId: session.id,
          revision: state.eventRevision,
        }
        cancelRefresh()
        known = undefined
        session = null
        const ended = active
        active = undefined
        for (const key of clients.keys()) detach(key, event)
        await Promise.allSettled(independent)
        await ended?.close().catch(() => {})
        return new Response(null, { status: 204 })
      })
    },
    error(error) {
      if (error instanceof ApiError) {
        const { code, message, details } = error
        return Response.json(
          { code, message, details },
          { status: statuses[code] },
        )
      }
      return failure(500, 'INTERNAL_ERROR', 'Project request failed')
    },
  })
  idle = setTimeout(idleCheck, idleMs)
  // Keep quiet SSE streams alive without publishing a revision or client event.
  const heartbeat = new TextEncoder().encode(': keep-alive\n\n')
  const keepAlive = setInterval(() => sendFrame(heartbeat), 4000)
  const sharedFiles = setInterval(pollSharedFiles, 500)
  return {
    async stop(force?: boolean) {
      clearInterval(keepAlive)
      clearInterval(sharedFiles)
      clearTimeout(idle)
      stopping = true
      stoppingSignal.abort()
      cancelRefresh()
      if (force) for (const key of clients.keys()) detach(key)
      await server.stop(force)
      await queue
      await Promise.allSettled(independent)
      clearTimeout(idle)
      await active?.close()
    },
  }
}
