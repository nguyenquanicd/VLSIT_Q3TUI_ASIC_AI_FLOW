import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { TicketContext } from '../../api/tickets'
import type { ProjectState } from '../persistence/project-state'
import type { StepWebBinding } from '../persistence/step-web-store'
import {
  type DiscussionJob,
  type DiscussionWebCheckpoint,
  type DiscussionWebExchange,
  type DiscussionWebPhase,
  repairQuestion,
  type Thread,
} from '../persistence/ticket-store'
import { stepWebBinding } from '../runtime/models/step-web-effects'
import {
  NativeReplayUnavailable,
  nativeWebCall,
} from '../runtime/models/step-web-turn'

interface Scope {
  ticketId: string
  executionId: string
  head: Pick<DiscussionJob, 'actor' | 'messageId' | 'context' | 'inspection'>
  phase: DiscussionWebPhase
  source: TicketContext
  assignmentScope: string
  basePrompt: string
}

type Authorize = (thread: Thread, basePrompt: string) => boolean
export interface DiscussionClaim {
  require(thread: Thread): void
  advanceWeb(
    before: DiscussionWebCheckpoint | undefined,
    after: DiscussionWebCheckpoint,
  ): void
}
type History = {
  nativeWeb: DiscussionWebExchange['nativeWeb']
  feedback: { result: string } | { error: string }
}[]
type ReplayState =
  | { status: 'model'; requestId: string; prompt: string }
  | { status: 'unstarted'; proposal: DiscussionWebExchange }
  | { status: 'terminal' | 'blocked' }

function unavailable(): never {
  throw new NativeReplayUnavailable()
}

function digest(values: readonly unknown[]) {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex')
}

function contextKey(context: TicketContext) {
  return [context.stepRunId, context.workId, context.revision]
}

function authorizedScope(scope: Scope, thread: Thread, authorize: Authorize) {
  const { ticket } = thread
  const { head, phase, source, assignmentScope, basePrompt } = scope
  const message = thread.messages.find(({ id }) => id === head.messageId)
  if (
    ticket.id !== scope.ticketId ||
    ticket.executionId !== scope.executionId ||
    ticket.status === 'done' ||
    ticket.status === 'resolved' ||
    ticket.escalation ||
    ticket.action ||
    message?.ticketId !== ticket.id ||
    head.actor.type !== 'step' ||
    typeof assignmentScope !== 'string' ||
    !assignmentScope
  )
    unavailable()
  const parent =
    ticket.evidence[0]?.kind === 'step_ticket' &&
    ticket.recipient.type === 'step' &&
    ticket.recipient.stepId === head.actor.stepId
  const inspection = head.inspection
  if (
    phase !== (parent ? (inspection ? 'resumed-parent' : 'parent') : 'reply') ||
    (phase === 'resumed-parent'
      ? typeof inspection?.result !== 'string'
      : inspection !== undefined)
  )
    unavailable()
  const context = head.context ?? message.context ?? ticket.context
  const issue = parent ? repairQuestion(thread) : undefined
  const currentSource =
    issue && (phase === 'resumed-parent' || issue !== thread.questions[0])
      ? issue.context
      : context
  if (
    !isDeepStrictEqual(currentSource, source) ||
    typeof authorize !== 'function' ||
    authorize(structuredClone(thread), basePrompt) !== true
  )
    unavailable()
  return digest([
    'ticket-discussion-web-scope-v1',
    ticket.id,
    ticket.executionId,
    head.actor.stepId,
    message.id,
    head.context ? contextKey(head.context) : null,
    contextKey(context),
    contextKey(source),
    phase,
    inspection && [
      inspection.invocation,
      inspection.scope,
      inspection.requestId,
      inspection.resumeId,
      inspection.result,
    ],
    assignmentScope,
    basePrompt,
  ])
}

function outbound(basePrompt: string, history: History) {
  if (!history.length) return basePrompt
  // Keep the exact original prompt bytes, including ordinary discussion data.
  const end = basePrompt.trimEnd().length - 1
  return `${basePrompt.slice(0, end)},"web_history":${JSON.stringify(history)}${basePrompt.slice(end)}`
}

function binding(
  scope: Scope,
  checkpoint: DiscussionWebCheckpoint,
  requestId: string,
  prompt: string,
  { callId, ...operation }: DiscussionWebExchange['nativeWeb'],
) {
  return stepWebBinding(
    {
      invocationId: checkpoint.invocationId,
      requestId,
      stepRunId: scope.source.stepRunId,
      callId,
      scopeDigest: digest([
        'ticket-discussion-web-effect-v1',
        checkpoint.scopeDigest,
        prompt,
      ]),
    },
    operation,
  )
}

