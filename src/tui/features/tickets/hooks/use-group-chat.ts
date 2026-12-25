import { useLayoutEffect, useMemo, useState } from 'react'
import { sameFlow } from '@tui/features/execution/utils/flow-tree'
import { useProject } from '@tui/features/project/lib/client'
import type { FlowKey } from '../../../../api/common'
import type {
  MentionCandidate,
  Message,
  Question,
  Ticket,
  TicketResolution,
  TicketSummary,
} from '../../../../api/tickets'
import { canAnswer, collect, sameDecision } from '../utils/ticket'

interface Conversation {
  flow?: FlowKey
  tickets: TicketSummary[]
  participants?: MentionCandidate[]
  questions?: Question[]
  resolution?: TicketResolution | null
  ticket?: Ticket
  messages: Message[]
}

function interventionKey({ ticket, questions, messages }: Conversation) {
  const escalation = ticket?.escalation
  if (!ticket || ticket.status === 'done' || !escalation?.actions?.length)
    return
  const question = questions?.find((q) => q.id === escalation.questionId)
  if (
    !question ||
    !canAnswer(question) ||
    question.ticketId !== ticket.id ||
    !ticket.openQuestions.includes(question.id) ||
    !messages.some(
      (message) =>
        message.id === question.messageId && message.questionId === question.id,
    )
  )
    return
  const { stepRunId, workId, revision } = question.context
  return JSON.stringify([
    ticket.id,
    ticket.context.stepRunId,
    ticket.context.workId,
    ticket.context.revision,
    question.id,
    question.messageId,
    stepRunId,
    workId,
    revision,
    [...escalation.actions].sort(),
  ])
}

