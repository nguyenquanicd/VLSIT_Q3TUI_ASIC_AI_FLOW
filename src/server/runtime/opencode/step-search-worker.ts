import { addAbortListener } from 'node:events'
import { resolveStepWebSearch } from '../models/step-web-policy'
import { queryStepSearch } from './step-search'
import {
  parseSearchReply,
  type SearchReply,
  type SearchWorkerMessage,
  searchWorkerEnvironment,
} from './step-search-protocol'
import { SearchFailure, type SearchOutbound } from './step-search-wire'

export function runStepSearchWorker() {
  const directory = process.cwd()
  if (
    !process.send ||
    !Object.entries(searchWorkerEnvironment(directory)).every(
      ([key, value]) => process.env[key] === value,
    )
  )
    throw new SearchFailure('worker unavailable')

  const stop = new AbortController()
  const { signal } = stop
  let started = false
  let attempt = 0
  let pending: ReturnType<typeof Promise.withResolvers<SearchReply>> | undefined
  const disconnect = () => {
    stop.abort()
    if (process.connected) process.disconnect?.()
  }
  const send = (message: SearchWorkerMessage, done?: () => void) => {
    if (!process.connected || signal.aborted) return disconnect()
    process.send?.(message, (error) => {
      if (error) disconnect()
      else done?.()
    })
  }
  process.once('disconnect', () => stop.abort())

  // The SDK must use its injected fetch. Ambient fetch cannot bypass IPC.
  Object.defineProperty(globalThis, 'fetch', {
    value: () => {
      disconnect()
      throw new SearchFailure('protocol rejected')
    },
    configurable: false,
    writable: false,
  })

  const transport = async (
    outbound: SearchOutbound,
    attemptSignal: AbortSignal,
  ) => {
    attemptSignal.throwIfAborted()
    if (pending || attempt >= 2) throw new SearchFailure('protocol rejected')
    const request = Promise.withResolvers<SearchReply>()
    pending = request
    using _cancel = addAbortListener(attemptSignal, () => {
      disconnect()
      request.reject(new SearchFailure('cancelled'))
    })
    try {
      send({ type: 'send', attempt: ++attempt, outbound })
      const reply = await request.promise
      attemptSignal.throwIfAborted()
      return reply.status === 429
        ? new Response(null, { status: 429 })
        : new Response(reply.content, {
            headers: { 'content-type': 'application/json' },
          })
    } finally {
      pending = undefined
    }
  }

  async function run(input: unknown) {
    try {
      resolveStepWebSearch(input)
    } catch {
      send({ type: 'failed', reason: 'protocol rejected' }, disconnect)
      return
    }
    try {
      const result = await queryStepSearch(directory, input, {
        signal,
        // This only allows the IPC hop. The parent authorizes each real send.
        authorizeAttempt: () => true,
        transport,
      })
      send({ type: 'done', result }, disconnect)
    } catch (error) {
      send(
        {
          type: 'failed',
          reason:
            error instanceof SearchFailure ? error.reason : 'request failed',
        },
        disconnect,
      )
    }
  }

  process.on('message', (input: unknown) => {
    if (signal.aborted) return
    if (!started) {
      started = true
      void run(input)
      return
    }
    const reply = pending && parseSearchReply(input, attempt)
    if (!pending || !reply) return disconnect()
    const waiting = pending
    pending = undefined
    waiting.resolve(reply)
  })
}
