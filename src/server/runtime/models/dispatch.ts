import { ApiError } from '../../../api/error'
import type { Question } from '../../../api/tickets'
import {
  askDuringTask,
  save as saveThread,
  settleTaskThread,
} from '../../tickets/questions'
import { createStepTicket } from '../../tickets/service'
import { applyResponse, buildPrompt } from './context'
import {
  holdAtTurnLimit,
  NativeReplayUnavailable,
  requestModel,
} from './requests'
import { rememberFinding } from './step-session'
import { displayedEvidence } from './tool-evidence'
import { nativeReadFeedback, toolFeedback, turnPrompt } from './turn'
import type { ModelContext, ModelSend } from './types'

export async function dispatchModel(
  ctx: ModelContext,
  send: ModelSend,
  notify: (questionPosted?: boolean) => void,
) {
  const { state, invocation, signal } = ctx
  const save = () => state.tools.putInvocation(invocation)
  const waiting = { status: 'waiting' as const, reason: 'Waiting for answer.' }
  function staleNative() {
    const current = state.tools.invocation(invocation.id)
    if (
      current.status === 'running' &&
      current.stepRunId === invocation.stepRunId &&
      current.taskId === invocation.taskId &&
      current.declarationId === invocation.declarationId
    ) {
      current.status = 'failed'
      current.finishedAt = new Date().toISOString()
      state.tools.putInvocation(current)
    }
    return {
      status: 'failed' as const,
      reason: 'Invalid or unauthorized tool request.',
    }
  }
  invocation.status = 'running'
  delete invocation.heldRequest
  save()
  notify()
  try {
    for (;;) {
      signal.throwIfAborted()
      const limit = holdAtTurnLimit(ctx)
      if (limit) return { status: 'waiting' as const, reason: limit.reason }
      const checkpoint = state.models.get(invocation.id)
      const replaying = checkpoint?.history?.some(
        ({ nativeRead }) => nativeRead !== undefined,
      )
      const prompt = replaying
        ? undefined
        : turnPrompt(ctx, await buildPrompt(ctx))
      signal.throwIfAborted()
      const outcome = await requestModel(ctx, prompt, send, notify, true)
      signal.throwIfAborted()
      if ('held' in outcome) {
        invocation.status = 'waiting'
        invocation.heldRequest = outcome.held
        save()
        return { status: 'waiting' as const, reason: outcome.held.reason }
      }
      if ('nativeRead' in outcome) {
        const { nativeRead, requestId } = outcome
        const { feedback, stale } = await nativeReadFeedback(
          ctx,
          nativeRead,
          requestId,
        )
        signal.throwIfAborted()
        state.models.followUpNative(
          invocation.id,
          requestId,
          nativeRead,
          feedback,
        )
        if (stale) return staleNative()
        continue
      }
      const feedback = toolFeedback(
        ctx,
        outcome.text,
        displayedEvidence(
          JSON.parse(state.models.get(invocation.id)?.prompt ?? '{}').evidence,
        ),
      )
      if (feedback) {
        if (!('ask' in feedback) && !('report' in feedback)) {
          state.models.followUp(invocation.id, feedback)
          continue
        }
        // Publish and advance the checkpoint together, even for a non-blocking ask.
        const question = state.models.atomic(() => {
          let q: Question
          try {
            q =
              'report' in feedback
                ? createStepTicket(
                    state,
                    ctx.run,
                    invocation.id,
                    feedback.report,
                  )
                : askDuringTask(
                    state,
                    ctx.run,
                    invocation.id,
                    feedback.ask,
                    feedback.ticketId,
                  )
          } catch (error) {
            if (!(error instanceof ApiError)) throw error
            state.models.followUp(invocation.id, { error: error.message })
            return
          }
          const link = { questionId: q.id, ticketId: q.ticketId }
          state.models.followUp(invocation.id, { result: link }, q.id)
          if (q.blocking) {
            invocation.status = 'waiting'
            invocation.waitingQuestion = link
            save()
          }
          return q
        })
        if (question) notify(true)
        if (question?.blocking) return waiting
        continue
      }
      let result: Awaited<ReturnType<typeof applyResponse>>
      try {
        result = await applyResponse(ctx, outcome.text)
      } catch (error) {
        if (
          !(
            error instanceof ApiError &&
            error.message === 'Invalid model branch choice.'
          )
        )
          throw error
        state.models.followUp(
          invocation.id,
          {
            error:
              'Invalid branch. Choose one of the declared next invocation IDs.',
          },
          undefined,
          'invalid_branch',
        )
        continue
      }
      const { choice, finding } = result
      signal.throwIfAborted()
      state.tickets.atomic(() => {
        if (choice) state.models.choose(invocation.id, choice)
        invocation.status = 'completed'
        invocation.finishedAt = new Date().toISOString()
        save()
        if (finding !== undefined) rememberFinding(ctx, outcome.text, finding)
        const threads = new Set<string>()
        for (const exchange of state.models.history(invocation.id)) {
          if (!exchange.questionId) continue
          const thread = state.tickets.question(exchange.questionId)
          if (
            threads.has(thread.ticket.id) ||
            thread.ticket.evidence[0]?.kind !== 'model_question'
          )
            continue
          threads.add(thread.ticket.id)
          settleTaskThread(state, thread, invocation.id)
          saveThread(state, thread)
        }
      })
      return { status: 'completed' as const, choice }
    }
  } catch (error) {
    if (signal.aborted) {
      invocation.status = 'paused'
      save()
      signal.throwIfAborted()
    }
    if (error instanceof NativeReplayUnavailable) return staleNative()
    invocation.status = 'failed'
    invocation.finishedAt = new Date().toISOString()
    save()
    return {
      status: 'failed' as const,
      reason:
        error instanceof ApiError
          ? error.message
          : 'The model task could not complete.',
    }
  }
}