function terminal(state: ProjectState, binding: StepWebBinding) {
  const receipt = state.stepWeb.terminalFeedback(binding)
  if (receipt?.kind === 'result') return { result: receipt.text }
  if (receipt?.kind === 'error') return { error: receipt.code }
}

function uuid(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
      value,
    )
  )
}

function exactKeys(value: object, keys: string[]) {
  return (
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  )
}

function replay(
  state: ProjectState,
  scope: Scope,
  checkpoint: DiscussionWebCheckpoint,
) {
  const history: History = []
  const requests = new Set([checkpoint.requestId])
  const calls = new Set<string>()
  const journal = new Set(state.stepWeb.requestIds(checkpoint.invocationId))
  if (
    !Array.isArray(checkpoint.history) ||
    !uuid(checkpoint.requestId) ||
    !uuid(checkpoint.invocationId) ||
    !exactKeys(checkpoint, [
      'phase',
      'invocationId',
      'scopeDigest',
      'requestId',
      'history',
      ...(checkpoint.proposal === undefined ? [] : ['proposal']),
    ])
  )
    unavailable()

  function exchange(entry: DiscussionWebExchange, current: boolean) {
    const nativeWeb = nativeWebCall(entry?.nativeWeb)
    const requestId = entry?.binding?.requestId
    if (
      !nativeWeb ||
      !exactKeys(entry, ['nativeWeb', 'binding']) ||
      !isDeepStrictEqual(entry.nativeWeb, nativeWeb) ||
      !uuid(requestId) ||
      calls.has(nativeWeb.callId) ||
      (current
        ? requestId !== checkpoint.requestId
        : requests.has(requestId)) ||
      !isDeepStrictEqual(
        entry.binding,
        binding(
          scope,
          checkpoint,
          requestId,
          outbound(scope.basePrompt, history),
          nativeWeb,
        ),
      )
    )
      unavailable()
    calls.add(nativeWeb.callId)
    requests.add(requestId)
    return nativeWeb
  }

  for (const entry of checkpoint.history) {
    const nativeWeb = exchange(entry, false)
    if (!journal.delete(entry.binding.requestId)) unavailable()
    const feedback = terminal(state, entry.binding)
    if (!feedback) unavailable()
    history.push({ nativeWeb, feedback })
  }
  const proposal = checkpoint.proposal
  if (proposal !== undefined) {
    exchange(proposal, true)
    if (!journal.delete(checkpoint.requestId)) unavailable()
  }
  if (journal.size) unavailable()
  // The intent was committed with the proposal. Inspect that existing row;
  // never create a replacement intent during replay.
  const status = proposal && state.stepWeb.existing(proposal.binding).status
  return {
    prompt: outbound(scope.basePrompt, history),
    calls,
    requests,
    ready: status === 'ready',
    completed:
      proposal !== undefined &&
      status === 'terminal' &&
      !!terminal(state, proposal.binding),
  }
}

