import type {
  ChatGPTSignIn,
  ClaudeProfile,
  ConnectionConfig,
  FieldPath,
  SettingDiagnostic,
  SettingPath,
  SettingsRequest,
  SettingsView,
} from '../../../../api/settings'
export type SubscriptionSignIn =
  | { method: 'chatgpt'; variant: ChatGPTSignIn }
  | { method: 'claude'; variant: ClaudeProfile }
export const layers = {
  user: 'User',
  project: 'Project',
  session: 'This session',
  defaults: 'Defaults',
}
export const groups = [
  'Execution',
  'Tickets',
  'Models',
  'Assistant',
  'Connections',
  'Tools',
] as const
export const branchPolicyPath = [
  'execution',
  'branch_return_policy',
] satisfies SettingPath
export const flowLoopPath = [
  'execution',
  'max_flow_loops',
] satisfies SettingPath
export const limits: [SettingPath, string, string][] = [
  [
    ['execution', 'max_parallel_worktrees'],
    'Maximum parallel worktrees',
    'How many worktrees can run at once in this project.',
  ],
  [
    ['execution', 'max_step_loops'],
    'Maximum step loops',
    'Limit automatic return transitions within one step run.',
  ],
  [
    flowLoopPath,
    'Maximum flow loops',
    'Limit automatic returns per branch edge in one execution.',
  ],
  [
    ['tickets', 'max_discussion_turns'],
    'Discussion turns',
    'Limit automated discussion turns per ticket.',
  ],
  [
    ['tickets', 'max_repair_rounds'],
    'Repair rounds',
    'Limit repair and verification rounds per ticket.',
  ],
]
export const providers = {
  openai: 'OpenAI',
  chatgpt: 'ChatGPT',
  anthropic: 'Anthropic',
  'claude-agent': 'Claude',
  'openai-compatible': 'OpenAI Compatible',
} satisfies Record<ConnectionConfig['provider'], string>

export type ProviderDraft = {
  provider: ConnectionConfig['provider']
  base_url?: string
  credential_env?: string
  stream_usage?: boolean
  claude_profile?: ClaudeProfile
  models?: string
}
export type Draft = {
  path: FieldPath
  value: string | null | ProviderDraft | undefined
}
export const key = (path: FieldPath) => JSON.stringify(path)
export function display(value: unknown) {
  return Array.isArray(value)
    ? value.join(', ')
    : value === null
      ? 'Cleared'
      : value === undefined
        ? ''
        : String(value)
}
export function groupOf(path: FieldPath) {
  return path[0] === 'tools'
    ? 'Tools'
    : path[0] === 'llm'
      ? path[1] === 'connections'
        ? 'Connections'
        : 'Models'
      : path[0] === 'tickets'
        ? 'Tickets'
        : path[0] === 'assistant'
          ? path[1] === 'permissions'
            ? 'Assistant'
            : 'Models'
          : 'Execution'
}
function parse(path: FieldPath, value: string) {
  if (path[0] === 'execution' && path[1] === 'max_flow_loops') {
    const text = value.trim()
    const limit = Number(text)
    if (!/^\d+$/.test(text) || !Number.isSafeInteger(limit))
      throw Error('Enter a whole number from 1 to 9007199254740991.')
    return limit
  }
  if (path[0] === 'tools' && path[2] === 'ok_returncodes') {
    const codes = value.split(',')
    if (codes.some((c) => !c.trim()))
      throw Error('Enter comma-separated exit codes.')
    return codes.map(Number)
  }
  if (
    path[0] !== 'tools' &&
    path[0] !== 'llm' &&
    path[1] !== 'permissions' &&
    path[1] !== 'branch_return_policy' &&
    path[2] !== 'currency'
  )
    return Number(value)
  return value
}
export function request(view: SettingsView, drafts: Draft[]) {
  const r: SettingsRequest =
    view.layer === 'user'
      ? { layer: 'user', revision: view.revision, edits: [] }
      : { layer: view.layer, revision: view.revision, edits: [] }
  const errors: SettingDiagnostic[] = []
  for (const { path, value } of drafts) {
    try {
      if (path[0] === 'llm' && path[1] === 'connections') {
        if (r.layer !== 'user') throw Error('User only')
        if (value === undefined) r.edits.push({ op: 'remove', path })
        else if (value && typeof value === 'object') {
          const { models, ...rest } = value
          let options: unknown
          if (models?.trim()) {
            try {
              options = JSON.parse(models)
            } catch {
              throw Error('Enter a JSON object keyed by model ID.')
            }
          }
          r.edits.push({
            op: 'set',
            path,
            value: {
              ...rest,
              ...(options === undefined ? {} : { models: options }),
            } as ConnectionConfig,
          })
        }
      } else if (value === undefined)
        r.edits.push({ op: 'remove', path: path as SettingPath })
      else if (typeof value === 'string' || value === null)
        r.edits.push({
          op: 'set',
          path: path as SettingPath,
          value: value === null ? null : parse(path, value),
        })
    } catch (e) {
      errors.push({ path, severity: 'error', message: String(e) })
    }
  }
  return { r, errors }
}
