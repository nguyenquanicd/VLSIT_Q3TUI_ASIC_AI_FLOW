import { createHash } from 'node:crypto'
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'

export interface CallOwner {
  directory: string
  executionId: string
  callId: string
  worktree: string
}

export interface Supervisor extends CallOwner {
  pid: number
  start: string
  nonce: string
  proof: string
}

function start(pid: number) {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
  // Field 22 follows comm, which can contain spaces and parentheses.
  const ticks = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]
  if (!ticks || !/^\d+$/.test(ticks)) throw Error('Invalid process identity.')
  return `${readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()}/${ticks}`
}

function write(path: string, value: string) {
  writeFileSync(path, value, { flag: 'wx', mode: 0o600 })
}

function read(path: string) {
  if (!lstatSync(path).isFile()) throw Error('Invalid supervisor evidence.')
  const fd = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  )
  try {
    const file = fstatSync(fd)
    if (!file.isFile() || file.nlink !== 1 || file.size > 32768)
      throw Error('Invalid supervisor evidence.')
    return readFileSync(fd, 'utf8')
  } finally {
    closeSync(fd)
  }
}

function digest(proof: string) {
  return createHash('sha256').update(proof).digest('hex')
}

// Record ownership before the supervisor receives permission to launch.
export function register(owner: CallOwner, pid: number): Supervisor {
  const proof = crypto.randomUUID()
  const identity = {
    ...owner,
    pid,
    start: start(pid),
    nonce: digest(proof),
  }
  const raw = JSON.stringify(identity)
  write(join(owner.directory, 'supervisor.json'), raw)
  // Keep a commitment to the exact launch outside the process record. It
  // can authenticate a surviving receipt, never authorize a PID or a stop.
  write(join(owner.directory, 'launch.sha256'), digest(raw))
  return { ...identity, proof }
}

function stopPath(identity: Omit<Supervisor, 'proof'>) {
  return join(identity.directory, `stop-${identity.nonce}`)
}

export function stopRequested(identity: Omit<Supervisor, 'proof'>) {
  return existsSync(stopPath(identity))
}

export function confirmStopped(identity: Supervisor) {
  write(join(identity.directory, 'stopped.json'), JSON.stringify(identity))
}

export async function ensureStopped(owner: CallOwner): Promise<boolean> {
  try {
    const receipt = join(owner.directory, 'stopped.json')
    const supervisor = join(owner.directory, 'supervisor.json')
    const registered = lstatSync(supervisor, { throwIfNoEntry: false })
    const raw = registered ? read(supervisor) : receiptRecord().raw
    const commitment = join(owner.directory, 'launch.sha256')
    if (
      (!registered || lstatSync(commitment, { throwIfNoEntry: false })) &&
      digest(raw) !== read(commitment)
    )
      return false
    const identity: Omit<Supervisor, 'proof'> = JSON.parse(raw)
    if (
      identity.callId !== owner.callId ||
      identity.executionId !== owner.executionId ||
      identity.directory !== owner.directory ||
      identity.worktree !== owner.worktree ||
      !Number.isSafeInteger(identity.pid) ||
      identity.pid <= 0 ||
      typeof identity.start !== 'string' ||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\/\d+$/.test(
        identity.start,
      ) ||
      typeof identity.nonce !== 'string' ||
      !/^[a-f0-9]{64}$/.test(identity.nonce)
    )
      return false
    if (!registered || existsSync(receipt)) return matches()
    function receiptRecord() {
      const { proof, ...record } = JSON.parse(read(receipt))
      return { proof, raw: JSON.stringify(record) }
    }
    function matches() {
      const record = receiptRecord()
      return (
        typeof record.proof === 'string' &&
        digest(record.proof) === identity.nonce &&
        record.raw === raw
      )
    }
    // Never signal a PID. Only the original supervisor observes this request.
    let current: string
    try {
      current = start(identity.pid)
    } catch {
      // The supervisor can publish its receipt and exit between both reads.
      return matches()
    }
    if (current !== identity.start) return false
    if (!stopRequested(identity)) write(stopPath(identity), '')
    for (let n = 0; n < 40; n++) {
      await Bun.sleep(25)
      if (existsSync(receipt)) return matches()
    }
  } catch {
    // Missing, unsafe or incomplete evidence keeps the checkout on hold.
  }
  return false
}
