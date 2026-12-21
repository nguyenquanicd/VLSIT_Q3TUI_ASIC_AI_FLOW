import type { AssistantApi, AssistantTurn } from '../assistant'
import type {
  Answer,
  MentionCandidate,
  Participant,
  Ticket,
  TicketApi,
  TicketContext,
} from '../tickets'
import { isTicketIntervention } from '../tickets'
import type { StepInstanceId } from '../workflow'
import { now } from './fixtures/uart'
import { artifacts, updateGate } from './review'
import { fail, need, page, type State, same } from './state'

function validText(value: string) {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    !value.includes('\0')
  )
}

function participants(s: State, t: Ticket): MentionCandidate[] {
  const { steps } = need(
    s.executions.find((e) => e.execution.id === t.executionId),
  )
  const runs = s.runs.filter((run) => run.executionId === t.executionId)
  const assigned = runs.find(
    (run) => run.id === t.context.stepRunId && run.workId === t.context.workId,
  )
  const candidates: MentionCandidate[] = [
    { participant: { type: 'user' }, worktrees: [] },
    { participant: { type: 'assistant' }, worktrees: [] },
  ]
  for (const stepId of Object.keys(steps) as StepInstanceId[]) {
    if (steps[stepId]?.status === 'skipped') continue
    const trees = new Map<string, MentionCandidate['worktrees'][number]>()
    if (assigned)
      trees.set(assigned.workId, {
        workId: assigned.workId,
        path: assigned.worktree,
        revision: t.context.revision,
      })
    for (const run of runs) {
      if (run.stepId === stepId && run.workId !== assigned?.workId)
        trees.set(run.workId, {
          workId: run.workId,
          path: run.worktree,
          revision: run.revision,
        })
    }
    candidates.push({
      participant: { type: 'step', stepId },
      worktrees: [...trees.values()],
    })
  }
  return candidates
}

