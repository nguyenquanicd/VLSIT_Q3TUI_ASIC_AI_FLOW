import { setTimeout as delay } from 'node:timers/promises'
import type { OpenCode } from '@opencode/sdk'
import { ApiError } from '../../../api/error'
import type { ChatGPTSignIn } from '../../../api/settings'
import { modelSnapshot, type ReasoningCatalog } from './reasoning'

type Provider = 'chatgpt' | 'claude-agent'
type Prompt = (value: { url: string; instructions?: string }) => void
export const defaultChatGPTSignIn: ChatGPTSignIn = 'chatgpt-token-sharing'
const chatMethods = [
  defaultChatGPTSignIn,
  'chatgpt-browser',
  'chatgpt-headless',
]
const external = 'claude-login'

export function isChatGPTSignIn(value: unknown): value is ChatGPTSignIn {
  return typeof value === 'string' && chatMethods.includes(value)
}

function check(signal: AbortSignal) {
  if (signal.aborted) throw new DOMException('Sign-in cancelled.', 'AbortError')
}

function hasControls(value: string, includeSpace = false) {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code < (includeSpace ? 33 : 32) || code === 127) return true
  }
  return false
}

// Provider plugins register after the initial key/environment catalog.
async function method(
  host: OpenCode.Interface,
  provider: Provider,
  signal: AbortSignal,
  variant: ChatGPTSignIn,
) {
  const id = provider === 'chatgpt' ? 'openai' : provider
  for (let poll = 0; poll < 120; poll++) {
    check(signal)
    const catalog = await host.integration.list(undefined, { signal })
    const methods = catalog.data.find((item) => item.id === id)?.methods ?? []
    if (provider === 'claude-agent') {
      if (methods.some((m) => m.type === 'external' && m.id === external))
        return external
    } else {
      if (methods.some((m) => m.type === 'oauth' && m.id === variant))
        return variant
    }
    await delay(250, undefined, { signal })
  }
  throw new Error('Subscription method unavailable.')
}

async function chatgpt(
  host: OpenCode.Interface,
  methodID: ChatGPTSignIn,
  signal: AbortSignal,
  prompt: Prompt,
) {
  const oauth = host.integration.oauth
  const integrationID = 'openai'
  const { data: attempt } = await oauth.connect(
    { integrationID, methodID },
    { signal },
  )
  const ref = { integrationID, attemptID: attempt.attemptID }
  try {
    check(signal)
    // Browser and device methods start their callback in connect().
    const url = new URL(attempt.url)
    const instructions = attempt.instructions ?? ''
    if (
      attempt.mode !== 'auto' ||
      url.origin !== 'https://auth.openai.com' ||
      url.username ||
      url.password ||
      attempt.url.length > 8192 ||
      hasControls(attempt.url, true) ||
      instructions.length > 512 ||
      hasControls(instructions) ||
      (methodID === 'chatgpt-headless' &&
        (url.pathname !== '/codex/device' ||
          url.search ||
          url.hash ||
          !/^Enter code: [A-Z0-9-]{1,64}$/.test(instructions)))
    )
      throw new Error('Unsupported authorization prompt.')
    prompt({ url: attempt.url, instructions: attempt.instructions })
    for (;;) {
      check(signal)
      const { data } = await oauth.status(ref, { signal })
      check(signal)
      if (data.status === 'complete') return
      if (data.status !== 'pending' || Date.now() >= attempt.time.expires)
        throw new Error('Authorization ended.')
      await delay(500, undefined, { signal })
    }
  } catch (error) {
    await oauth.cancel(ref).catch(() => {})
    throw error
  }
}

async function active(host: OpenCode.Interface, provider: Provider) {
  return (await host.credential.list()).find(
    (c) =>
      c.active &&
      (provider === 'chatgpt'
        ? c.integrationID === 'openai' &&
          c.value.type === 'oauth' &&
          chatMethods.includes(c.value.methodID)
        : c.integrationID === 'claude-agent' &&
          c.value.type === 'external' &&
          c.value.methodID === external),
  )
}

async function discover(
  host: OpenCode.Interface,
  provider: Provider,
  signal: AbortSignal,
) {
  const credential = await active(host, provider)
  const empty: {
    stored: boolean
    models: string[]
    reasoning: ReasoningCatalog
  } = { stored: false, models: [], reasoning: [] }
  if (!credential) return empty
  const id = credential.integrationID
  for (let poll = 0; poll < (provider === 'claude-agent' ? 140 : 40); poll++) {
    check(signal)
    const catalog = await host.integration.list(undefined, { signal })
    const integration = catalog.data.find((i) => i.id === id)
    const connection = integration?.connections.find(
      (c) => c.type === 'credential' && c.id === credential.id,
    )
    if (connection?.status?.status === 'needs_auth') return empty
    if (
      connection &&
      integration?.methods.some(
        (m) =>
          'id' in m &&
          'methodID' in credential.value &&
          m.id === credential.value.methodID,
      )
    ) {
      const catalog = modelSnapshot(
        (await host.model.list(undefined, { signal })).data,
        id,
      )
      if (catalog.models.length) return { stored: true, ...catalog }
    }
    await delay(250, undefined, { signal })
  }
  // An external marker alone says nothing about Claude Code login.
  return empty
}

export async function subscribe(
  host: OpenCode.Interface,
  provider: Provider,
  signal: AbortSignal,
  prompt: Prompt,
  variant: ChatGPTSignIn = defaultChatGPTSignIn,
): Promise<void> {
  try {
    const methodID = await method(host, provider, signal, variant)
    check(signal)
    if (provider === 'chatgpt')
      return await chatgpt(host, variant, signal, prompt)
    // External connection creation records a marker and triggers the SDK probe.
    // Claude Code authentication belongs to the caller's isolated environment.
    if (!(await active(host, provider))) {
      check(signal)
      await host.integration.connect.external(
        { integrationID: provider, methodID },
        { signal },
      )
    }
    const result = await discover(host, provider, signal)
    check(signal)
    if (result.stored) return
  } catch {
    check(signal)
    throw new ApiError('UNAVAILABLE', 'Subscription sign-in unavailable.')
  }
  throw new ApiError('BLOCKED', 'Claude Code login required.')
}

export async function subscriptionCatalog(
  host: OpenCode.Interface,
  provider: Provider,
  signal = new AbortController().signal,
) {
  try {
    return await discover(host, provider, signal)
  } catch {
    check(signal)
    throw new ApiError('UNAVAILABLE', 'Subscription models unavailable.')
  }
}

export async function subscriptionModels(
  host: OpenCode.Interface,
  provider: Provider,
  signal?: AbortSignal,
): Promise<{ stored: boolean; models: string[] }> {
  const { stored, models } = await subscriptionCatalog(host, provider, signal)
  return { stored, models }
}
