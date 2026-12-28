import { expect, test } from 'bun:test'
import type { OpenCode } from '@opencode/sdk'
import { modelSnapshot } from '../../src/server/runtime/opencode/reasoning'
import {
  subscribe,
  subscriptionCatalog,
  subscriptionModels,
} from '../../src/server/runtime/opencode/subscriptions'

const url = 'https://auth.openai.com/api/accounts/authorize?state=fixture'
const methodID = 'chatgpt-token-sharing'
const oauth = { type: 'oauth', id: methodID }
const legacyBrowser = { type: 'oauth', id: 'chatgpt-browser' }
const device = { type: 'oauth', id: 'chatgpt-headless' }
const external = { type: 'external', id: 'claude-login' }
const ref = { integrationID: 'openai', attemptID: 'attempt' }

function fixture() {
  const calls: unknown[] = []
  const state = {
    mode: 'auto',
    url,
    instructions: 'Use your browser.',
    statuses: ['complete'],
    initial: true,
    headlessAvailable: true,
    listed: () => {},
    needsAuth: false,
    credentials: [] as {
      active: boolean
      integrationID: string
      id: string
      value: { type: string; methodID?: string }
    }[],
  }
  function add(integrationID: string, method: typeof oauth) {
    state.credentials.push({
      active: true,
      id: 'account',
      integrationID,
      value: { type: method.type, methodID: method.id },
    })
  }
  const host = {
    integration: {
      async list() {
        const connections = state.credentials.map((c) => ({
          type: 'credential',
          id: c.id,
          status: state.needsAuth
            ? { status: 'needs_auth', message: 'private detail' }
            : undefined,
        }))
        const methods = [legacyBrowser]
        if (state.headlessAvailable) methods.push(device)
        if (!state.initial) methods.push(oauth)
        state.initial = false
        state.listed()
        return {
          data: [
            { id: 'openai', methods, connections },
            { id: 'claude-agent', methods: [external], connections },
          ],
        }
      },
      oauth: {
        async connect(input: unknown) {
          calls.push(input)
          return {
            data: {
              attemptID: ref.attemptID,
              mode: state.mode,
              paste: true,
              url: state.url,
              instructions: state.instructions,
              time: { expires: Date.now() + 60000 },
            },
          }
        },
        async status(input: unknown) {
          calls.push(input)
          return {
            data: { status: state.statuses.shift(), message: 'private detail' },
          }
        },
        async complete() {
          calls.push('unexpected manual completion')
        },
        async cancel(input: unknown) {
          calls.push({ cancel: input })
        },
      },
      connect: {
        async external(input: unknown) {
          calls.push(input)
          add('claude-agent', external)
        },
      },
    },
    credential: {
      async list() {
        return state.credentials
      },
    },
    model: {
      async list() {
        return {
          data: [
            {
              providerID: 'openai',
              id: 'vendor/model',
              enabled: true,
              type: 'chat',
              variants: [
                { id: 'low', settings: { reasoningEffort: 'low' } },
                { id: 'low', settings: { reasoningEffort: 'low' } },
                { id: 'none', settings: { reasoningEffort: 'none' } },
                { id: 'high', settings: { serviceTier: 'priority' } },
                { id: 'speed' },
                ...[
                  '',
                  'default',
                  'Default',
                  'x y',
                  'x\n',
                  'x\u001b',
                  'x\u0085',
                  'x'.repeat(129),
                  'x'.repeat(128),
                ].map((id) => ({
                  id,
                  settings: { reasoningEffort: 'low' },
                })),
              ],
            },
            {
              providerID: 'openai',
              id: 'disabled',
              enabled: false,
              variants: [{ id: 'low', settings: { reasoningEffort: 'low' } }],
            },
            {
              providerID: 'openai',
              id: 'embedding',
              enabled: true,
              type: 'embedding',
              variants: [{ id: 'low', settings: { reasoningEffort: 'low' } }],
            },
            {
              providerID: 'claude-agent',
              id: 'claude',
              enabled: true,
              variants: [
                { id: 'medium', settings: { effort: 'medium' } },
                { id: 'fast', settings: { serviceTier: 'priority' } },
              ],
            },
            { providerID: 'claude-agent', id: 'simple', enabled: true },
            {
              providerID: 'anthropic',
              id: 'direct',
              enabled: true,
              type: 'chat',
              variants: [
                { id: 'thinking', settings: { thinking: { type: 'enabled' } } },
                { id: 'none', settings: { thinking: { type: 'disabled' } } },
                { id: 'speed', settings: { thinking: { speed: 'fast' } } },
              ],
            },
          ],
        }
      },
    },
  } as unknown as OpenCode.Interface
  const controller = new AbortController()
  const prompt = (value: unknown) => {
    calls.push(value)
  }
  return { host, state, calls, add, controller, prompt }
}

test('waits for default ChatGPT registration and lets the SDK finish automatic OAuth', async () => {
  const { host, state, calls, controller, prompt } = fixture()
  state.statuses = ['pending', 'complete']
  await subscribe(host, 'chatgpt', controller.signal, prompt)
  expect(calls).toEqual([
    { integrationID: 'openai', methodID },
    { url, instructions: 'Use your browser.' },
    ref,
    ref,
  ])
})

test('aborting the browser prompt cancels the exact attempt without exposing the reason', async () => {
  const { host, state, calls, controller } = fixture()
  state.initial = false
  await expect(
    subscribe(host, 'chatgpt', controller.signal, () =>
      controller.abort('private detail'),
    ),
  ).rejects.toMatchObject({ name: 'AbortError', message: 'Sign-in cancelled.' })
  expect(calls.at(-1)).toEqual({ cancel: ref })
})

