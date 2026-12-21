import { execFileSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ProjectClient } from '../../src/api/client'
import type { Page, PageRequest } from '../../src/api/common'
import { connectProject } from '../../src/api/transport/project-client'
import { workflow } from '../../src/server/definitions/workflow'
import { serveProject } from '../../src/server/ipc/server'
import { ProjectState } from '../../src/server/persistence/project-state'
import { initializeProject } from '../../src/server/workspace/project'

const usage =
  'bun benchmarks/workspace/run.ts [catalog] [turns] [executions] [samples] [warmups]'
const args = process.argv.slice(2)
if (args[0] === '--help') {
  console.log(usage)
  process.exit(0)
}
if (process.platform !== 'linux') throw Error('Run on Linux or WSL 2.')
if (args.length > 5) throw Error(usage)
function count(index: number, fallback: number, min: number, max: number) {
  const raw = args[index] ?? String(fallback)
  const value = Number(raw)
  if (!/^\d+$/.test(raw) || value < min || value > max)
    throw Error(
      `Argument ${index + 1} must be an integer from ${min} to ${max}.\n${usage}`,
    )
  return value
}
const catalog = count(0, 1000, 1, 10000)
const turns = count(1, 5000, 2, 100000)
const executions = count(2, 2000, 2, 100000)
const samples = count(3, 20, 1, 1000)
const warmups = count(4, 2, 0, 100)
const flow = { id: 'bench0', source: { kind: 'project' } } as const
const stamp = (n: number) =>
  new Date(Date.UTC(2025, 0, 1) + n * 1000).toISOString()
const latest = `execution-${executions - 1}`

function seedCatalog(root: string, home: string) {
  for (let i = 0; i < catalog; i++) {
    const id = `bench${i}`
    const base = i % 2 ? home : join(root, '.q3studio')
    for (const [kind, fields] of [
      ['flow', `stages: [${id}]`],
      ['stage', `steps: [${id}]`],
      [
        'step',
        'gate: manual\ntasks:\n  - draft:\n      type: llm\n      output_format: markdown',
      ],
    ] as const) {
      const directory = join(base, `${kind}s`, id)
      mkdirSync(directory, { recursive: true })
      const prompt = {
        step: '<!-- draft -->\nReview the synthetic design.\n<!-- /draft -->\n',
        stage:
          '<!-- SYSTEM PROMPT -->\nReport the check results.\n<!-- /SYSTEM PROMPT -->\n',
        flow: '',
      }[kind]
      writeFileSync(
        join(directory, `${kind.toUpperCase()}.md`),
        `---\nschema_version: 1\nversion: "1.0.0"\ndescription: Synthetic ${kind} ${i}\n${fields}\n---\n${prompt}`,
      )
    }
  }
}

