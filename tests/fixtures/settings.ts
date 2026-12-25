import type { ProjectClient } from '../../src/api/client'
import type { SettingsRequest } from '../../src/api/settings'
import type { ModelSend } from '../../src/server/runtime/models/types'
import { replyingAgent } from './agent'
import { openTestProject } from './project'

export function fixtureModelCatalog(client: ProjectClient) {
  return async (id: string) => {
    const view = await client.settings.get('user')
    if (view.layer !== 'user') throw Error('Expected user settings')
    return Object.keys(view.connections[id]?.models ?? {}).map(
      (model) => `${id}/${model}`,
    )
  }
}

export function fixtureApiKeyProvider(client: ProjectClient) {
  const authenticated = new Set<string>()
  const list = client.connections.list
  client.connections.list = async (options) =>
    (await list(options)).map((item) =>
      authenticated.has(item.id) ? { ...item, status: 'connected' } : item,
    )
  return async (
    request: Parameters<ProjectClient['connections']['authenticate']>[0],
  ) => {
    if (request.method !== 'api_key' || !request.apiKey)
      throw Error('Expected an API key request')
    const item = (await list()).find(({ id }) => id === request.connectionId)
    if (!item) throw Error('Connection must be saved before authentication')
    authenticated.add(item.id)
    return { ...item, status: 'connected' as const }
  }
}

export async function openSettingsProject(
  layered = false,
  send: ModelSend = async () => ({ text: 'Fixture reply.', tokens: {} }),
) {
  // The same replies serve the Assistant and every other model request.
  const project = await openTestProject({ send, agent: replyingAgent(send) })
  const { settings } = project.client
  type Edits =
    | Omit<Extract<SettingsRequest, { layer: 'user' }>, 'revision'>
    | Omit<
        Extract<SettingsRequest, { layer: 'project' | 'session' }>,
        'revision'
      >
  async function apply(request: Edits) {
    const { revision } = await settings.get(request.layer)
    await settings.apply({ ...request, revision })
  }
  const user: SettingsRequest['edits'] = [
    {
      op: 'set',
      path: ['llm', 'connections', 'demo'],
      value: { provider: 'openai', models: { uart: {} } },
    },
    { op: 'set', path: ['llm', 'model'], value: 'demo/uart' },
  ]
  if (layered)
    user.push(
      {
        op: 'set',
        path: ['llm', 'connections', 'personal'],
        value: { provider: 'chatgpt', models: { 'demo-chat': { json: true } } },
      },
      {
        op: 'set',
        path: ['llm', 'connections', 'gateway'],
        value: {
          provider: 'openai-compatible',
          base_url: 'http://127.0.0.1:1',
          models: { 'vendor/demo': { max_output_tokens: 4096 } },
        },
      },
      { op: 'set', path: ['execution', 'max_parallel_worktrees'], value: 4 },
      {
        op: 'set',
        path: ['tools', 'sim', 'cmd'],
        value: 'simulator --top {top}',
      },
      { op: 'set', path: ['tools', 'sim', 'env', 'SIM_MODE'], value: 'fast' },
      {
        op: 'set',
        path: ['tools', 'sim', 'setup_script'],
        value: 'scripts/sim.sh',
      },
    )
  try {
    await apply({ layer: 'user', edits: user })
    if (layered) {
      await apply({
        layer: 'project',
        edits: [
          {
            op: 'set',
            path: ['execution', 'max_parallel_worktrees'],
            value: 3,
          },
          { op: 'set', path: ['tools', 'sim', 'setup_script'], value: null },
        ],
      })
      await apply({
        layer: 'session',
        edits: [
          {
            op: 'set',
            path: ['execution', 'max_parallel_worktrees'],
            value: 1,
          },
        ],
      })
    }
    project.client.connections.listModels = fixtureModelCatalog(project.client)
    return project
  } catch (error) {
    await project[Symbol.asyncDispose]()
    throw error
  }
}
