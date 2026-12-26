import { isDeepStrictEqual } from 'node:util'
import { ApiError } from '../../api/error'
import type { Message, Participant, TicketContext } from '../../api/tickets'
import { Hold } from '../assistant/model'
import type { ProjectState } from '../persistence/project-state'
import {
  type DiscussionJob,
  type InspectionCheckpoint,
  queueDiscussion,
  repairQuestion,
  repairTicket,
  type Thread,
} from '../persistence/ticket-store'
import {
  DiscussionBudgetHold,
  type DiscussionReply,
  MissingDecisionStep,
  participantName as name,
} from './discussion-model'
import {
  checkLimits,
  discussionQuestion,
  escalate,
  escalateThread,
  markInformational,
  resumeQuestion,
  save,
  settleTaskThread,
  validateContext,
} from './questions'
import { stepProposal } from './repair'
import { participants } from './service'

type Respond = (
  thread: Thread,
  message: Message,
  actor: Participant,
  context: TicketContext,
  signal: AbortSignal,
  checkpoint: (
    before: InspectionCheckpoint | undefined,
    after: InspectionCheckpoint,
  ) => void,
) => Promise<DiscussionReply>
function resolve(state: ProjectState, thread: Thread, job: DiscussionJob) {
  const { ticket } = thread
  const message = thread.messages.find((m) => m.id === job.messageId)
  const actor = job.actor
  const candidate = participants(state, ticket).find(
    (c) => name(c.participant) === name(actor),
  )
  if (!message || !candidate) throw Error('Participant unavailable')
  const context = job.context ?? message.context ?? ticket.context
  validateContext(state, ticket, context, ticket.evidence, true)
  return { message, context }
}

