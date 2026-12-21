import type {
  ConnectionConfig,
  ConnectionInfo,
  SettingField,
  SettingsLayer,
} from '../../settings'

export function settingsFixture(demo: boolean, empty: boolean) {
  const layers: Record<SettingsLayer, SettingField[]> = {
    user: [],
    project: [],
    session: [],
  }
  const configs: Record<string, ConnectionConfig> = {}
  const connections: ConnectionInfo[] = []
  if (!empty) {
    layers.user.push({ path: ['llm', 'model'], value: 'demo/uart' })
    configs.demo = { provider: 'openai-compatible', models: { uart: {} } }
    connections.push({
      id: 'demo',
      provider: 'openai-compatible',
      method: 'api_key',
      status: 'connected',
    })
  }
  if (demo) {
    layers.user.push(
      { path: ['execution', 'max_parallel_worktrees'], value: 4 },
      { path: ['execution', 'llm_budget', 'amount'], value: 10 },
      { path: ['execution', 'llm_budget', 'currency'], value: 'USD' },
      {
        path: ['tools', 'sim', 'cmd'],
        value: 'simulator --top {top} {sources}',
      },
      { path: ['tools', 'sim', 'env', 'SIM_MODE'], value: 'fast' },
      { path: ['tools', 'sim', 'setup_script'], value: 'scripts/sim.sh' },
    )
    layers.project.push(
      { path: ['execution', 'max_parallel_worktrees'], value: 3 },
      { path: ['execution', 'llm_budget', 'amount'], value: 5 },
      { path: ['tools', 'sim', 'setup_script'], value: null },
      {
        path: ['tools', 'lint', 'cmd'],
        value: 'lint-tool --report {report} {sources}',
      },
      { path: ['tools', 'lint', 'ok_returncodes'], value: [0, 1] },
    )
    layers.session.push({
      path: ['execution', 'max_parallel_worktrees'],
      value: 1,
    })
    configs.personal = {
      provider: 'chatgpt',
      models: { 'demo-chat': { json: true } },
    }
    configs.gateway = {
      provider: 'openai-compatible',
      base_url: 'https://gateway.example.invalid/v1',
      credential_env: 'DEMO_GATEWAY_KEY',
      models: {
        'vendor/demo': {
          max_output_tokens: 4096,
          pricing: { currency: 'USD', input: 1, output: 4 },
        },
      },
    }
    connections.push(
      {
        id: 'personal',
        provider: 'chatgpt',
        method: 'chatgpt',
        status: 'unauthenticated',
      },
      {
        id: 'gateway',
        provider: 'openai-compatible',
        method: 'api_key',
        status: 'reconnect_required',
      },
    )
  }
  return { layers, configs, connections }
}
