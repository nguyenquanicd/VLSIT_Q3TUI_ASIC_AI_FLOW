import { createHash } from 'node:crypto'
import type { ProjectState } from '../../persistence/project-state'
import type {
  StepWebAttempt,
  StepWebBinding,
  StepWebErrorCode,
  StepWebFeedback,
} from '../../persistence/step-web-store'
import { runStepSearch } from '../opencode/step-search-host'
import { SearchFailure, searchProvider } from '../opencode/step-search-wire'
import { createPinnedStepSearchTransport } from './step-search-transport'
import {
  createStepWebTransport,
  type SendRequest,
  StepWebError,
} from './step-web'
import {
  fetchPublicStepWebText,
  resolveStepWebProposal,
} from './step-web-policy'

type Identity = Pick<
  StepWebBinding,
  'invocationId' | 'requestId' | 'stepRunId' | 'callId' | 'scopeDigest'
>
export type StepWebTransportDependencies = {
  resolve: (hostname: string) => Promise<readonly string[]>
  send: SendRequest
}

type Dependencies = StepWebTransportDependencies & {
  signal: AbortSignal
  authorize: (binding: Readonly<StepWebBinding>) => boolean
  verifyCheckout?: () => Promise<boolean>
}

export function stepWebBinding(
  identity: Identity,
  operation: ReturnType<typeof resolveStepWebProposal>,
): StepWebBinding {
  return {
    ...identity,
    kind: operation.kind,
    argumentDigest: createHash('sha256')
      .update(JSON.stringify(operation))
      .digest('hex'),
  }
}

const failure = (code: StepWebErrorCode) => ({ kind: 'error', code }) as const

function errorCode(error: unknown): StepWebErrorCode {
  if (!(error instanceof SearchFailure || error instanceof StepWebError))
    return 'unavailable'
  switch (error.reason) {
    case 'cancelled':
      return 'cancelled'
    case 'timed out':
      return 'timeout'
    case 'response rejected':
    case 'response too large':
      return 'invalid_response'
    case 'destination rejected':
    case 'attempt denied':
      return 'blocked'
    case 'rate limited':
      return 'rate_limited'
    case 'redirect limit exceeded':
      return 'redirect_limit'
    default:
      return 'unavailable'
  }
}

/** Private effect runner. The caller, not the journal, owns assignment authority. */
export async function runStepWebEffect(
  state: ProjectState,
  { invocationId, requestId, stepRunId, callId, scopeDigest }: Identity,
  proposal: unknown,
  { signal, authorize, resolve, send, verifyCheckout }: Dependencies,
): Promise<StepWebFeedback> {
  if (signal.aborted) return failure('cancelled')
  if (
    typeof authorize !== 'function' ||
    typeof resolve !== 'function' ||
    typeof send !== 'function'
  )
    return failure('blocked')

  let operation: ReturnType<typeof resolveStepWebProposal>
  try {
    operation = resolveStepWebProposal(proposal)
  } catch {
    return failure('blocked')
  }
  const binding = Object.freeze(
    stepWebBinding(
      { invocationId, requestId, stepRunId, callId, scopeDigest },
      operation,
    ),
  )
  const store = state.stepWeb
  let denied = false
  let running = true
  let attempts = 0
  let token: string | undefined

  function checkAuthority(attemptSignal = signal) {
    attemptSignal.throwIfAborted()
    signal.throwIfAborted()
    if (!running) throw new Error('STEP web effect closed')
    store.assertOutsideTransaction()
    try {
      if (authorize(binding) !== true) throw new Error('STEP web effect denied')
    } catch {
      denied = true
      throw new Error('STEP web effect denied')
    }
    signal.throwIfAborted()
    attemptSignal.throwIfAborted()
    store.assertOutsideTransaction()
  }

  function reserve(attempt: StepWebAttempt, attemptSignal: AbortSignal) {
    checkAuthority(attemptSignal)
    // Reserve before DNS, so a competing first attempt cannot resolve or send.
    // This may conservatively leave a reservation for a send that never began.
    token = store.reserve(binding, attempt, attempts + 1)
    attempts++
  }

  async function verifyBeforeSend(active: AbortSignal) {
    active.throwIfAborted()
    signal.throwIfAborted()
    if (verifyCheckout && (await verifyCheckout()) !== true) {
      denied = true
      throw new Error('STEP web effect denied')
    }
  }

  function intermediate(
    outcome: 'rate_limited' | 'redirect',
    active: AbortSignal,
  ) {
    active.throwIfAborted()
    signal.throwIfAborted()
    store.assertOutsideTransaction()
    if (!running || !token) throw new Error('STEP web effect closed')
    store.settle(binding, token, outcome)
    token = undefined
  }

  try {
    checkAuthority()
    const prior = store.bind(binding)
    if (prior.status === 'terminal') {
      checkAuthority()
      return prior.feedback
    }
    if (prior.status !== 'ready') return failure('unavailable')

    let text: string
    if (operation.kind === 'search') {
      const result = await runStepSearch(
        { query: operation.query },
        {
          signal,
          authorizeAttempt: (_, active) => {
            checkAuthority(active)
            return true
          },
          async transport(outbound, active, checkSearchActive) {
            const provider = searchProvider(outbound.url)
            if (!provider) throw new SearchFailure('protocol rejected')
            const transport = createPinnedStepSearchTransport({
              resolve,
              send,
              beforeResolve(current) {
                checkSearchActive()
                reserve({ provider }, current)
                checkSearchActive()
              },
              verifyBeforeSend: verifyCheckout && verifyBeforeSend,
              beforeSend(current) {
                checkSearchActive()
                checkAuthority(current)
                checkSearchActive()
              },
            })
            const response = await transport(outbound, active)
            if (response.status === 429) {
              checkSearchActive()
              intermediate('rate_limited', active)
            }
            return response
          },
        },
      )
      text = JSON.stringify(result)
    } else {
      const result = await fetchPublicStepWebText(
        { url: operation.url },
        signal,
        {
          resolve,
          transport: createStepWebTransport(send),
          beforeResolve: (hop, active) => reserve({ hop }, active),
          verifyBeforeSend: verifyCheckout && verifyBeforeSend,
          beforeSend: checkAuthority,
          onRedirect: (active) => intermediate('redirect', active),
        },
      )
      // Return text only; never render returned HTML or pass through headers.
      text = result.text.replace(/[\p{Cc}\p{Cf}]/gu, (char) =>
        char === '\n' || char === '\t' ? char : ' ',
      )
    }
    checkAuthority()
    if (!text.trim() || Buffer.byteLength(text) > 256 * 1024)
      throw new StepWebError('response rejected')
    if (!token) return failure('unavailable')
    const result = { kind: 'result', text } as const
    store.settle(binding, token, result)
    token = undefined
    checkAuthority()
    return result
  } catch (error) {
    const feedback = failure(
      signal.aborted ? 'cancelled' : denied ? 'blocked' : errorCode(error),
    )
    try {
      store.assertOutsideTransaction()
      // Never finish a competing ready, pending or intermediate intent.
      // Only this run's reservations and known settlements confer ownership.
      if (token) store.settle(binding, token, feedback)
      else if (attempts > 0) store.finish(binding, attempts, feedback.code)
    } catch {
      // Leave ambiguous state alone; never retry effects on a journal error.
    }
    return feedback
  } finally {
    running = false
  }
}