test('legacy browser and device start only the selected method and use SDK completion', async () => {
  for (const variant of ['chatgpt-browser', 'chatgpt-headless'] as const) {
    const { host, state, calls, controller, prompt } = fixture()
    if (variant === 'chatgpt-headless') {
      state.url = 'https://auth.openai.com/codex/device'
      state.instructions = 'Enter code: AB12-CD34'
    }
    await subscribe(host, 'chatgpt', controller.signal, prompt, variant)
    expect(calls).toEqual([
      { integrationID: 'openai', methodID: variant },
      { url: state.url, instructions: state.instructions },
      ref,
    ])
  }
})

test('awaiting an unavailable explicit method never opens a different method', async () => {
  const { host, state, calls, controller, prompt } = fixture()
  const listed = Promise.withResolvers<void>()
  state.headlessAvailable = false
  state.listed = listed.resolve
  const pending = subscribe(
    host,
    'chatgpt',
    controller.signal,
    prompt,
    'chatgpt-headless',
  )
  await listed.promise
  controller.abort()
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  expect(calls).toEqual([])
})

test('native Anthropic thinking overlays remain distinct from external Claude efforts', async () => {
  const { host } = fixture()
  expect(modelSnapshot((await host.model.list()).data, 'anthropic')).toEqual({
    models: ['direct'],
    reasoning: [['direct', ['thinking', 'none']]],
  })
})

test('rejects malformed device prompts privately and cancels their exact attempt', async () => {
  for (const [link, instructions] of [
    ['https://auth.openai.com/codex/device?other=1', 'Enter code: ABCD'],
    ['https://auth.openai.com/codex/device', 'Enter code: ABCD\nraw details'],
    ['https://auth.openai.com/api/accounts/authorize', 'Enter code: ABCD'],
  ] as const) {
    const { host, state, calls, controller, prompt } = fixture()
    state.url = link
    state.instructions = instructions
    await expect(
      subscribe(host, 'chatgpt', controller.signal, prompt, 'chatgpt-headless'),
    ).rejects.toMatchObject({
      code: 'UNAVAILABLE',
      message: 'Subscription sign-in unavailable.',
    })
    expect(calls).toEqual([
      { integrationID: 'openai', methodID: 'chatgpt-headless' },
      { cancel: ref },
    ])
  }
})

for (const failure of ['failed', 'expired', 'code', 'unsafe URL']) {
  test(`rejects ${failure} and releases the attempt without forwarding SDK diagnostics`, async () => {
    const { host, state, calls, controller, prompt } = fixture()
    state.initial = false
    state.statuses = [failure]
    if (failure === 'code') state.mode = 'code'
    if (failure === 'unsafe URL')
      state.url = 'https://auth.openai.com.example.invalid/'
    await expect(
      subscribe(host, 'chatgpt', controller.signal, prompt),
    ).rejects.toMatchObject({
      code: 'UNAVAILABLE',
      message: 'Subscription sign-in unavailable.',
    })
    expect(calls.at(-1)).toEqual({ cancel: ref })
    if (failure === 'code' || failure === 'unsafe URL')
      expect(calls).toHaveLength(2)
  })
}

test('ChatGPT discovery requires active subscription credentials and filters chat models', async () => {
  const { host, state, add } = fixture()
  state.initial = false
  add('openai', { type: 'key', id: 'api' })
  add('openai', { type: 'oauth', id: 'unknown' })
  expect(await subscriptionModels(host, 'chatgpt')).toEqual({
    stored: false,
    models: [],
  })
  add('openai', oauth)
  expect(await subscriptionModels(host, 'chatgpt')).toEqual({
    stored: true,
    models: ['vendor/model'],
  })
  state.needsAuth = true
  expect(await subscriptionModels(host, 'chatgpt')).toEqual({
    stored: false,
    models: [],
  })
})

test('Claude external credentials require a usable login and do not start an OAuth flow', async () => {
  const { host, state, calls, controller, prompt } = fixture()
  state.needsAuth = true
  await expect(
    subscribe(host, 'claude-agent', controller.signal, prompt),
  ).rejects.toMatchObject({ code: 'BLOCKED' })
  expect(await subscriptionModels(host, 'claude-agent')).toEqual({
    stored: false,
    models: [],
  })
  state.needsAuth = false
  await subscribe(host, 'claude-agent', controller.signal, prompt)
  expect(calls).toEqual([
    { integrationID: 'claude-agent', methodID: 'claude-login' },
  ])
  expect(await subscriptionModels(host, 'claude-agent')).toEqual({
    stored: true,
    models: ['claude', 'simple'],
  })
})

test('subscription catalogs expose only safe reasoning variants of enabled chat entries', async () => {
  const { host, state, add, calls } = fixture()
  state.initial = false
  add('openai', oauth)
  add('claude-agent', external)
  expect(await subscriptionCatalog(host, 'chatgpt')).toEqual({
    stored: true,
    models: ['vendor/model'],
    reasoning: [['vendor/model', ['low', 'none', 'x'.repeat(128)]]],
  })
  expect(await subscriptionCatalog(host, 'claude-agent')).toEqual({
    stored: true,
    models: ['claude', 'simple'],
    reasoning: [
      ['claude', ['medium']],
      ['simple', []],
    ],
  })
  state.needsAuth = true
  expect(await subscriptionCatalog(host, 'claude-agent')).toEqual({
    stored: false,
    models: [],
    reasoning: [],
  })
  expect(calls).toEqual([])
})
