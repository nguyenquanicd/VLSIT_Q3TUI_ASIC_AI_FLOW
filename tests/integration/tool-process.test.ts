import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type ProcessInput,
  runProcess,
} from '../../src/server/runtime/tools/process'
import { ensureStopped } from '../../src/server/runtime/tools/recovery'

function owner(directory: string) {
  return {
    directory,
    worktree: directory,
    callId: 'call',
    executionId: 'execution',
  }
}

const linux = test.skipIf(process.platform !== 'linux')
const python = '/usr/bin/python3'
let cwd: string
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'q3 process-'))
})
afterEach(() => rmSync(cwd, { recursive: true, force: true }))

function input(argv: string[], controller = new AbortController()) {
  return {
    argv,
    cwd,
    env: { PATH: '/usr/bin:/bin', TEST_TOKEN: 'fixture' },
    signal: controller.signal,
    output: (_bytes: Uint8Array) => {},
  }
}

// Each generation ignores SIGTERM and the descendants leave their parent's
// session. Removing the fixture directory also stops writes if a test fails.
const writer = String.raw`
import os, signal, sys, time
signal.signal(signal.SIGTERM, signal.SIG_IGN)
leader = os.getpid()
for level in range(2):
    if os.fork():
        break
    os.setsid()
with open("pids", "a") as f:
    f.write(str(os.getpid())+"\n")
while os.path.exists("live"):
    if os.getpid() == leader and os.path.exists("finish"):
        sys.exit(23)
    if os.getpid() == leader and os.path.exists("emit"):
        os.write(1,b"output")
    with open("writes", "ab") as f:
        f.write(b"x")
    time.sleep(0.01)
`

linux('runs a tool with no Python or shell on its search path', async () => {
  const chunks: Buffer[] = []
  const result = await runProcess({
    ...input(['/bin/echo', 'ready']),
    env: { PATH: cwd },
    output(bytes) {
      chunks.push(Buffer.from(bytes))
    },
  })
  expect(result).toEqual({ exitCode: 0, interrupted: false })
  expect(Buffer.concat(chunks).toString()).toBe('ready\n')
})

async function waitFor(check: () => boolean) {
  for (let i = 0; i < 500; i++) {
    if (check()) return
    await Bun.sleep(10)
  }
  throw new Error('Fixture did not reach the expected state.')
}

function runningTree() {
  writeFileSync(join(cwd, 'live'), '')
  return [python, '-c', writer]
}
async function livePids() {
  const file = join(cwd, 'pids')
  await waitFor(
    () =>
      existsSync(file) &&
      readFileSync(file, 'utf8').trim().split('\n').length === 3 &&
      existsSync(join(cwd, 'writes')),
  )
  const pids = readFileSync(file, 'utf8').trim().split('\n').map(Number)
  expect(new Set(pids).size).toBe(3)
  for (const pid of pids) expect(existsSync(`/proc/${pid}`)).toBe(true)
  const start = statSync(join(cwd, 'writes')).size
  await waitFor(() => statSync(join(cwd, 'writes')).size > start)
  return pids
}
async function stopped(pids: number[]) {
  for (const pid of pids) expect(existsSync(`/proc/${pid}`)).toBe(false)
  const size = statSync(join(cwd, 'writes')).size
  await Bun.sleep(100)
  expect(statSync(join(cwd, 'writes')).size).toBe(size)
}

linux(
  'passes argv literally, uses the supplied cwd and environment, and streams both channels',
  async () => {
    const literal = '$(touch unexpected) ; * "with spaces"'
    const chunks: Buffer[] = []
    const call = input([
      'python3',
      '-c',
      String.raw`
import os, sys, time
assert os.environ['TEST_TOKEN']=='fixture'
assert 'HOME' not in os.environ
assert sys.stdin.read()==''
os.write(1,sys.argv[1].encode())
while not os.path.exists('continue'):
    time.sleep(0.01)
os.write(2,b"\x00\xff")
sys.exit(17)
`,
      literal,
    ])
    const result = await runProcess({
      ...call,
      output(bytes) {
        chunks.push(Buffer.from(bytes))
        if (Buffer.concat(chunks).toString() === literal)
          writeFileSync(join(cwd, 'continue'), '')
      },
    })
    expect(result).toEqual({ exitCode: 17, interrupted: false })
    expect(Buffer.concat(chunks)).toEqual(
      Buffer.concat([Buffer.from(literal), Buffer.from([0, 255])]),
    )
    expect(existsSync(join(cwd, 'unexpected'))).toBe(false)
  },
  15000,
)

