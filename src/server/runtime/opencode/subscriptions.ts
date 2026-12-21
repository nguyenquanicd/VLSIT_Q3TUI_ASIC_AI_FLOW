import { setTimeout as delay } from 'node:timers/promises'
import type { OpenCode } from '@opencode/sdk'
import { ApiError } from '../../../api/error'

type Provider = 'chatgpt' | 'claude-agent'
type Prompt = (value: { url: string; instructions?: string }) => void
const preferred = 'chatgpt-token-sharing'
const chatMethods = [preferred, 'chatgpt-browser', 'chatgpt-headless']
const external = 'claude-login'

function check(signal: AbortSignal) {
  if (signal.aborted) throw new DOMException('Sign-in cancelled.', 'AbortError')
}

// Provider plugins register after the initial key/environment catalog.
async function method(
  host: OpenCode.Interface,
  provider: Provider,
  signal: AbortSignal,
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
      if (methods.some((m) => m.type === 'oauth' && m.id === preferred))
        return preferred
      if (
        poll >= 20 &&
        methods.some((m) => m.type === 'oauth' && m.id === 'chatgpt-browser')
      )
        return 'chatgpt-browser'
    }
    await delay(250, undefined, { signal })
  }
  throw new Error('Subscription method unavailable.')
}

async function chatgpt(
  host: OpenCode.Interface,
  methodID: string,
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
    // Both browser methods start the callback in connect(). complete() is
    // for submitted codes, which the one-way prompt cannot collect.
    const url = new URL(attempt.url)
    if (
      attempt.mode !== 'auto' ||
      url.origin !== 'https://auth.openai.com' ||
      url.username ||
      url.password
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
  const empty = { stored: false, models: [] }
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
      const models = (await host.model.list(undefined, { signal })).data
        .filter(
          (m) =>
            m.providerID === id && m.enabled && (!m.type || m.type === 'chat'),
        )
        .map((m) => m.id)
      if (models.length) return { stored: true, models }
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
): Promise<void> {
  try {
    const methodID = await method(host, provider, signal)
    check(signal)
    if (provider === 'chatgpt')
      return await chatgpt(host, methodID, signal, prompt)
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

export async function subscriptionModels(
  host: OpenCode.Interface,
  provider: Provider,
  signal = new AbortController().signal,
): Promise<{ stored: boolean; models: string[] }> {
  try {
    return await discover(host, provider, signal)
  } catch {
    check(signal)
    throw new ApiError('UNAVAILABLE', 'Subscription models unavailable.')
  }
}
