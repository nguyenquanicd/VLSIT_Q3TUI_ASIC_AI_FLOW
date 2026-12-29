import { isDeepStrictEqual } from 'node:util'
import { ApiError } from '../../../api/error'
import type { Question } from '../../../api/tickets'
import {
  askDuringTask,
  save as saveThread,
  settleTaskThread,
} from '../../tickets/questions'
import { createStepTicket } from '../../tickets/service'
import { worktreeIsCurrent } from '../../workspace/worktrees'
import { applyResponse, buildPrompt } from './context'
import { holdAtTurnLimit, requestModel } from './requests'
import { rememberFinding } from './step-session'
import { runStepWebEffect } from './step-web-effects'
import {
  matchingWebBinding,
  NativeReplayUnavailable,
  requireWebJournal,
  terminalWebFeedback,
} from './step-web-turn'
import { displayedEvidence } from './tool-evidence'
import {
  modelInvocation,
  nativeReadFeedback,
  ownsModelInvocation,
  rebuildWebPrompt,
  requireModelInvocation,
  sameModelInvocation,
  toolFeedback,
  turnPrompt,
  webContext,
} from './turn'
import type { ModelContext, ModelReply, ModelSend } from './types'

function beginInvocation(ctx: ModelContext) {
  const { invocation, state, signal, run, task, declaration } = ctx
  state.models.atomic(() => {
    signal.throwIfAborted()
    if (
      invocation.type !== 'llm' ||
      invocation.stepRunId !== run.id ||
      invocation.taskId !== task.id ||
      invocation.declarationId !== declaration.id ||
      declaration.taskId !== task.id ||
      invocation.finishedAt !== null ||
      (invocation.status === 'running' &&
        (invocation.waitingQuestion || invocation.heldRequest)) ||
      !['running', 'waiting', 'paused'].includes(invocation.status)
    )
      throw new NativeReplayUnavailable()
    const current = modelInvocation(ctx)
    if (!current) {
      if (
        invocation.status !== 'running' ||
        invocation.waitingQuestion ||
        invocation.heldRequest ||
        state.models.get(invocation.id)
      )
        throw new NativeReplayUnavailable()
    } else {
      if (!sameModelInvocation(current, invocation))
        throw new NativeReplayUnavailable()
      const pending = current.waitingQuestion
      if (
        invocation.waitingQuestion &&
        !isDeepStrictEqual(invocation.waitingQuestion, pending)
      )
        throw new NativeReplayUnavailable()
      if (pending) {
        const question = state.tickets
          .get(pending.ticketId)
          .questions.find(({ id }) => id === pending.questionId)
        if (
          !question ||
          question.context.stepRunId !== run.id ||
          question.status === 'open' ||
          state.models.history(invocation.id).at(-1)?.questionId !== question.id
        )
          throw new NativeReplayUnavailable()
      }
    }
    invocation.status = 'running'
    delete invocation.heldRequest
    delete invocation.waitingQuestion
    state.tools.putInvocation(invocation)
  })
}