linux(
  'pre-aborted calls never start, missing commands reject and signals have no exit code',
  async () => {
    const controller = new AbortController()
    controller.abort()
    expect(
      await runProcess(input([python, '-c', 'open("ran","w")'], controller)),
    ).toEqual({ exitCode: null, interrupted: true })
    expect(existsSync(join(cwd, 'ran'))).toBe(false)
    await expect(
      runProcess(input(['q3-no-such-command'])),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(
      await runProcess(
        input([python, '-c', 'import os; os.kill(os.getpid(),9)']),
      ),
    ).toEqual({ exitCode: null, interrupted: false })
  },
  15000,
)

linux(
  'abort waits for the entire silent tree and leaves another call running',
  async () => {
    const controller = new AbortController()
    const other = new AbortController()
    const independent = runProcess(
      input(
        [
          python,
          '-c',
          `
import os, time
open("other", "w").write(str(os.getpid()))
while os.path.exists("other"):
    time.sleep(0.01)
`,
        ],
        other,
      ),
    )
    try {
      const call = runProcess(input(runningTree(), controller))
      const pids = await livePids()
      await waitFor(
        () =>
          existsSync(join(cwd, 'other')) &&
          statSync(join(cwd, 'other')).size > 0,
      )
      controller.abort()
      expect(await call).toEqual({ exitCode: null, interrupted: true })
      await stopped(pids)
      expect(
        existsSync(`/proc/${readFileSync(join(cwd, 'other'), 'utf8')}`),
      ).toBe(true)
    } finally {
      controller.abort()
      other.abort()
      expect(await independent).toEqual({ exitCode: null, interrupted: true })
    }
  },
  15000,
)

linux(
  'normal tool exit cleans up detached writers and preserves the exit status',
  async () => {
    const call = runProcess(input(runningTree()))
    const pids = await livePids()
    writeFileSync(join(cwd, 'finish'), '')
    expect(await call).toEqual({ exitCode: 23, interrupted: false })
    await stopped(pids)
  },
  15000,
)

linux(
  'output failure stops all writers before rejecting',
  async () => {
    const call = runProcess({
      ...input(runningTree()),
      output() {
        throw new Error('fixture log failure')
      },
    })
    const pids = await livePids()
    writeFileSync(join(cwd, 'emit'), '')
    await expect(call).rejects.toMatchObject({ code: 'UNAVAILABLE' })
    await stopped(pids)
  },
  15000,
)

linux(
  'streams large binary output without dropping the tail',
  async () => {
    let size = 0
    const call = input([
      python,
      '-c',
      'import sys; sys.stdout.buffer.write(bytes(range(256))*8192)',
    ])
    const result = await runProcess({
      ...call,
      output(bytes) {
        size += bytes.length
      },
    })
    expect(result).toEqual({ exitCode: 0, interrupted: false })
    expect(size).toBe(2 * 1024 * 1024)
  },
  15000,
)

linux(
  'early stdout and stderr EOF leaves the tool running until normal exit',
  async () => {
    const controller = new AbortController()
    const call = runProcess(
      input(
        [
          python,
          '-c',
          `
import os, sys, time
os.close(1)
os.close(2)
open("closed", "w").close()
while not os.path.exists("continue"):
    time.sleep(0.01)
sys.exit(19)
`,
        ],
        controller,
      ),
    )
    try {
      await waitFor(() => existsSync(join(cwd, 'closed')))
      await Bun.sleep(100)
      writeFileSync(join(cwd, 'continue'), '')
      expect(await call).toEqual({ exitCode: 19, interrupted: false })
    } finally {
      controller.abort()
    }
  },
  15000,
)

linux(
  'samples a detached descendant after output EOF and distinguishes unavailable rates from idle',
  async () => {
    const controller = new AbortController()
    const samples: Parameters<NonNullable<ProcessInput['sample']>>[0][] = []
    const call = runProcess({
      ...input(
        [
          python,
          '-c',
          `
import os, time
os.close(1)
os.close(2)
if os.fork():
    os.wait()
else:
    os.setsid()
    memory = bytearray(32 * 1024 * 1024)
    with open("/dev/zero","rb",buffering=0) as src, open("/dev/null","wb",buffering=0) as dst:
        while not os.path.exists("idle"):
            dst.write(src.read(65536))
            sum(range(10000))
        time.sleep(60)
`,
        ],
        controller,
      ),
      sample: (metrics) => samples.push(metrics),
    })
    try {
      await waitFor(() =>
        samples.some(
          (m) =>
            (m.cpuCores ?? 0) > 0 &&
            (m.readBytesPerSecond ?? 0) > 0 &&
            (m.writeBytesPerSecond ?? 0) > 0,
        ),
      )
      expect(samples[0]).toMatchObject({
        cpuCores: null,
        readBytesPerSecond: null,
        writeBytesPerSecond: null,
      })
      expect(samples.at(-1)?.ramBytes).toBeGreaterThan(32 * 1024 * 1024)
      writeFileSync(join(cwd, 'idle'), '')
      await waitFor(() =>
        samples.some(
          (m) =>
            m.cpuCores === 0 &&
            m.readBytesPerSecond === 0 &&
            m.writeBytesPerSecond === 0,
        ),
      )
    } finally {
      controller.abort()
      expect(await call).toEqual({ exitCode: null, interrupted: true })
    }
    const count = samples.length
    await Bun.sleep(550)
    expect(samples.length).toBe(count)
  },
  15000,
)

for (const sampling of [false, true])
  linux(
    `SIGKILL of an isolated Bun server stops all descendants and writes (sampling ${sampling})`,
    async () => {
      const argv = runningTree()
      const modulePath = new URL(
        '../../src/server/runtime/tools/process.ts',
        import.meta.url,
      ).href
      const script = `
      import { runProcess } from ${JSON.stringify(modulePath)}
      await runProcess({
        argv: ${JSON.stringify(argv)},
        owner: ${JSON.stringify(owner(cwd))},
        cwd: process.cwd(),
        env: {},
        signal: new AbortController().signal,
        output() {},
        sample: ${sampling} ? () => {} : undefined,
      })
    `
      const server = Bun.spawn([process.execPath, '-e', script], {
        cwd,
        env: { PATH: '/usr/bin:/bin' },
        stdin: 'ignore',
        stdout: 'ignore',
        stderr: 'inherit',
      })
      try {
        const pids = await livePids()
        server.kill('SIGKILL')
        await server.exited
        expect(server.signalCode).toBe('SIGKILL')
        await waitFor(() => pids.every((pid) => !existsSync(`/proc/${pid}`)))
        await stopped(pids)
        expect(await ensureStopped(owner(cwd))).toBe(true)
      } finally {
        if (server.exitCode === null && !server.signalCode)
          server.kill('SIGKILL')
        await server.exited
      }
    },
    20000,
  )

linux(
  'recovery stops only a matching supervisor and waits for its detached children',
  async () => {
    const control = new AbortController()
    const call = runProcess({
      ...input(runningTree(), control),
      owner: owner(cwd),
    })
    try {
      const pids = await livePids()
      const file = join(cwd, 'supervisor.json')
      const raw = readFileSync(file, 'utf8')
      writeFileSync(
        file,
        JSON.stringify({ ...JSON.parse(raw), start: 'different' }),
      )
      expect(await ensureStopped(owner(cwd))).toBe(false)
      expect(existsSync(join(cwd, `stop-${JSON.parse(raw).nonce}`))).toBe(false)
      writeFileSync(file, raw)
      expect(await ensureStopped({ ...owner(cwd), callId: 'other' })).toBe(
        false,
      )
      expect(await ensureStopped(owner(cwd))).toBe(true)
      await stopped(pids)
      expect(await call).toEqual({ exitCode: null, interrupted: true })
    } finally {
      control.abort()
      await call
    }
  },
  15000,
)