function publish(
  state: ProjectState,
  thread: Thread,
  job: DiscussionJob,
  reply: DiscussionReply,
  context: TicketContext,
) {
  const { ticket } = thread
  const { message, context: current } = resolve(state, thread, job)
  if (
    current.revision !== context.revision ||
    current.stepRunId !== context.stepRunId
  )
    throw Error('Revision changed')
  const decision = job.answerId
    ? thread.questions.find(
        (q) => q.messageId === message.id && q.answer?.id === job.answerId,
      )
    : undefined
  if (job.answerId) {
    const a = reply.application
    if (
      !decision ||
      !a ||
      name(decision.asker) !== name(job.actor) ||
      !decision.answer?.targets.some(
        (t) => t.questionId === decision.id && t.application === 'pending',
      ) ||
      reply.question ||
      reply.mentions
    )
      throw Error('Invalid decision')
    if (a.kind === 'change') {
      const target = ticket.feedback?.target
      const data = state.results.get(context.stepRunId)
      const index = data.result.outputs.findIndex(
        (o) => o.artifactId === a.artifactId,
      )
      const evidence = data.evidence[index]
      if (
        data.workId !== context.workId ||
        !evidence ||
        !Object.hasOwn(evidence.hashes, a.path) ||
        (target?.kind === 'output' &&
          (target.artifactId !== a.artifactId || target.path !== a.path))
      )
        throw Error('Invalid output')
      thread.applications ??= []
      thread.applications.push({
        answerId: job.answerId,
        questionId: decision.id,
        artifactId: a.artifactId,
        path: a.path,
        ...('delete' in a
          ? { delete: true as const }
          : { expectedText: a.expectedText }),
      })
    }
  } else if (reply.application) throw Error('Unexpected decision')
  const candidates = participants(state, ticket)
  function target(id: string) {
    const p = candidates.find((c) => name(c.participant) === id)?.participant
    if (!p || id === name(job.actor)) throw Error('Invalid participant')
    return p
  }
  const mentions = [...new Set(reply.mentions)].map((id) => {
    const participant = target(id)
    return {
      participant,
      workId: participant.type === 'step' ? ticket.context.workId : undefined,
    }
  })
  const question = thread.questions.find(
    (q) => q.messageId === message.id && name(q.recipient) === name(job.actor),
  )
  const createdAt = new Date().toISOString()
  const late = question && question.status !== 'open'
  if (reply.proposal) {
    if (
      !question ||
      late ||
      question.id !== repairQuestion(thread)?.id ||
      job.actor.type !== 'step' ||
      ticket.recipient.type !== 'step' ||
      ticket.recipient.stepId !== job.actor.stepId ||
      ticket.proposal ||
      reply.application ||
      reply.question ||
      mentions.length ||
      job.answerId
    )
      throw Error('Unexpected repair proposal.')
    const proposal = stepProposal(
      state.root,
      state.executions.get(ticket.executionId),
      repairTicket(thread),
      reply.proposal,
      thread.allowance?.repair,
    )
    ticket.proposal = proposal
    ticket.recipient = { type: 'step', stepId: proposal.recipient }
    thread.messages.push({
      id: crypto.randomUUID(),
      ticketId: ticket.id,
      sender: job.actor,
      recipients: [message.sender],
      replyTo: message.id,
      mentions: [],
      answers: [],
      createdAt,
      context,
      content: `Proposed repair: ${proposal.artifactId} by ${proposal.recipient}\n${proposal.reason}\n${proposal.change}`,
    })
    ticket.discussionTurns++
    return
  }
  if (
    question &&
    !late &&
    !reply.question &&
    question !== thread.questions[0] &&
    question === repairQuestion(thread) &&
    thread.resolutions.at(-1)?.verification?.outcome === 'failed'
  ) {
    // An explanation cannot override a failed check.
    thread.messages.push({
      id: crypto.randomUUID(),
      ticketId: ticket.id,
      sender: job.actor,
      recipients: [message.sender],
      replyTo: message.id,
      mentions: [],
      answers: [],
      createdAt,
      context,
      content: reply.content,
    })
    ticket.discussionTurns++
    escalateThread(
      thread,
      'Verification failed and no further repair was proposed.',
      ticket.evidence,
      context,
    )
    return
  }
  if (question && !late && !reply.question) {
    question.status = 'answered'
    question.answer = {
      id: crypto.randomUUID(),
      author: job.actor,
      authorization: null,
      kind: 'information',
      content: reply.content,
      createdAt,
      targets: [
        {
          questionId: question.id,
          workId: question.context.workId,
          revision: question.context.revision,
          evidence: question.evidence,
          application: 'not_required',
        },
      ],
    }
    message.answers.push(question.answer)
    resumeQuestion(thread, message)
    settleTaskThread(state, thread)
    if (
      ticket.evidence[0]?.kind === 'step_ticket' &&
      question.id === repairQuestion(thread)?.id
    ) {
      ticket.status = 'resolved'
      ticket.queuedAt = null
      // A tool can finish before its requested explanation arrives.
      const result = ticket.evidence.find(
        (e) => e.kind === 'result' && e.id === question.context.stepRunId,
      )
      if (result?.revision && ticket.blocking)
        state.results.link(
          { stepRunId: result.id, revision: result.revision },
          ticket.id,
          false,
        )
      thread.resolutions.push({
        ticketId: ticket.id,
        summary: reply.content,
        answerIds: [question.answer.id],
        evidence: ticket.evidence,
        repair: null,
        verification: null,
      })
    }
  }
  if (reply.question && !late) {
    discussionQuestion(
      state,
      thread,
      {
        context,
        evidence:
          ticket.evidence[0]?.kind === 'step_ticket'
            ? repairQuestion(thread)?.evidence
            : ticket.evidence,
        asker: job.actor,
        recipient: target(reply.question.to),
        content: reply.content,
        blocking: reply.question.blocking,
      },
      { replyTo: message.id, mentions },
    )
  } else if (late || !question || mentions.length) {
    const response: Message = {
      id: crypto.randomUUID(),
      ticketId: ticket.id,
      sender: job.actor,
      recipients: [decision?.recipient ?? message.sender],
      replyTo: message.id,
      mentions: late ? [] : mentions,
      content: reply.content,
      context,
      createdAt,
      answers: [],
    }
    thread.messages.push(response)
    queueDiscussion(thread, response)
  }
  ticket.discussionTurns++
  checkLimits(state, thread, ticket.context)
  return decision
}

function closed(thread: Thread) {
  const t = thread.ticket
  return (
    t.status === 'done' ||
    t.status === 'resolved' ||
    !!t.escalation ||
    !!t.action
  )
}

