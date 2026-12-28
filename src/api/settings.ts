import type {
  ExecutionId,
  ModelRequestId,
  RequestOptions,
  Revision,
  Timestamp,
} from './common'

export type SettingsLayer = 'user' | 'project' | 'session'

export type BranchReturnPolicy = 'stop' | 'keep_running' | 'wait' | 'ask'

export interface ModelOptions {
  json?: boolean
  max_output_tokens?: number
  pricing?: {
    currency: string
    input: number
    output: number
    cache_read?: number
    cache_write?: number
    reasoning?: number
  }
}

/** Configuration contains only the name of a credential environment variable. */
export type ConnectionConfig = { models?: Record<string, ModelOptions> } & (
  | {
      provider: 'openai' | 'anthropic' | 'openai-compatible'
      base_url?: string
      credential_env?: string
      stream_usage?: boolean
    }
  | { provider: 'chatgpt' }
  | {
      provider: 'claude-agent'
      claude_profile?: 'isolated' | 'local'
      base_url?: string
      credential_env?: string
    }
)

export type SettingPath =
  | [
      'execution',
      (
        | 'max_parallel_worktrees'
        | 'max_step_loops'
        | 'max_flow_loops'
        | 'branch_return_policy'
      ),
    ]
  | ['execution' | 'assistant', 'llm_budget', 'amount' | 'currency']
  | ['tickets', 'max_discussion_turns' | 'max_repair_rounds']
  | ['llm', 'model']
  | ['assistant', 'permissions']
  | [
      'tools',
      string,
      'cmd' | 'cwd' | 'ok_returncodes' | 'setup_script' | 'parse',
    ]
  | ['tools', string, 'env', string]

type ConnectionPath = ['llm', 'connections', string]
export type FieldPath = SettingPath | ConnectionPath
type SettingValue = string | number | number[] | null

export interface ResolvedValue {
  source: SettingsLayer | 'defaults'
  value: SettingValue
}

export interface SettingField {
  path: SettingPath
  /** Omitted for inheritance. Explicit null clears a nullable tool setting. */
  value?: SettingValue
  inherited?: ResolvedValue
  effective?: ResolvedValue
}

export type SettingsView = {
  revision: Revision
  fields: SettingField[]
} & (
  | { layer: 'user'; connections: Record<string, ConnectionConfig> }
  | { layer: 'project' | 'session' }
)

type Edit<Path, Value> = { path: Path } & (
  | { op: 'set'; value: Value }
  | { op: 'remove' }
)
type FieldEdit = Edit<SettingPath, SettingValue>
type ConnectionEdit = Edit<ConnectionPath, ConnectionConfig>

export type SettingsRequest = { revision: Revision } & (
  | { layer: 'user'; edits: (FieldEdit | ConnectionEdit)[] }
  | { layer: 'project' | 'session'; edits: FieldEdit[] }
)

export interface SettingDiagnostic {
  path: FieldPath
  severity: 'warning' | 'error'
  message: string
}

export interface SettingsValidation {
  diagnostics: SettingDiagnostic[]
  /** Predicted during validation, actual after Apply. */
  staleExecutions: { executionId: ExecutionId; changed: FieldPath[] }[]
}

export interface SettingsApi {
  get(layer: SettingsLayer, options?: RequestOptions): Promise<SettingsView>
  validate(
    request: SettingsRequest,
    options?: RequestOptions,
  ): Promise<SettingsValidation>
  apply(
    request: SettingsRequest,
  ): Promise<SettingsValidation & { settings: SettingsView }>
}

export interface ConnectionInfo {
  id: string
  provider: ConnectionConfig['provider']
  method: 'api_key' | 'chatgpt' | 'claude'
  status:
    | 'unauthenticated'
    | 'connecting'
    | 'connected'
    | 'reconnect_required'
    | 'unavailable'
  reason?: string
}

export type ChatGPTSignIn =
  'chatgpt-token-sharing' | 'chatgpt-browser' | 'chatgpt-headless'
export type ClaudeProfile = 'isolated' | 'local'
export function isAuthenticationAttempt(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value)
  )
}
/** Write-only input. Never persist the request in settings or events. */
export type AuthenticationRequest = { connectionId: string } & (
  | { method: 'api_key'; apiKey: string }
  | { method: 'chatgpt'; variant?: ChatGPTSignIn; apiKey?: never }
  | { method: 'claude'; variant?: ClaudeProfile; apiKey?: never }
)

// Private manager response. Never attach sign-in instructions to events or lists.
export type AuthenticationResult = ConnectionInfo & {
  attemptId?: string
  signIn?: { url: string; instructions?: string }
}

export interface HeldModelRequest {
  requestId: ModelRequestId
  connectionId: string
  model: string
  reason: string
  action: 'retry' | 'reconnect' | 'select_model' | 'wait'
  retryAt?: Timestamp
  quotaResetAt?: Timestamp
}

export interface ConnectionApi {
  list(options?: RequestOptions): Promise<ConnectionInfo[]>
  /** Full connection-id/model-id references. */
  listModels(connectionId: string, options?: RequestOptions): Promise<string[]>
  authenticate(request: AuthenticationRequest): Promise<AuthenticationResult>
  /** With an attempt ID, read only that attempt. Never start a new one. */
  reconnect(
    connectionId: string,
    attemptId?: string,
  ): Promise<AuthenticationResult>
  cancelAuthentication(connectionId: string, attemptId?: string): Promise<void>
  retryRequest(requestId: ModelRequestId): Promise<void>
}

export function connectionProblem(
  config: ConnectionConfig,
): string | undefined {
  if (
    'claude_profile' in config &&
    (config.provider !== 'claude-agent' ||
      (config.claude_profile !== 'isolated' &&
        config.claude_profile !== 'local'))
  )
    return 'Invalid Claude login profile.'
  const base = 'base_url' in config ? config.base_url : undefined
  const env = 'credential_env' in config ? config.credential_env : undefined
  if (config.provider === 'claude-agent' || config.provider === 'chatgpt')
    return base !== undefined || env !== undefined
      ? 'Subscription connections use the provider sign-in only.'
      : undefined
  if (env !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(env))
    return 'Invalid credential environment variable name.'
  if (base === undefined && config.provider !== 'openai-compatible') return
  if (!base) return 'A gateway base URL is required.'
  const invalid =
    'Use HTTPS or loopback HTTP without credentials, query or fragment.'
  try {
    const url = new URL(base)
    if (
      url.username ||
      url.password ||
      /[?#\\\s]/.test(base) ||
      !/^https?:\/\//i.test(base) ||
      (url.protocol !== 'https:' &&
        !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
    )
      return invalid
  } catch {
    return invalid
  }
}