async function advanceWeb(
  ctx: ModelContext,
  call: NonNullable<ModelReply['nativeWeb']>,
  requestId: string,
) {
  const { state, invocation, signal, stepWeb } = ctx
  const checkpoint = state.models.get(invocation.id)
  const binding = checkpoint?.webBinding
  const current = webContext(ctx)
  const repairScope = current?.repairScope
  if (
    !stepWeb ||
    !current ||
    !checkpoint?.prompt ||
    checkpoint.text !== '' ||
    checkpoint.nativeRead !== undefined ||
    !binding ||
    binding.requestId !== requestId ||
    checkpoint.requestId !== requestId ||
    !isDeepStrictEqual(checkpoint.nativeWeb, call) ||
    !matchingWebBinding(ctx, binding, checkpoint.prompt, call, repairScope) ||
    checkpoint.history?.some(
      ({ nativeRead, nativeWeb }) =>
        nativeRead?.callId === call.callId || nativeWeb?.callId === call.callId,
    )
  )
    throw new NativeReplayUnavailable()
  let checkoutRejected = false
  function authorized() {
    signal.throwIfAborted()
    if (checkoutRejected) return false
    const fresh = webContext(ctx)
    if (
      !fresh ||
      fresh.repairScope !== repairScope ||
      !isDeepStrictEqual(state.models.get(invocation.id), checkpoint)
    ) {
      checkoutRejected ||= repairScope !== undefined
      return false
    }
    requireWebJournal(ctx, checkpoint)
    return true
  }
  async function verifyPrompt() {
    if ((await rebuildWebPrompt(ctx)) !== checkpoint?.prompt || !authorized())
      throw new NativeReplayUnavailable()
  }

  await verifyPrompt()
  const { callId: _, ...proposal } = call
  await runStepWebEffect(state, binding, proposal, {
    resolve: stepWeb.resolve,
    send: stepWeb.send,
    signal,
    authorize: (current) => isDeepStrictEqual(current, binding) && authorized(),
    async verifyCheckout() {
      if (!checkoutRejected) {
        if (repairScope === undefined)
          checkoutRejected = !(await worktreeIsCurrent(ctx.root, ctx.run))
        else {
          checkoutRejected = true
          checkoutRejected = (await rebuildWebPrompt(ctx)) !== checkpoint.prompt
        }
      }
      return !checkoutRejected
    },
  })
  // Async DNS, sends and response handling cannot certify the checkout.
  await verifyPrompt()
  state.models.atomic(() => {
    if (!authorized()) throw new NativeReplayUnavailable()
    // Never use the runner's transient return value as a receipt. Unknown,
    // intermediate or competing outcomes cannot advance the model turn.
    state.models.followUpWeb(binding, call, terminalWebFeedback(ctx, binding))
  })
}

export async function dispatchModel(
  ctx: ModelContext,
  send: ModelSend,
  notify: (questionPosted?: boolean) => void,
) {
  const { state, invocation, signal } = ctx
  const save = () => state.tools.putInvocation(invocation)
  const waiting = { status: 'waiting' as const, reason: 'Waiting for answer.' }
  let began = false
  try {
    beginInvocation(ctx)
    began = true
    notify()
    for (;;) {
      signal.throwIfAborted()
      requireModelInvocation(ctx)
      const limit = holdAtTurnLimit(ctx)
      if (limit) return { status: 'waiting' as const, reason: limit.reason }
      const checkpoint = state.models.get(invocation.id)
      const replaying =
        checkpoint?.nativeWeb !== undefined ||
        checkpoint?.history?.some(
          ({ nativeRead, nativeWeb, webBinding }) =>
            nativeRead !== undefined ||
            nativeWeb !== undefined ||
            webBinding !== undefined,
        )
      const prompt = replaying
        ? undefined
        : turnPrompt(ctx, await buildPrompt(ctx))
      signal.throwIfAborted()
      const outcome = await requestModel(ctx, prompt, send, notify, true)
      signal.throwIfAborted()
      requireModelInvocation(ctx)
      if ('held' in outcome) {
        state.models.atomic(() => {
          requireModelInvocation(ctx)
          invocation.status = 'waiting'
          invocation.heldRequest = outcome.held
          save()
        })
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
        requireModelInvocation(ctx)
        state.models.followUpNative(
          invocation.id,
          requestId,
          nativeRead,
          feedback,
        )
        if (stale) throw new NativeReplayUnavailable()
        continue
      }
      if ('nativeWeb' in outcome) {
        await advanceWeb(ctx, outcome.nativeWeb, outcome.requestId)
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
        requireModelInvocation(ctx)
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
        requireModelInvocation(ctx)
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
    if (began)
      state.models.atomic(() => {
        if (!ownsModelInvocation(ctx)) return
        invocation.status = signal.aborted ? 'paused' : 'failed'
        if (!signal.aborted) invocation.finishedAt = new Date().toISOString()
        save()
      })
    signal.throwIfAborted()
    return {
      status: 'failed' as const,
      reason:
        error instanceof ApiError
          ? error.message
          : 'The model task could not complete.',
    }
  }
}