/** Internal persistence only. The caller owns consent, assignment and effects. */
export function discussionWeb(
  state: ProjectState,
  input: Scope,
  authorize: Authorize,
  claim?: DiscussionClaim,
) {
  const scope = structuredClone(input)
  const { ticketId, head, phase, basePrompt } = scope
  // No caller-supplied web lineage. G18's base is a nonempty object.
  let prompt: unknown
  try {
    prompt = JSON.parse(basePrompt)
  } catch {
    unavailable()
  }
  if (
    !prompt ||
    typeof prompt !== 'object' ||
    Array.isArray(prompt) ||
    !Object.keys(prompt).length ||
    Object.hasOwn(prompt, 'web_history')
  )
    unavailable()

  function access<T>(
    expected: DiscussionWebCheckpoint | undefined,
    check: (scopeDigest: string) => {
      value: T
      checkpoint?: DiscussionWebCheckpoint
    },
  ): T {
    state.stepWeb.assertOutsideTransaction()
    let written: DiscussionWebCheckpoint | undefined
    const value = state.tickets.withDiscussionWeb(
      ticketId,
      { ...head, web: expected },
      (thread) => {
        claim?.require(thread)
        const change = check(authorizedScope(scope, thread, authorize))
        written = change.checkpoint
        return change
      },
    )
    // Advance the in-memory claim only for the exact checkpoint we committed.
    if (written) claim?.advanceWeb(expected, written)
    return value
  }

  function current<T>(
    expected: DiscussionWebCheckpoint,
    check: (replayed: ReturnType<typeof replay>) => {
      value: T
      checkpoint?: DiscussionWebCheckpoint
    },
  ) {
    return access(expected, (scopeDigest) => {
      if (expected?.phase !== phase || expected.scopeDigest !== scopeDigest)
        unavailable()
      return check(replay(state, scope, expected))
    })
  }

  // Publication and inspection transitions already own the ticket transaction.
  // This path only compares its snapshot and reads receipts; it cannot save or
  // reserve an effect.
  function validate(thread: Thread, expected: DiscussionWebCheckpoint) {
    const current = thread.discussion?.[0]
    if (
      current?.status !== 'running' ||
      current.answerId !== undefined ||
      current.messageId !== head.messageId ||
      !isDeepStrictEqual(current.actor, head.actor) ||
      !isDeepStrictEqual(current.context, head.context) ||
      !isDeepStrictEqual(current.inspection, head.inspection) ||
      !isDeepStrictEqual(current.web, expected) ||
      expected.phase !== phase ||
      expected.proposal !== undefined ||
      expected.scopeDigest !== authorizedScope(scope, thread, authorize)
    )
      unavailable()
    return replay(state, scope, expected).prompt
  }

  return {
    validate,
    begin(previous?: DiscussionWebCheckpoint) {
      return access(previous, (scopeDigest) => {
        if (previous !== undefined) {
          // Only a completed child inspection opens a new phase. Never
          // abandon an outstanding effect or carry any web pairs across.
          if (
            phase !== 'resumed-parent' ||
            previous.phase !== 'parent' ||
            previous.proposal !== undefined ||
            !Array.isArray(previous.history)
          )
            unavailable()
          const journal = new Set(
            state.stepWeb.requestIds(previous.invocationId),
          )
          for (const entry of previous.history) {
            const binding = entry?.binding
            if (
              !binding ||
              binding.invocationId !== previous.invocationId ||
              !journal.delete(binding.requestId) ||
              !terminal(state, binding)
            )
              unavailable()
          }
          if (journal.size) unavailable()
        }
        const checkpoint: DiscussionWebCheckpoint = {
          phase,
          invocationId: crypto.randomUUID(),
          scopeDigest,
          requestId: crypto.randomUUID(),
          history: [],
        }
        if (state.stepWeb.requestIds(checkpoint.invocationId).length)
          unavailable()
        return { value: checkpoint, checkpoint }
      })
    },
    read(expected: DiscussionWebCheckpoint) {
      return current<ReplayState>(expected, ({ prompt, ready, completed }) => {
        const proposal = expected.proposal
        if (!proposal)
          return {
            value: { status: 'model', requestId: expected.requestId, prompt },
          }
        if (ready) return { value: { status: 'unstarted', proposal } }
        return {
          value: { status: completed ? 'terminal' : 'blocked' },
        }
      })
    },
    save(
      expected: DiscussionWebCheckpoint,
      requestId: string,
      prompt: string,
      proposal: unknown,
    ) {
      return current(expected, (replayed) => {
        const nativeWeb = nativeWebCall(proposal)
        if (
          expected.proposal ||
          requestId !== expected.requestId ||
          prompt !== replayed.prompt ||
          !nativeWeb ||
          replayed.calls.has(nativeWeb.callId)
        )
          unavailable()
        const exchange = {
          nativeWeb,
          binding: binding(scope, expected, requestId, prompt, nativeWeb),
        }
        // Both stores share the active SQLite transaction. This is only
        // the intent, not a send reservation or authority to make one.
        if (state.stepWeb.bind(exchange.binding).status !== 'ready')
          unavailable()
        const checkpoint = { ...expected, proposal: exchange }
        return { value: checkpoint, checkpoint }
      })
    },
    /** Rechecks a live effect's authority, not whether it may be restarted. */
    authorizeEffect(
      expected: DiscussionWebCheckpoint,
      binding: Readonly<StepWebBinding>,
    ) {
      return current(expected, () => ({
        value:
          expected.proposal !== undefined &&
          isDeepStrictEqual(expected.proposal.binding, binding),
      }))
    },
    advance(expected: DiscussionWebCheckpoint) {
      return current(expected, ({ completed, requests }) => {
        const { proposal, ...prior } = expected
        if (!proposal || !completed) unavailable()
        const requestId = crypto.randomUUID()
        if (requests.has(requestId)) unavailable()
        const checkpoint = {
          ...prior,
          requestId,
          history: [...prior.history, proposal],
        }
        return { value: checkpoint, checkpoint }
      })
    },
  }
}
