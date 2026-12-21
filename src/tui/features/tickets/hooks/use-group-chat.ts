import { useEffect, useState } from 'react'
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
import { collect } from '../utils/ticket'

interface Conversation {
  flow?: FlowKey
  tickets: TicketSummary[]
  participants?: MentionCandidate[]
  questions?: Question[]
  resolution?: TicketResolution | null
  ticket?: Ticket
  messages: Message[]
}

export function useGroupChat(initial?: string) {
  const client = useProject()
  const [id, select] = useState(initial)
  const [needsReply, setNeedsReply] = useState(false)
  const [data, setData] = useState<Conversation>()
  const [error, setError] = useState('')
  const [refresh, request] = useState(0)
  const reload = () => request((n) => n + 1)
  useEffect(() => {
    select(initial)
  }, [initial])
  // biome-ignore lint/correctness/useExhaustiveDependencies: Manual reload retries failed requests.
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    const options = { signal }
    let loading = false
    let again = false
    async function load() {
      if (loading) {
        again = true
        return
      }
      loading = true
      try {
        const snapshot = await client.getSnapshot(options)
        const flow = snapshot.selectedFlow?.flow.key
        if (signal.aborted) return
        if (!flow) {
          setData({ tickets: [], messages: [] })
          select(undefined)
          setError('')
          return
        }
        const tickets = await collect(
          (cursor) =>
            client.tickets.listTickets({ flow, cursor, limit: 100 }, options),
          signal,
        )
        if (signal.aborted) return
        if (id && !tickets.some((t) => t.id === id)) {
          setData({ flow, tickets, messages: [] })
          select(undefined)
          return
        }
        const [ticket, messages] = await Promise.all([
          id ? client.tickets.getTicket(id, options) : undefined,
          collect(
            (cursor) =>
              client.tickets.listMessages(
                id
                  ? { ticketId: id, cursor, limit: 200 }
                  : { flow, cursor, limit: 200 },
                options,
              ),
            signal,
          ),
        ])
        if (signal.aborted) return
        if (ticket && !sameFlow(flow, ticket.flow)) throw Error('Flow changed')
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
        if (signal.aborted) return
        setData({
          flow,
          tickets,
          ticket,
          messages,
          participants,
          questions,
          resolution,
        })
        setError('')
      } catch {
        if (!signal.aborted) setError('Unable to refresh Group Chat.')
      } finally {
        loading = false
        if (again && !signal.aborted) {
          again = false
          void load()
        }
      }
    }
    const unsubscribe = client.subscribe((event) => {
      if (
        (event.type === 'connection.changed' && event.state === 'connected') ||
        (event.type === 'project.changed' &&
          event.areas.some(
            (area) =>
              area === 'tickets' || area === 'project' || area === 'workflow',
          ))
      )
        void load()
    })
    void load()
    return () => {
      controller.abort()
      unsubscribe()
    }
  }, [client, id, refresh])
  const tickets = data?.tickets ?? []
  const visible = data?.ticket?.id === id ? data : undefined
  return {
    id,
    select,
    needsReply,
    setNeedsReply,
    flow: data?.flow,
    tickets,
    filtered: needsReply ? tickets.filter((t) => t.needsUserReply) : tickets,
    ticket: visible?.ticket,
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
