import { addAbortListener } from 'node:events'
import type { ClientRequest, IncomingMessage } from 'node:http'
import { request } from 'node:https'
import {
  rebuildSearchOutbound,
  SearchFailure,
  type SearchOutbound,
} from '../opencode/step-search-wire'
import {
  pinnedHttpsOptions,
  publicTarget,
  resolveHost,
  responseHeader,
  type SendRequest,
} from './step-web'
import { resolveStepWebSearch } from './step-web-policy'

const maxBytes = 128 * 1024
const maxTimeMs = 10_000

type Dependencies = {
  resolve?: (hostname: string) => Promise<readonly string[]>
  send?: SendRequest
  timeoutMs?: number
  beforeResolve?: (signal: AbortSignal) => void
  verifyBeforeSend?: (signal: AbortSignal) => Promise<void>
  beforeSend?: (signal: AbortSignal) => void
}

async function searchResponse(
  message: IncomingMessage,
  checkActive: () => void,
): Promise<Response> {
  // The SDK may fall back on this status only. Do not relay any of its data.
  if (message.statusCode === 429) return new Response(null, { status: 429 })
  try {
    const header = (name: string) => responseHeader(message, name)
    const media = header('content-type')?.trim().toLowerCase()
    const encoding = header('content-encoding')
    const transfer = header('transfer-encoding')?.toLowerCase()
    const length = header('content-length')
    if (
      message.statusCode !== 200 ||
      !media ||
      !/^application\/json(?:\s*;\s*charset=utf-8)?$/.test(media) ||
      (encoding !== undefined && encoding !== 'identity') ||
      (transfer !== undefined &&
        (transfer !== 'chunked' || length !== undefined)) ||
      header('mcp-session-id') !== undefined ||
      (length !== undefined && !/^\d+$/.test(length))
    )
      throw new SearchFailure('response rejected')
    if (length !== undefined && Number(length) > maxBytes)
      throw new SearchFailure('response too large')

    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
    let bytes = 0
    let text = ''
    for await (const chunk of message) {
      checkActive()
      bytes += chunk.byteLength
      if (bytes > maxBytes) throw new SearchFailure('response too large')
      text += decoder.decode(chunk, { stream: true })
    }
    checkActive()
    if (!message.complete || (length !== undefined && bytes !== Number(length)))
      throw new SearchFailure('response rejected')
    text += decoder.decode()
    // Leave provider-specific interpretation to G6; do not pass invalid JSON.
    JSON.parse(text)
    return new Response(text, {
      headers: { 'content-type': 'application/json' },
    })
  } catch (error) {
    if (error instanceof SearchFailure) throw error
    throw new SearchFailure('response rejected')
  }
}

/** Isolated G6 transport. No production wiring or grant to send project data. */
export function createPinnedStepSearchTransport({
  resolve = resolveHost,
  send = request,
  timeoutMs = maxTimeMs,
  beforeResolve,
  verifyBeforeSend,
  beforeSend,
}: Dependencies = {}) {
  return async (
    input: SearchOutbound,
    caller: AbortSignal,
  ): Promise<Response> => {
    if (caller.aborted) throw new SearchFailure('cancelled')
    const duration = Number.isFinite(timeoutMs)
      ? Math.max(0, Math.min(maxTimeMs, timeoutMs))
      : maxTimeMs
    const deadline = performance.now() + duration
    let outbound: SearchOutbound
    try {
      outbound = rebuildSearchOutbound(input, (query) =>
        resolveStepWebSearch({ query }),
      )
    } catch {
      throw new SearchFailure('protocol rejected')
    }

    const controller = new AbortController()
    const { signal } = controller
    const cancel = () => controller.abort(new SearchFailure('cancelled'))
    const expire = () => controller.abort(new SearchFailure('timed out'))
    const checkActive = () => {
      if (caller.aborted) cancel()
      if (performance.now() >= deadline) expire()
      signal.throwIfAborted()
    }
    const failure = Promise.withResolvers<never>()
    using _caller = addAbortListener(caller, cancel)
    using _abort = addAbortListener(signal, () => failure.reject(signal.reason))
    const timer = setTimeout(expire, Math.max(0, deadline - performance.now()))
    const run = async () => {
      checkActive()
      beforeResolve?.(signal)
      checkActive()
      const target = await publicTarget(new URL(outbound.url), resolve)
      // A resolver may finish after the request has already been cancelled.
      checkActive()
      if (verifyBeforeSend) await verifyBeforeSend(signal)
      checkActive()
      const pinned = pinnedHttpsOptions(target, signal)
      let req: ClientRequest | undefined
      let message: IncomingMessage | undefined
      const close = () => {
        message?.destroy()
        req?.destroy()
        pinned.agent.destroy()
      }
      using _close = addAbortListener(signal, close)
      try {
        beforeSend?.(signal)
        checkActive()
        const reply = await new Promise<IncomingMessage>((resolve, reject) => {
          req = send(
            {
              ...pinned,
              method: 'POST',
              path: target.path,
              headers: {
                ...outbound.headers,
                Host: target.host,
                'Content-Length': Buffer.byteLength(outbound.body),
                Connection: 'close',
              },
            },
            (incoming) => {
              incoming.once('error', reject)
              message = incoming
              if (signal.aborted) incoming.destroy()
              resolve(incoming)
            },
          )
          req.once('error', reject)
          req.once('upgrade', (_message, socket) => {
            socket.destroy()
            reject(new SearchFailure('response rejected'))
          })
          req.end(outbound.body)
        })
        checkActive()
        const response = await searchResponse(reply, checkActive)
        checkActive()
        return response
      } finally {
        close()
      }
    }
    try {
      return await Promise.race([failure.promise, run()])
    } catch (error) {
      checkActive()
      if (error instanceof SearchFailure) throw error
      throw new SearchFailure('request failed')
    } finally {
      clearTimeout(timer)
    }
  }
}