export function tickets(s: State): TicketApi {
  const ticket = (id: string) => need(s.tickets.find((t) => t.id === id))
  const question = (id: string) => need(s.questions.find((q) => q.id === id))
  function locate(context: TicketContext) {
    const run = need(s.runs.find((r) => r.id === context.stepRunId))
    if (run.workId !== context.workId || run.revision !== context.revision)
      fail('CONFLICT', 'Feedback context changed')
    const result = s.results.find((r) => r.ref.stepRunId === run.id)
    return { run, result }
  }
  return {
    createFeedback: async ({
      target,
      context,
      intent,
      content,
      selection,
      blocking,
    }) => {
      const { run, result } = locate(context)
      if (!content.trim() || !['discuss', 'request_changes'].includes(intent))
        fail('VALIDATION_ERROR', 'Invalid feedback')
      if (selection && selection.kind !== 'lines' && selection.kind !== 'text')
        fail('VALIDATION_ERROR', 'Invalid selection')
      if (selection?.kind === 'text' && !selection.text.trim())
        fail('VALIDATION_ERROR', 'Empty selection')
      if (
        selection?.kind === 'lines' &&
        (!Number.isSafeInteger(selection.first) ||
          !Number.isSafeInteger(selection.last) ||
          selection.first < 1 ||
          selection.last < selection.first)
      )
        fail('VALIDATION_ERROR', 'Invalid line range')
      if (target.kind === 'log') {
        const task = need(
          s.tasks.find(
            (t) => t.id === target.invocationId && t.stepRunId === run.id,
          ),
        )
        if (target.toolCallId && !task.toolCallIds.includes(target.toolCallId))
          fail('CONFLICT', 'Tool call changed')
      } else if (target.kind === 'output') {
        const ref = need(
          result?.outputs.find((o) => o.artifactId === target.artifactId),
        )
        if (ref.revision !== target.artifactRevision)
          fail('CONFLICT', 'Artifact changed')
        const api = artifacts(s)
        const file = await api.getFileContent({ ...ref, path: target.path })
        if (
          selection?.kind === 'lines' &&
          selection.last > file.content.replace(/\r?\n$/, '').split('\n').length
        )
          fail('VALIDATION_ERROR', 'Selection outside file')
        if (target.item) {
          const view = await api.getOutputView({
            ...ref,
            path: target.path,
            stepRunId: run.id,
          })
          const items =
            view.kind === 'sections'
              ? view.sections.items
              : view.kind === 'table'
                ? view.rows.items
                : []
          if (
            !items.some(
              (i) =>
                i.id === target.item?.itemId &&
                i.revision === target.item.itemRevision,
            )
          )
            fail('CONFLICT', 'Item changed')
        }
      } else if (target.kind !== 'step')
        fail('VALIDATION_ERROR', 'Invalid target')
      locate(context)
      const t: Ticket = {
        id: s.id('ticket'),
        title: content.trim().split('\n')[0]?.slice(0, 80) ?? run.stepId,
        status: 'open',
        requester: { type: 'user' },
        recipient: { type: 'step', stepId: run.stepId },
        blocking: blocking ?? intent === 'request_changes',
        needsUserReply: false,
        createdAt: now,
        updatedAt: now,
        flow: need(s.executions.find((e) => e.execution.id === run.executionId))
          .execution.flow,
        executionId: run.executionId,
        context,
        description: content,
        evidence: [],
        openQuestions: [],
        queuedAt: null,
        discussionTurns: 0,
        repairRounds: 0,
        escalation: null,
        feedback: { intent, target, selection },
      }
      s.tickets.push(t)
      s.messages.push({
        id: s.id('message'),
        ticketId: t.id,
        sender: t.requester,
        content,
        recipients: [t.recipient],
        mentions: [],
        createdAt: now,
        context,
        answers: [],
      })
      if (target.kind === 'output' && target.item) {
        const item = s.items.find(
          (i) =>
            i.result.stepRunId === run.id &&
            i.artifactId === target.artifactId &&
            i.itemId === target.item?.itemId,
        )
        item?.tickets.push(t.id)
      }
      if (result && t.blocking) {
        result.blockingTickets.push(t.id)
        updateGate(result)
      }
      s.change('tickets', 'review')
      return t
    },
    decideFeedback: async (decision) => {
      if (
        !decision.reason.trim() ||
        !['repair', 'no_change'].includes(decision.outcome)
      )
        fail('VALIDATION_ERROR', 'Invalid decision')
      const t = ticket(decision.ticketId)
      if (
        !t.feedback ||
        t.status === 'done' ||
        t.feedback.decision ||
        t.context.stepRunId !== decision.context.stepRunId ||
        t.context.workId !== decision.context.workId ||
        t.context.revision !== decision.context.revision
      )
        fail('CONFLICT', 'Feedback changed')
      const { result } = locate(decision.context)
      if (decision.outcome === 'no_change' && t.openQuestions.length)
        fail('CONFLICT', 'Unanswered questions remain')
      t.feedback.decision = decision
      t.updatedAt = now
      t.status = decision.outcome === 'repair' ? 'in-progress' : 'done'
      if (t.status === 'done') delete t.agentActivity
      if (result && t.status === 'done') {
        result.blockingTickets = result.blockingTickets.filter(
          (id) => id !== t.id,
        )
        updateGate(result)
      }
      s.messages.push({
        id: s.id('message'),
        ticketId: t.id,
        sender: { type: 'user' },
        content: decision.reason,
        recipients: [t.recipient],
        mentions: [],
        createdAt: now,
        context: t.context,
        answers: [],
      })
      s.change('tickets', 'review')
      return t
    },
    listTickets: async (r) =>
      page(
        s.tickets
          .filter(
            (t) =>
              same(r.flow, t.flow) &&
              (!r.status || t.status === r.status) &&
              (r.needsUserReply === undefined ||
                r.needsUserReply === t.needsUserReply),
          )
          .map(
            ({
              id,
              title,
              status,
              requester,
              recipient,
              blocking,
              needsUserReply,
              createdAt,
              updatedAt,
              agentActivity,
            }) => ({
              id,
              title,
              status,
              requester,
              recipient,
              blocking,
              needsUserReply,
              createdAt,
              updatedAt,
              agentActivity,
            }),
          )
          .reverse()
          .sort(
            (a, b) =>
              b.updatedAt.localeCompare(a.updatedAt) ||
              b.createdAt.localeCompare(a.createdAt),
          ),
        r,
      ),
    getTicket: async (id) => ticket(id),
    listMessages: async (r) => {
      if ((r.flow === undefined) === (r.ticketId === undefined))
        fail('VALIDATION_ERROR', 'Select one thread or flow.')
      const { flow } = r
      if (flow)
        return page(
          s.messages
            .filter((m) => same(ticket(m.ticketId).flow, flow))
            .sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
          r,
        )
      const { id } = ticket(r.ticketId)
      return page(
        s.messages.filter((m) => m.ticketId === id),
        r,
      )
    },
    sendMessage: async (r) => {
      if (!validText(r.content)) fail('VALIDATION_ERROR', 'Empty message')
      const t = ticket(r.ticketId)
      if (
        r.replyTo !== undefined &&
        !s.messages.some((m) => m.ticketId === t.id && m.id === r.replyTo)
      )
        fail('VALIDATION_ERROR', 'Reply must belong to this thread.')
      const candidates = participants(s, t)
      function eligible(p: Participant) {
        const candidate = candidates.find(
          ({ participant }) =>
            participant.type === p.type &&
            (p.type !== 'step' ||
              (participant.type === 'step' && participant.stepId === p.stepId)),
        )
        if (!candidate) fail('CONFLICT', 'Participant unavailable.')
        return candidate.worktrees
      }
      const recipients = r.recipients ?? [
        t.requester.type === 'user' ? t.recipient : t.requester,
      ]
      for (const recipient of recipients) eligible(recipient)
      const mentions = (r.mentions ?? []).map(({ participant, workId }) => {
        const trees = eligible(participant)
        if (
          workId !== undefined &&
          (participant.type !== 'step' || !validText(workId))
        )
          fail('VALIDATION_ERROR', 'Invalid mention worktree.')
        if (participant.type !== 'step') return { participant }
        const selected =
          workId ??
          (trees.some((tree) => tree.workId === t.context.workId)
            ? t.context.workId
            : trees.length === 1
              ? trees[0]?.workId
              : undefined)
        if (!selected || !trees.some((tree) => tree.workId === selected))
          fail('CONFLICT', 'Select an available worktree.')
        return { participant, workId: selected }
      })
      t.updatedAt = now
      s.messages.push({
        ...r,
        id: s.id('message'),
        sender: { type: 'user' },
        context: t.context,
        recipients,
        mentions,
        createdAt: now,
        answers: [],
      })
      s.change('tickets')
      return need(s.messages.at(-1))
    },
    listParticipants: async (id) => participants(s, ticket(id)),
    getQuestion: async (id) => question(id),
    submitAnswer: async (r) => {
      const { intervention } = r
      if (
        !validText(r.content) ||
        (intervention !== undefined &&
          (r.questions.length !== 1 || !isTicketIntervention(intervention))) ||
        !r.questions.length ||
        new Set(r.questions.map((q) => q.questionId)).size !==
          r.questions.length
      )
        fail('VALIDATION_ERROR', 'Invalid answer')
      const targets: Answer['targets'] = r.questions.map((target) => {
        if (
          !validText(target.questionId) ||
          !validText(target.workId) ||
          !validText(target.revision) ||
          target.evidence?.some(
            (ref) =>
              !validText(ref.kind) ||
              !validText(ref.id) ||
              (ref.revision !== undefined && !validText(ref.revision)),
          )
        )
          fail('VALIDATION_ERROR', 'Invalid answer target')
        const q = question(target.questionId)
        const t = ticket(q.ticketId)
        if (
          q.status !== 'open' ||
          t.status === 'done' ||
          !t.openQuestions.includes(q.id) ||
          !s.messages.some(
            (m) => m.ticketId === t.id && m.id === q.messageId,
          ) ||
          q.context.workId !== target.workId ||
          q.context.revision !== target.revision
        )
          fail('CONFLICT', 'Question changed')
        if (q.recipient.type !== 'user')
          fail(
            'PERMISSION_DENIED',
            'Question is assigned to another recipient.',
          )
        if (
          intervention &&
          (t.escalation?.questionId !== q.id ||
            !t.escalation.actions?.includes(intervention.kind))
        )
          fail(
            'VALIDATION_ERROR',
            'Intervention is not available for this question.',
          )
        const { run, result } = locate(q.context)
        const evidence = q.evidence.find(
          (e) => e.kind === 'result' && e.id === run.id,
        )
        if (
          run.executionId !== t.executionId ||
          t.context.stepRunId !== run.id ||
          t.context.workId !== target.workId ||
          t.context.revision !== target.revision ||
          (evidence && evidence.revision !== result?.ref.revision)
        )
          fail('CONFLICT', 'Question context changed')
        const noChange =
          t.escalation?.questionId === q.id ||
          q.evidence.some(
            (e) => e.kind === 'repair_acceptance' || e.kind === 'step_loop',
          ) ||
          t.evidence.some((e) => e.kind === 'step_loop') ||
          q.asker.type !== 'step'
        return { ...target, application: noChange ? 'not_required' : 'pending' }
      })
      const answer: Answer = {
        ...(intervention && { intervention }),
        id: s.id('answer'),
        author: { type: 'user' },
        authorization: null,
        kind: 'decision',
        content: r.content.trim(),
        createdAt: now,
        targets,
      }
      for (const target of targets) {
        const q = question(target.questionId)
        q.status = 'answered'
        q.answer = answer
        need(s.messages.find((m) => m.id === q.messageId)).answers.push(answer)
        const t = ticket(q.ticketId)
        t.updatedAt = now
        t.openQuestions = t.openQuestions.filter((id) => id !== q.id)
        t.needsUserReply = t.openQuestions.some(
          (id) => question(id).recipient.type === 'user',
        )
        if (t.escalation?.questionId === q.id) {
          t.escalation = null
          t.status = 'in-progress'
        } else if (!t.openQuestions.length && !t.feedback) {
          t.status = 'resolved'
          t.blocking = false
          for (const result of s.results.filter((r) =>
            r.blockingTickets.includes(t.id),
          )) {
            result.blockingTickets = result.blockingTickets.filter(
              (id) => id !== t.id,
            )
            updateGate(result)
          }
        }
      }
      s.change('tickets', 'review')
      return answer
    },
    getResolution: async (id) =>
      ticket(id).feedback?.decision?.outcome === 'no_change'
        ? {
            ticketId: id,
            answerIds: [],
            summary: need(ticket(id).feedback?.decision).reason,
            evidence: [],
            repair: null,
            verification: null,
          }
        : ticket(id).status === 'resolved'
          ? {
              ticketId: id,
              answerIds: s.questions.flatMap((q) =>
                q.ticketId === id && q.answer ? [q.answer.id] : [],
              ),
              summary: 'Answered by user',
              evidence: [],
              repair: null,
              verification: null,
            }
          : null,
  }
}