export function discussion(
  state: ProjectState,
  respond: Respond,
  notify: () => void,
  schedule?: () => void,
) {
  const controller = new AbortController()
  const { signal } = controller
  const active = new Map<string, Promise<void>>()
  const store = state.tickets
  async function drain(
    id: string,
    recovery?: 'settings' | { connectionId: string },
    signal = controller.signal,
  ) {
    while (!signal.aborted) {
      const thread = store.get(id)
      const job = thread.discussion?.[0]
      if (!job) return
      if (closed(thread)) {
        delete thread.discussion
        store.put(thread)
        return
      }
      if (
        job.status === 'unavailable' &&
        (!recovery ||
          (recovery !== 'settings' &&
            job.held?.connectionId !== recovery.connectionId))
      )
        return
      if (
        job.status === 'budget' &&
        job.actor.type === 'step' &&
        state.usage.budget(thread.ticket.executionId)?.ticketId
      )
        return
      if (job.status === 'running') {
        store.atomic(() => {
          delete thread.discussion
          store.put(thread)
          escalate(
            state,
            id,
            'A discussion request was interrupted. Check the last message before retrying.',
          )
        })
        notify()
        return
      }
      checkLimits(state, thread, thread.ticket.context)
      if (closed(thread)) {
        delete thread.discussion
        save(state, thread)
        notify()
        return
      }
      const question = thread.questions.find(
        (q) => q.messageId === job.messageId,
      )
      if (
        question &&
        question.status !== 'open' &&
        name(question.recipient) === name(job.actor)
      ) {
        thread.discussion?.shift()
        store.put(thread)
        notify()
        if (schedule && thread.ticket.evidence[0]?.kind === 'step_ticket')
          return
        continue
      }
      try {
        const { message, context } = resolve(state, thread, job)
        delete job.held
        if (
          thread.ticket.evidence[0]?.kind === 'step_ticket' &&
          (thread.ticket.status === 'open' ||
            thread.ticket.status === 're-open')
        ) {
          thread.ticket.status = 'in-progress'
          thread.ticket.updatedAt = new Date().toISOString()
        }
        job.status = 'running'
        store.put(thread)
        notify()
        const reply = await respond(
          thread,
          message,
          job.actor,
          context,
          signal,
          (before, after) => {
            signal.throwIfAborted()
            store.atomic(() => {
              const latest = store.get(id)
              const head = latest.discussion?.[0]
              if (
                closed(latest) ||
                !head ||
                head.status !== 'running' ||
                head.messageId !== job.messageId ||
                head.answerId !== job.answerId ||
                name(head.actor) !== name(job.actor) ||
                !isDeepStrictEqual(head.inspection, before) ||
                !isDeepStrictEqual(
                  resolve(state, latest, head).context,
                  context,
                )
              )
                throw Error('Discussion changed')
              head.inspection = after
              store.put(latest)
            })
          },
        )
        if (signal.aborted) return
        store.atomic(() => {
          const latest = store.get(id)
          if (!closed(latest)) reply.validateInspection?.(latest)
          const head = latest.discussion?.shift()
          if (
            head?.messageId !== job.messageId ||
            head.answerId !== job.answerId ||
            name(head.actor) !== name(job.actor)
          )
            throw Error('Discussion changed')
          if (closed(latest)) {
            delete latest.discussion
            store.put(latest)
            return
          }
          const decision = publish(state, latest, job, reply, context)
          if (latest.guidanceId === thread.guidanceId) delete latest.guidanceId
          save(state, latest)
          if (decision && reply.application?.kind === 'information')
            markInformational(state, decision.id)
        })
      } catch (error) {
        if (signal.aborted) return
        store.atomic(() => {
          const latest = store.get(id)
          const head = latest.discussion?.[0]
          if (closed(latest)) {
            delete latest.discussion
            store.put(latest)
          } else if (error instanceof DiscussionBudgetHold && head) {
            head.status = 'budget'
            store.put(latest)
          } else if (error instanceof MissingDecisionStep && head) {
            head.status = 'unavailable'
            store.put(latest)
          } else if (error instanceof Hold && head) {
            head.status = 'unavailable'
            head.held = error.request
            store.put(latest)
          } else {
            delete latest.discussion
            store.put(latest)
            if (!closed(latest))
              escalate(
                state,
                id,
                error instanceof ApiError &&
                  thread.ticket.evidence[0]?.kind === 'step_ticket' &&
                  error.code === 'BLOCKED'
                  ? error.message
                  : 'Could not complete the reply from ' +
                      name(job.actor) +
                      '. Check the model, participant and worktree before retrying.',
              )
          }
        })
        notify()
        return
      }
      notify()
      if (schedule && thread.ticket.evidence[0]?.kind === 'step_ticket') return
    }
  }
  function scan(recovery?: 'settings' | { connectionId: string }) {
    if (signal.aborted) return
    let queued = false
    for (const id of store.pendingDiscussions()) {
      if (schedule) {
        const thread = store.get(id)
        if (thread.ticket.evidence[0]?.kind === 'step_ticket') {
          const job = thread.discussion?.[0]
          if (
            job &&
            ((job.status === 'budget' &&
              !state.usage.budget(thread.ticket.executionId)?.ticketId) ||
              (job.status === 'unavailable' &&
                recovery &&
                (recovery === 'settings' ||
                  recovery.connectionId === job.held?.connectionId)))
          ) {
            job.status = 'pending'
            store.put(thread)
          }
          queued = true
          continue
        }
      }
      if (active.has(id)) continue
      const pending = Promise.resolve()
        .then(() => drain(id, recovery))
        .catch(() => {
          if (!signal.aborted) {
            // Storage or execution lookup failed. Keep the persisted claim for recovery.
            console.error('Could not process a pending ticket discussion.')
          }
        })
        .finally(() => active.delete(id))
      active.set(id, pending)
    }
    if (queued) schedule?.()
  }
  return {
    scan,
    runTicket(id: string, stop: AbortSignal) {
      return drain(id, undefined, AbortSignal.any([signal, stop]))
    },
    background: () => active.size > 0,
    async close() {
      controller.abort()
      await Promise.allSettled(active.values())
    },
  }
}
