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
  resolveDiscussion as resolve,
} from './discussion-model'
import type { DiscussionClaim } from './discussion-web'
import { DiscussionInterrupted } from './discussion-web-turn'
import {
  checkLimits,
  discussionQuestion,
  escalateDiscussion,
  escalateThread,
  markInformational,
  resumeQuestion,
  save,
  settleTaskThread,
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
    validate?: (latest: Thread) => void,
  ) => void,
  interrupted?: boolean,
  claim?: DiscussionClaim,
) => Promise<DiscussionReply>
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

const interruption =
  'A discussion request was interrupted. Check the last message before retrying.'

function guidanceContext(thread: Thread, head: DiscussionJob) {
  const trigger = thread.messages.find(({ id }) => id === head.messageId)
  return trigger && (head.context ?? trigger.context ?? thread.ticket.context)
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
  const draining = new Set<string>()
  const store = state.tickets
  async function drain(
    id: string,
    recovery?: 'settings' | { connectionId: string },
    signal = controller.signal,
  ) {
    if (draining.has(id)) return
    draining.add(id)
    try {
      await drainJobs(id, recovery, signal)
    } finally {
      draining.delete(id)
    }
  }
  async function drainJobs(
    id: string,
    recovery: 'settings' | { connectionId: string } | undefined,
    signal: AbortSignal,
  ) {
    while (!signal.aborted) {
      const thread = store.get(id)
      const job = thread.discussion?.[0]
      if (!job) return
      let owned = structuredClone(job)
      const owns = (current: Thread) =>
        isDeepStrictEqual(current.discussion?.[0], owned)
      function withHead(write: (latest: Thread, head: DiscussionJob) => void) {
        return store.atomic(() => {
          const latest = store.get(id)
          const head = latest.discussion?.[0]
          if (!head || !owns(latest)) return false
          write(latest, head)
          return true
        })
      }
      const claim: DiscussionClaim = {
        require(current) {
          if (!owns(current)) throw Error('Discussion changed')
        },
        advanceWeb(before, after) {
          if (!isDeepStrictEqual(owned.web, before))
            throw Error('Discussion changed')
          owned.web = structuredClone(after)
        },
      }
      if (closed(thread)) {
        withHead((latest) => {
          if (closed(latest)) {
            delete latest.discussion
            store.put(latest)
          }
        })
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
      const interrupted = job.status === 'running'
      if (interrupted && !job.web) {
        if (
          withHead((latest, head) => {
            delete latest.discussion
            if (closed(latest)) {
              store.put(latest)
              return
            }
            escalateDiscussion(
              state,
              latest,
              guidanceContext(latest, head),
              interruption,
            )
            save(state, latest)
          })
        )
          notify()
        return
      }
      checkLimits(state, thread, thread.ticket.context)
      if (closed(thread)) {
        if (
          withHead((latest) => {
            checkLimits(state, latest, latest.ticket.context)
            if (closed(latest)) {
              delete latest.discussion
              save(state, latest)
            }
          })
        )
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
        if (
          !withHead((latest) => {
            latest.discussion?.shift()
            store.put(latest)
          })
        )
          return
        notify()
        if (schedule && thread.ticket.evidence[0]?.kind === 'step_ticket')
          return
        continue
      }
      try {
        let started:
          | {
              thread: Thread
              head: DiscussionJob
              route: ReturnType<typeof resolve>
            }
          | undefined
        if (
          !withHead((latest, head) => {
            if (closed(latest)) {
              delete latest.discussion
              store.put(latest)
              return
            }
            const route = resolve(state, latest, head)
            delete head.held
            if (
              latest.ticket.evidence[0]?.kind === 'step_ticket' &&
              (latest.ticket.status === 'open' ||
                latest.ticket.status === 're-open')
            ) {
              latest.ticket.status = 'in-progress'
              latest.ticket.updatedAt = new Date().toISOString()
            }
            head.status = 'running'
            store.put(latest)
            started = { thread: latest, head, route }
          }) ||
          !started
        )
          return
        const {
          thread: claimed,
          head,
          route: { message, context },
        } = started
        owned = structuredClone(head)
        notify()
        claim.require(store.get(id))
        const reply = await respond(
          claimed,
          message,
          head.actor,
          context,
          signal,
          (before, after, validate) => {
            signal.throwIfAborted()
            if (
              !withHead((latest, head) => {
                if (
                  closed(latest) ||
                  head.status !== 'running' ||
                  !isDeepStrictEqual(head.inspection, before) ||
                  !isDeepStrictEqual(
                    resolve(state, latest, head).context,
                    context,
                  )
                )
                  throw Error('Discussion changed')
                validate?.(latest)
                signal.throwIfAborted()
                claim.require(store.get(id))
                head.inspection = after
                store.put(latest)
              })
            )
              throw Error('Discussion changed')
            owned.inspection = structuredClone(after)
          },
          interrupted,
          claim,
        )
        if (signal.aborted) return
        if (
          !withHead((latest) => {
            if (closed(latest)) {
              delete latest.discussion
              store.put(latest)
              return
            }
            reply.validatePublication?.(latest)
            signal.throwIfAborted()
            claim.require(store.get(id))
            latest.discussion?.shift()
            const decision = publish(state, latest, head, reply, context)
            if (latest.guidanceId === claimed.guidanceId)
              delete latest.guidanceId
            save(state, latest)
            if (decision && reply.application?.kind === 'information')
              markInformational(state, decision.id)
          })
        )
          return
      } catch (error) {
        if (signal.aborted) return
        const handled = withHead((latest, head) => {
          if (closed(latest)) {
            delete latest.discussion
            store.put(latest)
          } else if (error instanceof DiscussionBudgetHold) {
            head.status = 'budget'
            store.put(latest)
          } else if (error instanceof MissingDecisionStep) {
            head.status = 'unavailable'
            store.put(latest)
          } else if (error instanceof Hold) {
            head.status = 'unavailable'
            head.held = error.request
            store.put(latest)
          } else {
            delete latest.discussion
            escalateDiscussion(
              state,
              latest,
              guidanceContext(latest, head),
              error instanceof DiscussionInterrupted || interrupted
                ? interruption
                : error instanceof ApiError &&
                    thread.ticket.evidence[0]?.kind === 'step_ticket' &&
                    error.code === 'BLOCKED'
                  ? error.message
                  : 'Could not complete the reply from ' +
                    name(job.actor) +
                    '. Check the model, participant and worktree before retrying.',
            )
            save(state, latest)
          }
        })
        if (handled) notify()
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
      if (
        schedule &&
        store.atomic(() => {
          const thread = store.get(id)
          if (thread.ticket.evidence[0]?.kind !== 'step_ticket') return false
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
          return true
        })
      ) {
        queued = true
        continue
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
