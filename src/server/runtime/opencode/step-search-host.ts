import { type ChildProcess, type ForkOptions, fork } from 'node:child_process'
import { addAbortListener } from 'node:events'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveStepWebSearch } from '../models/step-web-policy'
import { searchDeadlineMs, searchTransportReply } from './step-search'
import {
  hasFields,
  ipcRecord,
  parseSearchResult,
  type SearchResponseMessage,
  type SearchResult,
  searchFailureReason,
  searchWorkerEnvironment,
} from './step-search-protocol'
import {
  rebuildSearchOutbound,
  SearchFailure,
  type SearchFailureReason,
  type SearchOutbound,
  type SearchProvider,
  searchProvider,
} from './step-search-wire'

type Dependencies = {
  signal: AbortSignal
  authorizeAttempt: (
    attempt: Readonly<{ provider: SearchProvider; number: 1 | 2 }>,
    signal: AbortSignal,
  ) => boolean | Promise<boolean>
  // Production callers must explicitly inject the trusted G7 pinned transport.
  transport: (
    outbound: SearchOutbound,
    signal: AbortSignal,
    checkActive: () => void,
  ) => Promise<Response>
}

const compiled = Bun.main.includes('$bunfs') || Bun.main.includes('~BUN')
const command = '--internal-step-search'

type Spawn = (
  entry: string,
  args: string[],
  options: ForkOptions,
) => ChildProcess

function removeScratch(directory: string) {
  try {
    rmSync(directory, { recursive: true, force: true })
  } catch {
    throw new SearchFailure('worker unavailable')
  }
}

/** Private one-shot search; no default transport, registration or STEP grant. */
export async function runStepSearch(
  proposal: unknown,
  { signal: caller, authorizeAttempt, transport }: Dependencies,
  spawn: Spawn = fork,
): Promise<SearchResult> {
  let query: string
  try {
    query = resolveStepWebSearch(proposal)
  } catch {
    throw new SearchFailure('request rejected')
  }
  if (caller.aborted) throw new SearchFailure('cancelled')
  if (
    process.platform !== 'linux' ||
    typeof authorizeAttempt !== 'function' ||
    typeof transport !== 'function'
  )
    throw new SearchFailure('worker unavailable')

  const deadline = performance.now() + searchDeadlineMs
  let directory: string | undefined
  try {
    directory = mkdtempSync(join(realpathSync(tmpdir()), 'q3-step-search-'))
    const child = spawn(
      compiled
        ? command
        : fileURLToPath(new URL('../../main.ts', import.meta.url)),
      compiled ? [] : [command],
      {
        cwd: directory,
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        serialization: 'json',
        execArgv: compiled ? [] : ['--no-env-file', '--no-install'],
        env: searchWorkerEnvironment(directory),
      },
    )

    const closed = new Promise<void>((resolve) =>
      child.once('close', () => resolve()),
    )
    const outcome = Promise.withResolvers<SearchResult>()
    const controller = new AbortController()
    const { signal } = controller
    const sent = new Set<SearchProvider>()
    let pending = false
    let lastStatus: 200 | 429 | undefined
    let winner: SearchProvider | undefined

    function finish(value: SearchResult | SearchFailureReason) {
      if (signal.aborted) return
      const error =
        typeof value === 'string' ? new SearchFailure(value) : undefined
      controller.abort(error)
      if (error) outcome.reject(error)
      else if (typeof value !== 'string') outcome.resolve(value)
    }
    function active() {
      if (caller.aborted) finish('cancelled')
      else if (performance.now() >= deadline) finish('timed out')
      else if (!child.connected) finish('worker unavailable')
      return !signal.aborted
    }
    const failWorker = () => {
      if (active()) finish('worker unavailable')
    }
    function send(message: { query: string } | SearchResponseMessage) {
      if (!active()) return
      try {
        child.send(message, (error) => {
          if (error) failWorker()
        })
      } catch {
        failWorker()
      }
    }

    async function relay(input: unknown, number: 1 | 2) {
      let outbound: ReturnType<typeof rebuildSearchOutbound>
      try {
        outbound = rebuildSearchOutbound(input, (value) => {
          if (value !== query) throw new SearchFailure('protocol rejected')
          return query
        })
      } catch {
        return finish('protocol rejected')
      }
      const provider = searchProvider(outbound.url)
      if (!provider || sent.has(provider)) return finish('protocol rejected')

      let allowed: boolean
      try {
        allowed = await authorizeAttempt({ provider, number }, signal)
      } catch {
        if (active()) finish('attempt denied')
        return
      }
      if (!active()) return
      if (allowed !== true) return finish('attempt denied')
      sent.add(provider)
      try {
        const response = await transport(outbound, signal, () => {
          // Timers may not have run yet when DNS returns or a synchronous
          // authorization or journal operation consumed the remaining budget.
          active()
          signal.throwIfAborted()
        })
        // Also dispose a response returned after the attempt was already closed.
        active()
        const reply = await searchTransportReply(outbound, response, signal)
        if (!active()) return
        lastStatus = reply.status
        if (reply.status === 200) winner = provider
        pending = false
        send({ type: 'reply', attempt: number, ...reply })
      } catch (error) {
        if (active())
          finish(
            error instanceof SearchFailure && searchFailureReason(error.reason)
              ? error.reason
              : 'request failed',
          )
      }
    }

    child.on('message', (input: unknown) => {
      if (!active()) return
      const message = ipcRecord(input)
      if (
        !pending &&
        message.type === 'send' &&
        hasFields(message, 'type', 'attempt', 'outbound')
      ) {
        const number = sent.size === 0 ? 1 : 2
        if (
          message.attempt !== number ||
          sent.size >= 2 ||
          (number === 2 && lastStatus !== 429)
        )
          return finish('protocol rejected')
        pending = true
        void relay(message.outbound, number)
        return
      }
      if (
        !pending &&
        message.type === 'done' &&
        winner &&
        hasFields(message, 'type', 'result')
      ) {
        const result = parseSearchResult(message.result, winner)
        if (result) return finish(result)
      }
      if (
        !pending &&
        message.type === 'failed' &&
        hasFields(message, 'type', 'reason') &&
        searchFailureReason(message.reason)
      )
        return finish(message.reason)
      finish('protocol rejected')
    })
    child.once('disconnect', failWorker)
    child.once('exit', failWorker)
    child.on('error', failWorker)
    const timer = setTimeout(
      () => finish('timed out'),
      Math.max(0, deadline - performance.now()),
    )
    using _cancel = addAbortListener(caller, () => finish('cancelled'))
    send({ query })
    try {
      return await outcome.promise
    } finally {
      clearTimeout(timer)
      // No further authorization, sends or replies can occur once settled.
      child.kill('SIGKILL')
      await closed
    }
  } catch (error) {
    if (error instanceof SearchFailure) throw error
    throw new SearchFailure('worker unavailable')
  } finally {
    if (directory) removeScratch(directory)
  }
}
