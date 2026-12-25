import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { OpenCode } from '@opencode/sdk'
import type { ConnectionConfig } from '../../../api/settings'
import { ModelFailure } from '../models/types'
import type { LoginStore } from './agent-login'
import { integrationId } from './hosts'
import { subscribe } from './subscriptions'

/** Stored in a session database in place of a credential. Never sent. */
export const placeholder = 'q3-runtime-placeholder'

export type Credential = {
  token: string
  accountId?: string
  /** The only host a ChatGPT login may be sent to. */
  host?: string
}

/**
 * Credentials stay in the connection's private store; a session database never
 * holds one. This is all that differs between providers there.
 */
export type CredentialSource = {
  /** Identifies the account whose stored sessions may be continued. */
  account(): Promise<string>
  /** Store the stand-in the SDK needs to select the provider. */
  register(sdk: OpenCode.Interface, signal: AbortSignal): Promise<void>
  /** For one request. Nothing when the provider's own tool holds the login. */
  current(): Promise<Credential | undefined>
  /** For requests the SDK makes outside a session, where no hook runs. */
  fetch?: (
    input: string | URL | Request,
    init?: RequestInit,
  ) => Promise<Response>
}

type Stored = Parameters<OpenCode.Interface['credential']['create']>[0]['value']

const digest = (value: string) =>
  createHash('sha256').update(value).digest('hex')

async function standIn(
  sdk: OpenCode.Interface,
  integrationID: string,
  value: Stored,
) {
  const shape = (v: Stored) =>
    JSON.stringify([v.type, 'methodID' in v && v.methodID, v.metadata ?? null])
  const active = (await sdk.credential.list()).find(
    (c) => c.active && c.integrationID === integrationID,
  )
  if (!active || shape(active.value) !== shape(value))
    await sdk.credential.create({ integrationID, value, activate: true })
}

/** The connection's environment variable, or the key in its login database. */
function apiKey(
  config: ConnectionConfig,
  environment: string | undefined,
  logins: LoginStore,
): CredentialSource {
  const integrationID = integrationId(config)
  let read: Promise<string> | undefined
  // Read once a source, so a replaced key applies from the next turn.
  const key = () => {
    read ??= (async () => {
      if (environment) return environment
      const value = await logins.resolve(integrationID)
      if (value.type !== 'key') throw new ModelFailure('auth')
      return value.key
    })()
    return read
  }
  return {
    account: async () => digest(await key()),
    register: async (sdk) => {
      await key()
      await standIn(sdk, integrationID, { type: 'key', key: placeholder })
    },
    current: async () => ({ token: await key() }),
  }
}

/** Where each ChatGPT sign-in method sends its requests. */
const chatgptHosts: Record<string, string> = {
  'chatgpt-token-sharing': 'api.openai.com',
  'chatgpt-browser': 'chatgpt.com',
  'chatgpt-headless': 'chatgpt.com',
}

function chatgpt(logins: LoginStore): CredentialSource {
  async function login() {
    const value = await logins.resolve('openai')
    const host = value.type === 'oauth' && chatgptHosts[value.methodID]
    if (value.type !== 'oauth' || !host) throw new ModelFailure('auth')
    const accountId = value.metadata?.accountID
    return {
      token: value.access,
      host,
      id: value.id,
      methodID: value.methodID,
      ...(typeof accountId === 'string' && { accountId }),
    }
  }
  return {
    async account() {
      const { accountId, id } = await login()
      return digest(accountId ?? id)
    },
    async register(sdk) {
      const { methodID, accountId } = await login()
      // The method and account select the endpoint and headers.
      await standIn(sdk, 'openai', {
        type: 'oauth',
        methodID,
        access: placeholder,
        refresh: placeholder,
        expires: Date.parse('9999-01-01'),
        ...(accountId && { metadata: { accountID: accountId } }),
      })
    },
    current: login,
    async fetch(input, init) {
      const request = new Request(input, init)
      if (request.headers.get('authorization') === `Bearer ${placeholder}`) {
        const { token, host, accountId } = await login()
        if (new URL(request.url).hostname !== host)
          return new Response(null, { status: 403 })
        request.headers.set('authorization', `Bearer ${token}`)
        if (accountId) request.headers.set('chatgpt-account-id', accountId)
      }
      return fetch(request)
    },
  }
}

const unreadable = randomUUID()

/** The Claude CLI holds the login; its own configuration names the account. */
function claudeAgent(): CredentialSource {
  return {
    async account() {
      try {
        const { oauthAccount } = JSON.parse(
          readFileSync(
            join(process.env.CLAUDE_CONFIG_DIR as string, '.claude.json'),
            'utf8',
          ),
        )
        if (typeof oauthAccount?.accountUuid === 'string')
          return digest(
            `${oauthAccount.accountUuid} ${oauthAccount.organizationUuid}`,
          )
      } catch {}
      // Unreadable: keep sessions only as long as this worker.
      return unreadable
    },
    register: (sdk, signal) =>
      subscribe(sdk, 'claude-agent', signal, () => {}).then(
        () => {},
        () => {
          throw new ModelFailure('auth')
        },
      ),
    current: async () => undefined,
  }
}

export function credentialSource(
  connection: { config: ConnectionConfig; key?: string },
  logins: LoginStore,
): CredentialSource {
  const { provider } = connection.config
  if (provider === 'claude-agent') return claudeAgent()
  if (provider === 'chatgpt') return chatgpt(logins)
  return apiKey(connection.config, connection.key, logins)
}
