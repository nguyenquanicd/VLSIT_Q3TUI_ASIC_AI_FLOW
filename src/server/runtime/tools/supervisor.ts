import { dlopen, ptr, read } from 'bun:ffi'
import { readdirSync, readFileSync, writeSync } from 'node:fs'
import type { ProcessInput } from './process'
import { confirmStopped, type Supervisor, stopRequested } from './recovery'

type Request = Pick<ProcessInput, 'argv' | 'cwd' | 'env'> & {
  sample: boolean
  identity?: Supervisor
}

function bindings() {
  return dlopen('libc.so.6', {
    prctl: { args: ['i32', 'i32', 'i32', 'i32', 'i32'], returns: 'i32' },
    sysconf: { args: ['i32'], returns: 'i32' },
    waitpid: { args: ['i32', 'ptr', 'i32'], returns: 'i32' },
    __errno_location: { args: [], returns: 'ptr' },
    setsid: { args: [], returns: 'i32' },
    poll: { args: ['ptr', 'u64', 'i32'], returns: 'i32' },
  }).symbols
}

function children(pid: number) {
  const base = `/proc/${pid}/task/`
  const result: number[] = []
  for (const tid of readdirSync(base)) {
    try {
      const ids = readFileSync(`${base + tid}/children`, 'utf8').trim()
      if (ids) result.push(...ids.split(/\s+/).map(Number))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  return result
}

type Counters = [number, number | null, number | null]
function snapshot() {
  const current = new Map<string, Counters>()
  const pending = children(process.pid)
  const seen = new Set<number>()
  let pages = 0
  for (const pid of pending) {
    if (seen.has(pid)) continue
    seen.add(pid)
    const base = `/proc/${pid}/`
    try {
      pending.push(...children(pid))
      const stat = readFileSync(`${base}stat`, 'utf8')
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
      if (fields[0] === 'Z') continue
      pages += Number(fields[21])
      const values: Counters = [
        Number(fields[11]) + Number(fields[12]),
        null,
        null,
      ]
      current.set(`${pid}:${fields[19]}`, values)
      const io = readFileSync(`${base}io`, 'utf8')
      values[1] = Number(io.match(/^rchar: (\d+)/m)?.[1])
      values[2] = Number(io.match(/^wchar: (\d+)/m)?.[1])
    } catch {
      // Processes can disappear or deny access to their I/O counters.
    }
  }
  return { current, pages }
}

function sampler(lib: ReturnType<typeof bindings>) {
  const ticks = lib.sysconf(2) // _SC_CLK_TCK
  const pageSize = lib.sysconf(30) // _SC_PAGESIZE
  let previous = new Map<string, Counters>()
  let last = 0
  return () => {
    const now = performance.now()
    const elapsed = (now - last) / 1000
    const { current, pages } = snapshot()
    function rate(index: number, scale = 1) {
      if (!previous.size || !current.size || elapsed <= 0) return null
      let total = 0
      for (const [key, values] of current) {
        const old = previous.get(key)
        const before = old ? old[index] : 0
        const value = values[index]
        if (before == null || value == null || value < before) return null
        total += value - before
      }
      return total / scale / elapsed
    }
    writeSync(
      2,
      `${JSON.stringify({
        cpuCores: rate(0, ticks),
        ramBytes: current.size ? pages * pageSize : null,
        readBytesPerSecond: rate(1),
        writeBytesPerSecond: rate(2),
      })}\n`,
    )
    previous = current
    last = now
  }
}

async function supervise(data: Request, closed: Promise<unknown>) {
  let lib: ReturnType<typeof bindings>
  try {
    lib = bindings()
    children(process.pid)
  } catch {
    return 'unsupported'
  }
  // PR_SET_CHILD_SUBREAPER keeps detached descendants under our ownership.
  if (lib.setsid() < 0 || lib.prctl(36, 1, 0, 0, 0) !== 0) return 'unsupported'
  const fd = new Int32Array([0, 1]) // pollfd for the lifetime pipe
  if (lib.poll(ptr(fd), 1, 0) !== 0) return 'interrupted'
  let tool: Bun.Subprocess<'ignore', 'inherit', 1>
  try {
    tool = Bun.spawn(data.argv, {
      cwd: data.cwd,
      env: data.env,
      stdin: 'ignore',
      stdout: 'inherit',
      stderr: 1,
      detached: true,
    })
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return code === 'ENOENT'
      ? 'missing'
      : code === 'EACCES'
        ? 'denied'
        : 'launch'
  }
  const leader = tool.pid
  // Bun owns the direct child's exit status. Reap only adopted helpers until it exits.
  const status = new Int32Array(1)
  const sample = data.sample ? sampler(lib) : undefined
  function update() {
    for (const pid of children(process.pid)) {
      if (pid !== leader) lib.waitpid(pid, ptr(status), 1)
    }
    sample?.()
  }
  // Losing the server can also close the metrics pipe before stdin EOF.
  // Never let a failed sample bypass tree cleanup.
  const stop = Promise.withResolvers<null>()
  function tick() {
    if (data.identity && stopRequested(data.identity)) stop.resolve(null)
    try {
      update()
    } catch {
      /* Sampling is best effort. */
    }
  }
  const timer = setInterval(tick, 500)
  try {
    tick()
    const result = await Promise.race([
      tool.exited,
      stop.promise,
      closed.then(() => null),
    ])
    if (result === null) {
      tool.kill('SIGKILL')
      await tool.exited
      return 'interrupted'
    }
    return tool.signalCode ? 'signal' : String(result)
  } finally {
    clearInterval(timer)
    reapTree(lib, status)
  }
}

function reapTree(lib: ReturnType<typeof bindings>, status: Int32Array) {
  // Every death can reparent another generation, including new sessions.
  while (true) {
    for (const pid of children(process.pid)) process.kill(pid, 'SIGKILL')
    if (lib.waitpid(-1, ptr(status), 0) >= 0) continue
    const location = lib.__errno_location()
    if (!location) throw Error('Cannot read waitpid error.')
    const errno = read.i32(location)
    if (errno === 10) break // ECHILD
    if (errno !== 4) throw Error('Cannot reap tool descendants.')
  }
}

export async function runSupervisor() {
  const reader = Bun.stdin.stream().getReader()
  const decoder = new TextDecoder()
  let request = ''
  while (!request.endsWith('\n')) {
    const { done, value } = await reader.read()
    if (done) process.exit(0)
    request += decoder.decode(value, { stream: true })
  }
  const data: Request = JSON.parse(request)
  const result = await supervise(data, reader.read())
  if (data.identity) confirmStopped(data.identity)
  writeSync(2, result)
  process.exit(0)
}

if (import.meta.main) await runSupervisor()