export function useGroupChat(initial?: string) {
  const client = useProject()
  // Async handlers capture a flow scope and a selection generation. Comparing
  // IDs alone would let a preflight survive A → B → A.
  const owner = useMemo(
    () => ({
      client,
      active: false,
      known: false,
      scope: {},
      flow: undefined as FlowKey | undefined,
      id: initial,
      selection: 0,
      sessionId: client.project.session.id,
      connected: client.connectionState === 'connected',
      ended: false,
      connectionRevision: 0,
      intervention: undefined as string | undefined,
      interventionRevision: 0,
      resolutionTicket: undefined as Ticket | undefined,
    }),
    [client, initial],
  )
  const [selection, setSelection] = useState<{
    initial?: string
    id?: string
  }>()
  const id = selection && selection.initial === initial ? selection.id : initial
  const [needsReply, setNeedsReply] = useState(false)
  const [view, setView] = useState<{
    owner: typeof owner
    scope: object
    data?: Conversation
    error?: string
  }>()
  const currentView =
    view?.owner === owner && view.scope === owner.scope ? view : undefined
  const data = currentView?.data
  const error = currentView?.error ?? ''
  const [refresh, request] = useState(0)
  const reload = () => request((n) => n + 1)
  function select(next?: string) {
    if (!owner.active || owner.id === next) return
    owner.id = next
    owner.selection++
    setSelection({ initial, id: next })
  }
  // biome-ignore lint/correctness/useExhaustiveDependencies: The owner binds client and route; refresh is the explicit retry.
  useLayoutEffect(() => {
    const { client } = owner
    owner.active = true
    owner.id = id
    let controller: AbortController | undefined
    let again = false
    function updateIntervention(key?: string) {
      if (key === owner.intervention) return
      owner.intervention = key
      owner.interventionRevision++
    }
    async function load(supersede = false) {
      if (controller && !supersede) {
        again = true
        return
      }
      controller?.abort()
      const read = new AbortController()
      controller = read
      const { signal } = read
      const options = { signal }
      const current = () => !signal.aborted && controller === read
      const wanted = owner.id
      const selection = owner.selection
      try {
        const snapshot = await client.getSnapshot(options)
        if (!current() || selection !== owner.selection) return
        const flow = snapshot.selectedFlow?.flow.key
        if (
          !owner.known ||
          ((owner.flow || flow) && !sameFlow(owner.flow, flow))
        ) {
          const hadFlow = owner.known
          owner.known = true
          owner.flow = flow
          owner.scope = {}
          owner.resolutionTicket = undefined
          setView({ owner, scope: owner.scope })
          if (hadFlow && wanted !== undefined) {
            select(undefined)
            return
          }
        }
        const scope = owner.scope
        if (!flow) {
          select(undefined)
          setView({ owner, scope, data: { tickets: [], messages: [] } })
          return
        }
        const tickets = await collect(
          (cursor) =>
            client.tickets.listTickets({ flow, cursor, limit: 100 }, options),
          signal,
        )
        if (!current() || selection !== owner.selection) return
        if (wanted && !tickets.some((t) => t.id === wanted)) {
          owner.resolutionTicket = undefined
          setView({ owner, scope, data: { flow, tickets, messages: [] } })
          select(undefined)
          return
        }
        const [ticket, messages] = await Promise.all([
          wanted ? client.tickets.getTicket(wanted, options) : undefined,
          collect(
            (cursor) =>
              client.tickets.listMessages(
                wanted
                  ? { ticketId: wanted, cursor, limit: 200 }
                  : { flow, cursor, limit: 200 },
                options,
              ),
            signal,
          ),
        ])
        if (!current() || selection !== owner.selection) return
        if (ticket && (ticket.id !== wanted || !sameFlow(flow, ticket.flow)))
          throw Error('Flow or ticket changed')
        const [participants, resolution, questions] = ticket
          ? await Promise.all([
              client.tickets.listParticipants(ticket.id, options),
              client.tickets.getResolution(ticket.id, options),
              Promise.all(
                ticket.openQuestions.map((questionId) =>
                  client.tickets.getQuestion(questionId, options),
                ),
              ),
            ])
          : [undefined, undefined, undefined]
        if (!current() || selection !== owner.selection) return
        const data = {
          flow,
          tickets,
          ticket,
          messages,
          participants,
          questions,
          resolution,
        }
        updateIntervention(
          owner.connected && snapshot.access === 'manager'
            ? interventionKey(data)
            : undefined,
        )
        owner.resolutionTicket =
          owner.connected && snapshot.access === 'manager' ? ticket : undefined
        setView({ owner, scope, data })
      } catch {
        if (current() && selection === owner.selection) {
          updateIntervention()
          owner.resolutionTicket = undefined
          const scope = owner.scope
          setView((previous) => ({
            owner,
            scope,
            data:
              previous?.owner === owner && previous.scope === scope
                ? previous.data
                : undefined,
            error: 'Unable to refresh Group Chat.',
          }))
        }
      } finally {
        if (current()) {
          controller = undefined
          if (again) {
            again = false
            void load()
          }
        }
      }
    }
    const unsubscribe = client.subscribe((event) => {
      if (
        event.type === 'connection.changed' ||
        (event.type === 'session.ended' && event.sessionId === owner.sessionId)
      ) {
        if (event.type === 'session.ended') owner.ended = true
        owner.connected =
          !owner.ended &&
          event.type === 'connection.changed' &&
          event.state === 'connected'
        owner.connectionRevision++
        updateIntervention()
        owner.resolutionTicket = undefined
        controller?.abort()
        controller = undefined
        again = false
        setView((previous) =>
          previous?.owner === owner ? { ...previous } : previous,
        )
        if (owner.connected) void load(true)
      } else if (event.type === 'project.changed') {
        if (event.areas.includes('workflow') || event.areas.includes('project'))
          void load(true)
        else if (event.areas.includes('tickets')) void load()
      }
    })
    void load()
    return () => {
      owner.active = false
      controller?.abort()
      unsubscribe()
    }
  }, [owner, id, refresh])
  const tickets = data?.tickets ?? []
  const visible = data?.ticket?.id === id ? data : undefined
  const scope = currentView?.scope
  const selected = owner.selection
  const key = visible && interventionKey(visible)
  const connectionRevision = owner.connectionRevision
  const interventionRevision = owner.interventionRevision
  const ownsTicket = (ticketId: string) =>
    owner.active &&
    scope === owner.scope &&
    selected === owner.selection &&
    ticketId === owner.id &&
    ticketId === visible?.ticket?.id
  const ownsConnection = (ticketId: string) =>
    ownsTicket(ticketId) &&
    owner.connected &&
    connectionRevision === owner.connectionRevision &&
    client.project.session.id === owner.sessionId &&
    client.info.access === 'manager' &&
    client.connectionState === 'connected'
  function reserveIntervention(ticketId: string) {
    const sameConnection = () => ownsConnection(ticketId)
    const current = () =>
      !!key &&
      sameConnection() &&
      interventionRevision === owner.interventionRevision &&
      key === owner.intervention
    return current() ? { current, sameConnection } : undefined
  }
  function reserveResolution(ticketId: string) {
    const read = () =>
      ownsConnection(ticketId) && owner.resolutionTicket?.id === ticketId
        ? owner.resolutionTicket
        : undefined
    const ticket = read()
    // A reload publishes its ticket before the view renders. Requiring the same
    // object would silently drop a press in that gap.
    return visible?.ticket && sameDecision(visible.ticket, ticket)
      ? read
      : undefined
  }
  return {
    id,
    select: (next?: string) => {
      if (scope === owner.scope) select(next)
    },
    needsReply,
    setNeedsReply,
    flow: data?.flow,
    tickets,
    filtered: needsReply ? tickets.filter((t) => t.needsUserReply) : tickets,
    ticket: visible?.ticket,
    ownsTicket,
    reserveIntervention,
    interventionsReady: !!id && !!reserveIntervention(id),
    reserveResolution,
    resolutionReady: !!id && !!reserveResolution(id),
    messages: visible?.messages,
    questions: visible?.questions ?? [],
    participants: visible?.participants ?? [],
    resolution: visible?.resolution,
    loading: !visible && !error,
    error,
    reload,
    observer: client.info.access === 'read_only',
  }
}
