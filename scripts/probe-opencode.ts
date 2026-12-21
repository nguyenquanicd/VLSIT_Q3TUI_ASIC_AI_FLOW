// Linux/WSL2: bun --no-install scripts/probe-opencode.ts
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { connectProject } from '../src/api/transport/project-client'
import { serveProject } from '../src/server/ipc/server'
import { ProjectState } from '../src/server/persistence/project-state'
import { embeddedHosts } from '../src/server/runtime/opencode/hosts'
import { initializeProject } from '../src/server/workspace/project'

if (import.meta.main) {
  const sdk = Bun.resolveSync('@opencode/sdk', import.meta.dir)
  const root = mkdtempSync('/tmp/q3-probe-')
  try {
    const cwd = join(root, 'project')
    mkdirSync(cwd)
    const result = Bun.spawnSync(
      [
        '/usr/bin/unshare',
        '-Urn',
        '/bin/sh',
        '-c',
        '/usr/sbin/ip link set lo up && exec "$@"',
        'probe',
        process.execPath,
        '--no-install',
        '-e',
        `await (await import(${JSON.stringify(import.meta.path)})).probe()`,
      ],
      {
        cwd,
        timeout: 600000,
        env: {
          HOME: root,
          PATH: '/usr/bin:/bin',
          TMPDIR: root,
          XDG_CONFIG_HOME: join(root, 'config'),
          XDG_DATA_HOME: join(root, 'data'),
          XDG_CACHE_HOME: join(root, 'cache'),
          XDG_STATE_HOME: join(root, 'state'),
          SDK: sdk,
        },
        stdout: 'inherit',
        stderr: 'inherit',
      },
    )
    process.exitCode = result.exitCode || (result.success ? 0 : 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

export async function probe() {
  const sdk = process.env.SDK
  assert(sdk && process.env.HOME)
  const version = (await Bun.file(join(dirname(sdk), '../package.json')).json())
    .version
  assert.equal(version, '2.5.1')
  const keys = [crypto.randomUUID(), crypto.randomUUID()]
  const seen = new Map<string, string>()
  const mock = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    if (
      new URL(request.url).hostname === 'api.openai.com' &&
      request.method === 'POST'
    ) {
      const index = keys.findIndex(
        (key) => request.headers.get('authorization') === `Bearer ${key}`,
      )
      // A reused session includes earlier user messages.
      const marker = (await request.text()).match(/q3-probe-[1-7]/g)?.at(-1)
      if (marker) seen.set(marker, ['A', 'B'][index] ?? 'unknown')
    }
    return Response.json(
      { error: { message: 'Offline probe' } },
      { status: 400 },
    )
  }
  const originalFetch = globalThis.fetch
  Object.assign(globalThis, { fetch: mock })
  console.log('Loading SDK')
  await import(sdk)
  console.log('Creating host')
  const start = performance.now()
  const base = process.memoryUsage().rss
  const hosts = embeddedHosts(process.env.HOME, {
    models: { fetch: false, snapshot: true },
    fetch: mock,
  })
  const config = { provider: 'openai' } as const
  try {
    await hosts.use('company', config, async (client) => {
      const location = { directory: process.cwd() }
      // The embedded catalog may still be loading when create() resolves.
      let catalog = (await client.integration.list({ location })).data
      const started = Date.now()
      let previous = ''
      // Observe late plugin registration without requiring any OAuth plugin.
      for (;;) {
        const state = JSON.stringify({
          count: catalog.length,
          openai: catalog
            .find((i) => i.id === 'openai')
            ?.methods.map((m) => m.type),
        })
        const elapsed = Date.now() - started
        if (state !== previous) console.log(elapsed, 'ms', state)
        previous = state
        if (
          elapsed >= 30000 ||
          (elapsed >= 10000 && catalog.some((i) => i.id === 'openai'))
        )
          break
        await Bun.sleep(500)
        catalog = (await client.integration.list({ location })).data
      }
      const provider = catalog.find((i) => i.id === 'openai')
      console.log(
        JSON.stringify({
          version,
          count: catalog.length,
          methods: catalog
            .filter(
              (i) =>
                /openai|anthropic|claude|codex/.test(i.id) ||
                i.methods.some(
                  (m) => 'label' in m && /claude/i.test(m.label ?? ''),
                ),
            )
            .map((i) => [
              i.id,
              i.methods.map((m) => ({
                type: m.type,
                id: 'id' in m ? m.id : undefined,
                label: 'label' in m ? m.label : undefined,
              })),
            ]),
        }),
      )
      assert(provider)
      assert(provider.methods.some((m) => m.type === 'key'))
      assert(
        catalog.some(
          (i) =>
            i.id === 'anthropic' && i.methods.some((m) => m.type === 'key'),
        ),
      )
      async function models() {
        const all = (await client.model.list({ location })).data
        for (const id of ['openai', 'anthropic', 'claude-agent']) {
          const list = all.filter((m) => m.providerID === id)
          console.log(
            JSON.stringify({
              provider: id,
              listed: list.length,
              enabled: list.filter((m) => m.enabled).length,
            }),
          )
        }
        return all.filter((m) => m.providerID === 'openai')
      }
      const before = await models()
      assert.equal((await client.credential.list()).length, 0)
      const [first, second] = keys
      assert(first && second)
      await client.integration.connect.key({
        integrationID: provider.id,
        key: first,
        label: 'A',
      })
      const b = await client.credential.create({
        integrationID: provider.id,
        value: { type: 'key', key: second },
        label: 'B',
        activate: false,
      })
      async function active() {
        const entries = (await client.credential.list()).filter(
          (c) => c.integrationID === provider?.id,
        )
        console.log(entries.map((c) => [c.label, c.active]))
        assert.equal(entries.length, 2)
        return entries.filter((c) => c.active).map((c) => c.label)
      }
      assert.deepEqual(await active(), ['A'])
      const list = await models()
      const model =
        list.find((m) => m.enabled && m.id === 'gpt-4.1') ??
        list.find((m) => m.enabled && m.id.startsWith('gpt-'))
      assert(model)
      assert(
        model.limit.context > 0 &&
          model.cost.length > 0 &&
          model.capabilities.tools,
      )
      assert(!before.some((m) => m.id === model.id && m.enabled))
      console.log(
        JSON.stringify({
          id: model.id,
          modelID: model.modelID,
          status: model.status,
          limit: model.limit,
          cost: model.cost,
          capabilities: model.capabilities,
        }),
      )
      const create = (host = client) =>
        host.sessions.create({
          title: 'Probe',
          model: { providerID: model.providerID, id: model.id },
        })
      async function send(sessionID: string, n: number, host = client) {
        const text = `q3-probe-${n}`
        await host.sessions.prompt({ sessionID, text })
        for (let i = 0; i < 150 && !seen.has(text); i++) await Bun.sleep(100)
        console.log(text, seen.get(text))
        return seen.get(text)
      }
      const existing = await create()
      const a = await send(existing.id, 1)
      for (
        let i = 0;
        i < 150 && existing.id in (await client.sessions.active());
        i++
      )
        await Bun.sleep(100)
      assert(!(existing.id in (await client.sessions.active())))
      await client.credential.activate({ credentialID: b.id })
      assert.deepEqual(await active(), ['B'])
      const old = await send(existing.id, 2)
      const fresh = await send((await create()).id, 3)
      assert.deepEqual([a, old, fresh], ['A', 'B', 'B'])
      const baseline = process.memoryUsage().rss
      const secondStart = performance.now()
      await hosts.use('personal', config, async (isolated) => {
        const connected = async () =>
          (await isolated.integration.list({ location })).data.some(
            (i) => i.id === 'openai' && i.methods.some((m) => m.type === 'key'),
          )
        for (let i = 0; i < 150 && !(await connected()); i++)
          await Bun.sleep(200)
        assert(await connected())
        assert.equal((await isolated.credential.list()).length, 0)
        await isolated.integration.connect.key({
          integrationID: provider.id,
          key: first,
          label: 'A',
        })
        const ready = performance.now()
        for (const n of [4, 6]) {
          const [x, y] = await Promise.all([create(isolated), create(client)])
          const pair = await Promise.all([
            send(x.id, n, isolated),
            send(y.id, n + 1, client),
          ])
          assert.deepEqual(pair, ['A', 'B'])
        }
        console.log(
          JSON.stringify({
            isolatedPairs: 2,
            secondHostReadyMs: Math.round(ready - secondStart),
            rssBeforeHosts: base,
            rssAfterFirst: baseline,
            rssAfterBoth: process.memoryUsage().rss,
            totalMs: Math.round(performance.now() - start),
          }),
        )
      })
    })
  } finally {
    await hosts.close()
    Object.assign(globalThis, { fetch: originalFetch })
  }
  const project = await initializeProject(process.cwd())
  const state = ProjectState.open(project.path)
  const socket = join(process.env.HOME, 'probe.sock')
  const server = serveProject(socket, project, state, () => {})
  try {
    const client = await connectProject(socket)
    try {
      const user = await client.settings.get('user')
      await client.settings.apply({
        layer: 'user',
        revision: user.revision,
        edits: [
          {
            op: 'set',
            path: ['llm', 'connections', 'subscription'],
            value: { provider: 'chatgpt' },
          },
          {
            op: 'set',
            path: ['llm', 'connections', 'claude'],
            value: { provider: 'claude-agent' },
          },
          {
            op: 'set',
            path: ['llm', 'connections', 'offline'],
            value: { provider: 'openai' },
          },
        ],
      })
      const connection = await client.connections.authenticate({
        connectionId: 'offline',
        method: 'api_key',
        apiKey: crypto.randomUUID(),
      })
      assert.equal(connection.status, 'connected')
      const models = await client.connections.listModels('offline')
      assert(
        models.length > 0 && models.every((id) => id.startsWith('offline/')),
      )
      console.log('Socket to embedded SDK, offline model count', models.length)
      const observer = await connectProject(socket)
      try {
        let result = await client.connections.authenticate({
          connectionId: 'subscription',
          method: 'chatgpt',
        })
        for (
          let i = 0;
          i < 150 && result.status === 'connecting' && !result.signIn;
          i++
        ) {
          await Bun.sleep(200)
          result = await client.connections.reconnect('subscription')
        }
        assert.equal(result.status, 'connecting')
        assert(!!result.signIn, 'No browser authorization received')
        assert(new URL(result.signIn.url).origin === 'https://auth.openai.com')
        assert(
          (await observer.connections.list()).every(
            (info) => !('signIn' in info),
          ),
        )
        await assert.rejects(observer.connections.reconnect('subscription'), {
          code: 'PERMISSION_DENIED',
        })
        await assert.rejects(
          observer.connections.cancelAuthentication('subscription'),
          { code: 'PERMISSION_DENIED' },
        )
        await client.connections.cancelAuthentication('subscription')
        assert.equal(
          (await client.connections.list()).find((c) => c.id === 'subscription')
            ?.status,
          'unauthenticated',
        )
        assert.equal(
          (
            await client.connections.authenticate({
              connectionId: 'claude',
              method: 'claude',
            })
          ).status,
          'unavailable',
        )
        console.log(
          'Browser sign-in, observer isolation, cancellation and missing Claude CLI verified',
        )
      } finally {
        await observer.close()
      }
    } finally {
      await client.close()
    }
  } finally {
    await server.stop(true)
    state.close()
  }
}
