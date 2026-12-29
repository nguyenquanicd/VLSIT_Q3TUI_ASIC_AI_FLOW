import { lookup } from 'node:dns/promises'
import type { ClientRequest, IncomingMessage } from 'node:http'
import { Agent, type RequestOptions, request } from 'node:https'
import { isIP } from 'node:net'
import { checkServerIdentity } from 'node:tls'
import { isPublicStepWebAddress } from './step-web-address'

const maxUrlLength = 8192
const fetchHops = [0, 1, 2, 3] as const
const maxBytes = 256 * 1024
const maxTimeMs = 10_000
const redirects = new Set([301, 302, 303, 307, 308])
const mediaTypes = ['text/plain', 'text/html', 'text/markdown'] as const
type MediaType = (typeof mediaTypes)[number]

type Failure =
  | 'destination rejected'
  | 'redirect limit exceeded'
  | 'response rejected'
  | 'response too large'
  | 'timed out'
  | 'cancelled'
  | 'request failed'

export class StepWebError extends Error {
  constructor(readonly reason: Failure) {
    super(`STEP web: ${reason}`)
  }
}

type PinnedTarget = {
  hostname: string
  host: string
  path: string
  address: string
}
type WebResponse = {
  status: number
  header: (name: string) => string | undefined
  body: AsyncIterable<Uint8Array>
  close: () => void
}
type WebTransport = (
  target: PinnedTarget,
  signal: AbortSignal,
) => Promise<WebResponse>
type Dependencies = {
  resolve?: (hostname: string) => Promise<readonly string[]>
  transport?: WebTransport
  timeoutMs?: number
  beforeResolve?: (hop: FetchHop, signal: AbortSignal) => void
  verifyBeforeSend?: (signal: AbortSignal) => Promise<void>
  beforeSend?: (signal: AbortSignal) => void
  onRedirect?: (signal: AbortSignal) => void
}
type FetchHop = (typeof fetchHops)[number]
export type SendRequest = (
  options: RequestOptions,
  receive: (message: IncomingMessage) => void,
) => ClientRequest

type UrlTextCheck = (text: string) => boolean