function seedHistory(
  state: ProjectState,
  definitions: ReturnType<typeof workflow>,
) {
  const captured = definitions.captureFlow(flow)
  const stepId = captured.flow.stages[0]?.steps[0]?.id
  if (!stepId) throw Error('Missing fixture step')
  const grant = {
    stepId,
    gate: 'manual',
    approval: false,
    questions: false,
  } as const
  const scope = { type: 'all' } as const
  const revision = 'a'.repeat(40)
  for (let i = 0; i < executions; i++) {
    const id = `execution-${i}`
    const run = `run-${i}`
    const start = i * (turns + 1)
    const startedAt = stamp(start)
    const finishedAt = stamp(start + turns)
    const result = state.executions.start({
      ...captured,
      version: 0,
      capacity: 1,
      settingsHash: 'fixture',
      definitionsHash: 'fixture',
      target: { branch: 'main', commit: revision },
      preview: {
        id: `preview-${i}`,
        flow,
        scope,
        mode: 'default',
        force: false,
        steps: [{ ...grant, action: 'run' }],
        blockers: [],
      },
      state: {
        execution: {
          id,
          flow,
          scope,
          mode: 'default',
          status: 'completed',
          startedAt,
          finishedAt,
          progress: {
            total: 1,
            completed: 1,
            running: 0,
            waiting: 0,
            blocked: 0,
            failed: 0,
            pending: 0,
            paused: 0,
            skipped: 0,
          },
        },
        steps: {
          [stepId]: {
            status: 'completed',
            freshness: 'fresh',
            currentRunId: run,
            reused: false,
          },
        },
        delegation: [grant],
      },
      runs: [
        {
          id: run,
          executionId: id,
          stepId,
          revision,
          workId: `work-${i}`,
          worktree: join(
            state.root,
            '.q3studio',
            'state',
            'worktrees',
            `work-${i}`,
          ),
          status: 'completed',
          freshness: 'fresh',
          startedAt,
          finishedAt,
        },
      ],
      activities: Array.from({ length: id === latest ? turns : 1 }, (_, j) => ({
        id: `activity-${i}-${j}`,
        executionId: id,
        stepId,
        stepRunId: run,
        timestamp: stamp(start + turns - j),
        level: 'info' as const,
        message: `Synthetic design check ${j} completed for ${id}.`,
      })),
    })
    if (result.outcome !== 'started')
      throw Error('Fixture execution was not inserted')
  }
  const sessionId = state.assistant.session().id
  state.assistant.atomic(() => {
    for (let i = 0; i < turns; i++) {
      const turn = {
        sessionId,
        turnId: `turn-${i}`,
        state: { status: 'completed' },
      } as const
      state.assistant.put({
        ...turn,
        id: `message-${2 * i}`,
        createdAt: stamp(2 * i),
        role: 'user',
        delivery: 'queue',
        context: { workbench: 'home', flow },
        text: `Summarize synthetic check ${i}.`,
      })
      state.assistant.put({
        ...turn,
        id: `message-${2 * i + 1}`,
        createdAt: stamp(2 * i + 1),
        role: 'assistant',
        text: `Check ${i} completed. The synthetic report contains no unresolved findings.`,
      })
    }
  })
  return sessionId
}

function memory() {
  const status = readFileSync('/proc/self/status', 'utf8')
  const kib = (field: string) => {
    const value = Number(
      new RegExp(`^${field}:\\s+(\\d+)`, 'm').exec(status)?.[1],
    )
    if (!Number.isFinite(value)) throw Error(`Missing ${field}`)
    return value * 1024
  }
  return {
    rssBytes: kib('VmRSS'),
    peakRssBytes: kib('VmHWM'),
    heapUsedBytes: process.memoryUsage().heapUsed,
  }
}

function workloads(client: ProjectClient, sessionId: string) {
  const cases = new Map<string, () => Promise<boolean>>()
  cases.set('snapshot', async () => {
    const value = await client.getSnapshot()
    return (
      value.selectedFlow?.flow.key.id === flow.id &&
      value.selectedFlow.validation.valid &&
      value.hasExecutionHistory &&
      value.execution?.execution.id === latest
    )
  })
  cases.set(
    'listFlows',
    async () => (await client.workflow.listFlows()).length === catalog,
  )
  cases.set(
    'listSteps',
    async () =>
      (await client.workflow.listDefinitions('step')).length === catalog,
  )
  cases.set(
    'resolveFlow',
    async () =>
      (await client.workflow.resolveFlow(flow)).stages[0]?.steps[0]?.id ===
      'bench0.bench0',
  )
  cases.set(
    'oldestRun',
    async () =>
      (await client.execution.getStepRun('run-0')).executionId ===
      'execution-0',
  )
  function pages(
    name: string,
    total: number,
    id: (offset: number) => string,
    read: (page: PageRequest) => Promise<Page<{ id: string }>>,
  ) {
    const limit = Math.min(50, Math.floor(total / 2))
    for (const offset of [0, total - limit]) {
      // Use the fixture's known predecessor ID to avoid timing a cursor walk.
      const cursor = offset ? id(offset - 1) : undefined
      cases.set(`${name}.${offset ? 'tail' : 'first'}`, async () => {
        const page = await read({ cursor, limit })
        return (
          page.items.length === limit &&
          page.items[0]?.id === id(offset) &&
          page.items.at(-1)?.id === id(offset + limit - 1) &&
          page.nextCursor === (offset ? undefined : id(limit - 1))
        )
      })
    }
  }
  pages(
    'executions',
    executions,
    (i) => `execution-${executions - 1 - i}`,
    (page) => client.execution.listExecutions({ flow, ...page }),
  )
  pages(
    'activities',
    turns,
    (i) => `activity-${executions - 1}-${i}`,
    (page) => client.execution.listActivities({ executionId: latest, ...page }),
  )
  pages(
    'messages',
    2 * turns,
    (i) => `message-${i}`,
    (page) => client.assistant.listMessages(sessionId, page),
  )
  return cases
}