export function update(s: State, turn: AssistantTurn) {
  for (const m of s.chat.filter((m) => m.turnId === turn.turnId))
    m.state = turn.state
  s.activity.set(turn.sessionId, new Date().toISOString())
  s.emit({ type: 'assistant.updated', turn })
}
export function respond(
  s: State,
  text: string,
  done: boolean,
  sessionId = s.conversation.id,
) {
  const m = need(
    s.chat.find(
      (m) =>
        m.sessionId === sessionId &&
        m.role === 'assistant' &&
        m.state.status === 'running',
    ),
  )
  const offset = m.text.length
  m.text += text
  s.emit({
    type: 'assistant.delta',
    sessionId,
    turnId: m.turnId,
    messageId: m.id,
    offset,
    text,
  })
  if (done) finish(s, m, 'completed')
}
function finish(
  s: State,
  { sessionId, turnId }: AssistantTurn,
  status: 'completed' | 'stopped',
) {
  update(s, { turnId, sessionId, state: { status } })
  if (
    s.chat.some(
      (m) => m.sessionId === sessionId && m.state.status === 'running',
    )
  )
    return
  const next = s.chat.find(
    (m) => m.sessionId === sessionId && m.state.status === 'queued',
  )
  if (next)
    update(s, { sessionId, turnId: next.turnId, state: { status: 'running' } })
}
export function assistant(s: State): AssistantApi {
  function proposal(id: string) {
    const reply = s.chat.find(
      (m) =>
        m.role === 'assistant' &&
        m.sessionId === s.conversation.id &&
        m.state.status === 'confirmation' &&
        m.state.confirmationId === id,
    )
    if (reply?.role !== 'assistant' || reply.state.status !== 'confirmation')
      fail('CONFLICT', 'Confirmation expired')
    return reply
  }
  return {
    getSession: async () => s.conversation,
    listSessions: async (p) =>
      page(
        s.conversations
          .map((session) => {
            const messages = s.chat.filter(
              (m) => m.sessionId === session.id && m.role === 'user',
            )
            const status = messages.find((m) =>
              ['confirmation', 'running', 'held'].includes(m.state.status),
            )?.state.status
            return {
              ...session,
              title:
                Array.from(messages[0]?.text.trim().replace(/\s+/g, ' ') ?? '')
                  .slice(0, 80)
                  .join('') || 'New conversation',
              updatedAt: s.activity.get(session.id) ?? session.createdAt,
              status:
                status === 'running' ||
                status === 'held' ||
                status === 'confirmation'
                  ? status
                  : ('idle' as const),
            }
          })
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
        p,
      ),
    switchSession: async (id) => {
      const selected = need(s.conversations.find((c) => c.id === id))
      s.activeConversation = id
      s.change('assistant')
      return selected
    },
    listMessages: async (id, p) =>
      page(
        s.chat.filter((m) => m.sessionId === id),
        p,
      ),
    newSession: async () => {
      s.activeConversation = s.id('assistant')
      s.conversations.unshift({
        id: s.activeConversation,
        createdAt: new Date().toISOString(),
        modelOverride: null,
      })
      s.change('assistant')
      return s.conversation
    },
    setModel: async (model) => {
      s.conversation.modelOverride = model
      s.change('assistant')
      return s.conversation
    },
    getDraft: async () => s.drafts.get(s.activeConversation) ?? '',
    saveDraft: async (text, id = s.activeConversation) => {
      need(s.conversations.find((c) => c.id === id))
      s.drafts.set(id, text)
    },
    send: async (r) => {
      if (r.sessionId !== s.conversation.id)
        fail('CONFLICT', 'Conversation changed')
      if (!r.message.trim()) fail('VALIDATION_ERROR', 'Message required')
      const active = s.chat.find(
        (m) =>
          m.role === 'assistant' &&
          m.sessionId === r.sessionId &&
          (m.state.status === 'running' || m.state.status === 'confirmation'),
      )
      const steer = active?.state.status === 'running' && r.delivery !== 'queue'
      const turn: AssistantTurn = {
        sessionId: r.sessionId,
        turnId: steer ? active.turnId : s.id('turn'),
        state: { status: active && !steer ? 'queued' : 'running' },
      }
      s.chat.push({
        ...turn,
        id: s.id('msg'),
        createdAt: now,
        text: r.message,
        role: 'user',
        context: r.context,
        delivery: r.delivery ?? 'steer',
      })
      // Deterministic, opt-in conversation for the terminal demo.
      const demo = !active && r.message === 'Preview a UART step change'
      if (demo) {
        turn.state = {
          status: 'confirmation',
          confirmationId: s.id('confirm'),
          target: {
            kind: 'workflow/saveDefinition',
            id: 'uart',
            revision: '1',
          },
          title: 'Update UART/STEP.md?',
          description: 'Change the execution mode from manual to auto.',
          prompt: 'Update UART/STEP.md?',
          confirmLabel: 'Apply',
          destructive: false,
          hasDiff: true,
        }
      }
      if (!steer)
        s.chat.push({
          ...turn,
          id: s.id('msg'),
          createdAt: now,
          text: '',
          role: 'assistant',
          operations: demo
            ? [
                {
                  id: s.id('op'),
                  label: 'Read UART/STEP.md',
                  status: 'completed',
                },
                {
                  id: s.id('op'),
                  label: 'Validate configuration',
                  status: 'completed',
                },
                {
                  id: s.id('op'),
                  label: 'Update UART/STEP.md',
                  status: 'confirmation',
                },
              ]
            : undefined,
        })
      if (s.drafts.get(r.sessionId) === r.message) s.drafts.delete(r.sessionId)
      update(s, turn)
      s.change('assistant')
      return turn
    },
    stop: async (id) =>
      finish(
        s,
        need(
          s.chat.find((m) => m.turnId === id && m.state.status === 'running'),
        ),
        'stopped',
      ),
    getConfirmationDiff: async (id) => {
      const message = proposal(id)
      if (message.state.status !== 'confirmation' || !message.state.hasDiff)
        fail('CONFLICT', 'No diff available')
      return {
        path: 'steps/UART/STEP.md',
        patch: '@@ -1,3 +1,3 @@\n ---\n-mode: manual\n+mode: auto\n ---',
      }
    },
    confirm: async (id, decision) => {
      const m = proposal(id)
      const op = m.operations?.find((op) => op.status === 'confirmation')
      if (op) {
        op.status = decision === 'confirm' ? 'completed' : 'cancelled'
        s.emit({
          type: 'assistant.operation',
          messageId: m.id,
          sessionId: m.sessionId,
          turnId: m.turnId,
          operation: op,
        })
      }
      update(s, {
        sessionId: m.sessionId,
        turnId: m.turnId,
        state: { status: 'running' },
      })
      respond(
        s,
        decision === 'confirm'
          ? 'Applied the sample change.'
          : 'The step is unchanged.',
        true,
        m.sessionId,
      )
    },
  }
}