function webUrl(input: string, base?: URL, allowText?: UrlTextCheck): URL {
  if (
    !input ||
    input.length > maxUrlLength ||
    /[\s\\\p{Cc}]/u.test(input) ||
    (!base && !/^https:\/\//i.test(input)) ||
    (allowText && !allowText(input))
  ) {
    throw new StepWebError('destination rejected')
  }
  const authority = /^(?:https:)?\/\/([^/?#]*)/i.exec(input)?.[1]
  if (
    (authority !== undefined && (!authority || authority.includes('@'))) ||
    (/^[a-z][a-z\d+.-]*:/i.test(input) && !/^https:\/\//i.test(input))
  ) {
    throw new StepWebError('destination rejected')
  }
  const url = URL.parse(input, base)
  if (
    url?.protocol !== 'https:' ||
    url.port ||
    url.username ||
    url.password ||
    url.href.length > maxUrlLength ||
    (allowText && url.href !== input && !allowText(url.href))
  ) {
    throw new StepWebError('destination rejected')
  }
  return url
}

/** Validate without DNS or rewriting the input snapshot. */
export function validateStepWebUrl(input: string, allowText: UrlTextCheck) {
  webUrl(input, undefined, allowText)
}

export async function publicTarget(
  url: URL,
  resolve: NonNullable<Dependencies['resolve']>,
): Promise<PinnedTarget> {
  const hostname = url.hostname.startsWith('[')
    ? url.hostname.slice(1, -1)
    : url.hostname
  let addresses: readonly string[]
  if (isIP(hostname)) {
    addresses = [hostname]
  } else {
    const name = hostname.replace(/\.$/, '')
    if (
      name.length > 253 ||
      !name.includes('.') ||
      name
        .split('.')
        .some((label) => !/^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(label)) ||
      /(?:^|\.)(?:localhost|local|internal|arpa|onion|alt|invalid|test|example)$/i.test(
        name,
      )
    ) {
      throw new StepWebError('destination rejected')
    }
    addresses = await resolve(name)
  }
  const [address] = addresses
  if (!address || !addresses.every(isPublicStepWebAddress)) {
    throw new StepWebError('destination rejected')
  }
  return { hostname, host: url.host, path: url.pathname + url.search, address }
}

export function responseHeader(
  message: IncomingMessage,
  name: string,
): string | undefined {
  let value: string | undefined
  for (let i = 0; i < message.rawHeaders.length; i += 2) {
    if (message.rawHeaders[i]?.toLowerCase() !== name) continue
    if (value !== undefined) throw new StepWebError('response rejected')
    value = message.rawHeaders[i + 1]
  }
  return value
}

// The socket endpoint is numeric; the HTTP and TLS identities stay at the origin.
export function pinnedHttpsOptions(target: PinnedTarget, signal: AbortSignal) {
  if (!isPublicStepWebAddress(target.address))
    throw new StepWebError('destination rejected')
  return {
    agent: new Agent({ keepAlive: false, maxCachedSessions: 0 }),
    protocol: 'https:',
    hostname: target.address,
    port: 443,
    servername: isIP(target.hostname) ? '' : target.hostname.replace(/\.$/, ''),
    rejectUnauthorized: true,
    checkServerIdentity: (_, cert) =>
      checkServerIdentity(target.hostname, cert),
    lookup: (_name, _options, callback) =>
      callback(new Error('Unexpected socket lookup'), '', 0),
    maxHeaderSize: 16 * 1024,
    signal,
  } satisfies RequestOptions
}

// Internal socket adapter. Use only a vetted numeric target, never the URL
// hostname as the socket address or the global agent for the connection.
export function createStepWebTransport(
  send: SendRequest = request,
): WebTransport {
  return (target, signal) =>
    new Promise((resolve, reject) => {
      const pinned = pinnedHttpsOptions(target, signal)
      const agent = pinned.agent
      const options: RequestOptions = {
        ...pinned,
        method: 'GET',
        path: target.path,
        headers: {
          Host: target.host,
          Accept: mediaTypes.join(', '),
          'Accept-Encoding': 'identity',
          Connection: 'close',
        },
      }
      try {
        const req = send(options, (message) => {
          resolve({
            status: message.statusCode ?? 0,
            header: (name) => responseHeader(message, name),
            body: message,
            close: () => {
              message.destroy()
              agent.destroy()
            },
          })
        })
        req.once('upgrade', (_message, socket) => {
          socket.destroy()
          agent.destroy()
          reject(new StepWebError('response rejected'))
        })
        req.once('error', (error) => {
          agent.destroy()
          reject(error)
        })
        req.end()
      } catch (error) {
        agent.destroy()
        reject(error)
      }
    })
}

async function readText(response: WebResponse, checkActive: () => void) {
  const encoding = response.header('content-encoding')?.trim().toLowerCase()
  const contentType = response.header('content-type')?.trim().toLowerCase()
  const [type, ...params] =
    contentType?.split(';').map((part) => part.trim()) ?? []
  const mediaType = mediaTypes.find((value) => value === type)
  if (
    response.status !== 200 ||
    (encoding !== undefined && encoding !== 'identity') ||
    !mediaType ||
    params.length > 1 ||
    (params.length === 1 &&
      !/^charset\s*=\s*(?:utf-8|"utf-8")$/.test(params[0] ?? ''))
  ) {
    throw new StepWebError('response rejected')
  }
  const length = response.header('content-length')
  if (length !== undefined && !/^\d+$/.test(length)) {
    throw new StepWebError('response rejected')
  }
  if (length !== undefined && Number(length) > maxBytes) {
    throw new StepWebError('response too large')
  }
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let bytes = 0
  let text = ''
  for await (const chunk of response.body) {
    checkActive()
    bytes += chunk.byteLength
    if (bytes > maxBytes) throw new StepWebError('response too large')
    text += decoder.decode(chunk, { stream: true })
  }
  checkActive()
  if (length !== undefined && bytes !== Number(length))
    throw new StepWebError('response rejected')
  return { mediaType, text: text + decoder.decode() }
}

const transport = createStepWebTransport()
export const resolveHost = async (hostname: string) =>
  (await lookup(`${hostname}.`, { all: true })).map(({ address }) => address)

/** Isolated transport, not a model tool or a grant to send project data. */
export async function fetchStepWebText(
  input: string,
  callerSignal?: AbortSignal,
  dependencies: Dependencies = {},
  allowUrlText?: UrlTextCheck,
): Promise<{ mediaType: MediaType; text: string }> {
  const controller = new AbortController()
  const signal = controller.signal
  const cancel = () => controller.abort(new StepWebError('cancelled'))
  const expire = () => controller.abort(new StepWebError('timed out'))
  const duration = Math.max(
    0,
    Math.min(maxTimeMs, dependencies.timeoutMs ?? maxTimeMs),
  )
  const deadline = performance.now() + duration
  const checkActive = () => {
    if (callerSignal?.aborted) cancel()
    if (performance.now() >= deadline) expire()
    signal.throwIfAborted()
  }
  const failure = new Promise<never>((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), {
      once: true,
    })
  })
  callerSignal?.addEventListener('abort', cancel, { once: true })
  if (callerSignal?.aborted) cancel()
  const timeout = setTimeout(expire, duration)
  const run = async () => {
    let url = webUrl(input, undefined, allowUrlText)
    for (const hop of fetchHops) {
      checkActive()
      dependencies.beforeResolve?.(hop, signal)
      checkActive()
      const target = await publicTarget(
        url,
        dependencies.resolve ?? resolveHost,
      )
      checkActive()
      if (dependencies.verifyBeforeSend)
        await dependencies.verifyBeforeSend(signal)
      checkActive()
      dependencies.beforeSend?.(signal)
      checkActive()
      const response = await (dependencies.transport ?? transport)(
        target,
        signal,
      )
      let closed = false
      const close = () => {
        if (!closed) {
          closed = true
          response.close()
        }
      }
      signal.addEventListener('abort', close, { once: true })
      try {
        checkActive()
        if (!redirects.has(response.status))
          return await readText(response, checkActive)
        if (hop === fetchHops.length - 1) break
        const location = response.header('location')
        if (!location) throw new StepWebError('response rejected')
        url = webUrl(location, url, allowUrlText)
        dependencies.onRedirect?.(signal)
      } finally {
        signal.removeEventListener('abort', close)
        close()
      }
    }
    throw new StepWebError('redirect limit exceeded')
  }
  try {
    return await Promise.race([failure, run()])
  } catch (error) {
    if (error instanceof StepWebError) throw error
    throw new StepWebError('request failed')
  } finally {
    clearTimeout(timeout)
    callerSignal?.removeEventListener('abort', cancel)
  }
}
