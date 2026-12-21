import { expect, test } from 'bun:test'
import type { OpenCode } from '@opencode/sdk'
import {
  subscribe,
  subscriptionModels,
} from '../../src/server/runtime/opencode/subscriptions'

const url = 'https://auth.openai.com/api/accounts/authorize?state=fixture'
const methodID = 'chatgpt-token-sharing'
const oauth = { type: 'oauth', id: methodID }
const external = { type: 'external', id: 'claude-login' }
const ref = { integrationID: 'openai', attemptID: 'attempt' }

function fixture() {
  const calls: unknown[] = []
  const state = {
    mode: 'auto',
    url,
    statuses: ['complete'],
    initial: true,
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
        const methods = [{ type: 'oauth', id: 'chatgpt-browser' }]
        if (!state.initial) methods.push(oauth)
        state.initial = false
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
              instructions: 'Use your browser.',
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
            },
            { providerID: 'openai', id: 'disabled', enabled: false },
            {
              providerID: 'openai',
              id: 'embedding',
              enabled: true,
              type: 'embedding',
            },
            { providerID: 'claude-agent', id: 'claude', enabled: true },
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
    models: ['claude'],
  })
})