const ms = (value: number) => Number(value.toFixed(3))
async function benchmark(client: ProjectClient, sessionId: string) {
  const cases = Array.from(workloads(client, sessionId), ([name, read]) => ({
    name,
    read,
    times: [] as number[],
    maxRssBytes: 0,
  }))
  for (let round = -warmups; round < samples; round++) {
    for (const item of cases) {
      const start = performance.now()
      const valid = await item.read()
      const elapsed = performance.now() - start
      if (!valid) throw Error(`Unexpected response for ${item.name}`)
      if (round >= 0) {
        item.times.push(ms(elapsed))
        item.maxRssBytes = Math.max(item.maxRssBytes, memory().rssBytes)
      }
    }
    const first = cases.shift()
    if (first) cases.push(first)
  }
  return cases.map(({ name, times, maxRssBytes }) => {
    const sorted = times.toSorted((a, b) => a - b)
    const percentile = (q: number) => sorted[Math.ceil(q * samples) - 1]
    return {
      name,
      minMs: sorted[0],
      p50Ms: percentile(0.5),
      p95Ms: percentile(0.95),
      p99Ms: percentile(0.99),
      maxMs: sorted.at(-1),
      maxRssBytes,
      samplesMs: times,
    }
  })
}

const temp = realpathSync(mkdtempSync(join(tmpdir(), 'q3-ws-')))
const root = join(temp, 'project')
const home = join(temp, 'home')
const socket = join(temp, 'server.sock')
const prior = process.env.Q3STUDIO_HOME
process.env.Q3STUDIO_HOME = home
try {
  const before = memory()
  const start = performance.now()
  mkdirSync(home)
  const project = await initializeProject(root)
  execFileSync('git', ['init', '--quiet', '--template=', '-b', 'main'], {
    cwd: root,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
    },
  })
  seedCatalog(root, home)
  const definitions = workflow(root, home)
  await definitions.selectFlow(flow)
  const state = ProjectState.open(root)
  try {
    // Seeding is outside measurement. Batch history creation on the shared
    // project database instead of forcing a disk sync for each fixture run.
    const sessionId = state.assistant.atomic(() => seedHistory(state, definitions))
    const setupMs = ms(performance.now() - start)
    const seeded = memory()
    const connectStart = performance.now()
    const server = serveProject(
      socket,
      project,
      state,
      () => {},
      60000,
      async () => {
        throw Error('Unexpected model request')
      },
    )
    try {
      const client = await connectProject(socket)
      try {
        const connectMs = ms(performance.now() - connectStart)
        const connected = memory()
        const manager = client.info.id
        const results = await benchmark(client, sessionId)
        if (client.info.id !== manager || client.connectionState !== 'connected')
          throw Error('Project connection changed during measurement.')
        const finished = memory()
        console.log(
          JSON.stringify({
            benchmark: 'workspace',
            version: 1,
            bun: Bun.version,
            platform: process.platform,
            arch: process.arch,
            catalog,
            turns,
            executions,
            samples,
            warmups,
            setupMs,
            connectMs,
            memory: { before, seeded, connected, finished },
            results,
          }),
        )
      } finally {
        await client.close()
      }
    } finally {
      await server.stop(true)
    }
  } finally {
    state.close()
  }
} finally {
  if (prior === undefined) delete process.env.Q3STUDIO_HOME
  else process.env.Q3STUDIO_HOME = prior
  rmSync(temp, { recursive: true, force: true })
}
