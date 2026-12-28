import type { ProjectClient } from '../../src/api/client'
import { ApiError } from '../../src/api/error'
import type {
  BranchReturnPolicy,
  ConnectionConfig,
  SettingsRequest,
} from '../../src/api/settings'

export async function editProject({ settings }: ProjectClient) {
  const { revision } = await settings.get('project')
  const request: SettingsRequest = {
    layer: 'project',
    revision,
    edits: [
      { op: 'remove', path: ['execution', 'max_step_loops'] },
      { op: 'set', path: ['tools', 'lint', 'setup_script'], value: null },
      { op: 'set', path: ['llm', 'model'], value: 'team.gateway/vendor/model' },
    ],
  }
  const preview = await settings.validate(request)
  if (preview.diagnostics.some((item) => item.severity === 'error'))
    return preview.diagnostics
  try {
    const saved = await settings.apply(request)
    const field = saved.settings.fields.find(
      ({ path }) => path[0] === 'execution' && path[1] === 'max_step_loops',
    )
    return {
      inherited: field?.inherited,
      effective: field?.effective,
      stale: saved.staleExecutions,
    }
  } catch (error) {
    if (error instanceof ApiError && error.code === 'VALIDATION_ERROR')
      return error.details.settingsDiagnostics
    throw error
  }
}

export async function addSubscription({
  settings,
  connections,
}: ProjectClient) {
  const { revision } = await settings.get('user')
  await settings.apply({
    layer: 'user',
    revision,
    edits: [
      {
        op: 'set',
        path: ['llm', 'connections', 'personal'],
        value: { provider: 'chatgpt' },
      },
    ],
  })
  return connections.authenticate({
    connectionId: 'personal',
    method: 'chatgpt',
  })
}

export async function setBranchSettings(
  { settings }: ProjectClient,
  policy: BranchReturnPolicy,
) {
  const { revision } = await settings.get('session')
  return settings.apply({
    layer: 'session',
    revision,
    edits: [
      { path: ['execution', 'max_flow_loops'], op: 'set', value: 1 },
      { path: ['execution', 'branch_return_policy'], op: 'set', value: policy },
    ],
  })
}

export function checkBoundaries(
  client: ProjectClient,
  config: ConnectionConfig,
) {
  const change = {
    layer: 'session' as const,
    revision: 'r1',
    edits: [
      {
        op: 'set' as const,
        path: ['llm', 'connections', 'team'] as ['llm', 'connections', string],
        value: config,
      },
    ],
  }
  // @ts-expect-error Only User can define connections.
  client.settings.apply(change)
  // @ts-expect-error Credentials cannot be read back from configuration.
  return config.apiKey
}

export async function connectionStates({ connections }: ProjectClient) {
  return (await connections.list()).map((info) => {
    // @ts-expect-error Authentication status never returns an API key.
    void info.apiKey
    return { method: info.method, status: info.status }
  })
}
