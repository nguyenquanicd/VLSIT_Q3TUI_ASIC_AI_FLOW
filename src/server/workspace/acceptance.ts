import { execFile, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { ApiError } from '../../api/error'
import type { StepRun } from '../../api/execution'
import type { ExecutionRecord } from '../persistence/execution-store'
import { filterOverrides, prepareWorktree } from './worktrees'

const pending = new Map<string, Promise<string>>()
const hash = (data: Buffer | string) =>
  createHash('sha256').update(data).digest('hex')

// A local draft blocks publication without changing the reviewed evidence.
export class CheckoutBlocked extends ApiError {
  constructor(message: string) {
    super('CONFLICT', message)
  }
}

class TargetAdvanced extends ApiError {
  constructor() {
    super('CONFLICT', 'The target advanced again. Retry approval.')
  }
}
function conflict(message: string): never {
  throw new ApiError('CONFLICT', message)
}

const commitId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
type Prepare = (base: string, next: string, secondParent?: string) => void
type ForkPublication = {
  stage?: (base: string, revision: string) => void
  retained?: { base: string; revision: string }
}
type Verify = (
  changed: string[],
  head: string,
  targetDirectory?: string,
  candidate?: string,
) => void

function validate(path: string, digest: string | null) {
  if (
    typeof path !== 'string' ||
    /[\\\p{Cc}]/u.test(path) ||
    path
      .split('/')
      .some(
        (part) =>
          !part ||
          part === '.' ||
          part === '..' ||
          /^\.git(?:attributes)?$/i.test(part),
      ) ||
    /^\.q3studio(\/|$)/i.test(path) ||
    (digest !== null &&
      (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)))
  )
    throw new ApiError(
      'VALIDATION_ERROR',
      'Expected a relative output file and its SHA-256 digest or an explicit deletion.',
    )
}

function file(root: string, path: string) {
  const parts = path.split('/')
  let current = root
  for (const [i, part] of parts.entries()) {
    current = join(current, part)
    const item = lstatSync(current, { throwIfNoEntry: false })
    if (!item) return null
    if (i === parts.length - 1) {
      if (!item.isFile() || item.nlink !== 1)
        conflict(`Unsafe output file: ${path}`)
      return {
        bytes: readFileSync(current),
        mode: item.mode & 0o100 ? '100755' : '100644',
      }
    }
    if (!item.isDirectory()) conflict(`Unsafe output parent: ${path}`)
  }
  return null
}

function evidence(root: string, path: string, digest: string | null) {
  const source = file(root, path)
  if (digest === null) {
    if (source) conflict(`Deleted output reappeared: ${path}`)
    return null
  }
  if (!source || hash(source.bytes) !== digest)
    conflict(`Output evidence changed: ${path}`)
  return source.bytes
}

const flags = [
  '--literal-pathspecs',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.autocrlf=false',
  '-c',
  'submodule.recurse=false',
  '-c',
  'commit.gpgSign=false',
  '-c',
  'gc.auto=0',
]
function environment() {
  return {
    ...Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)),
    ),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_ALLOW_PROTOCOL: '',
    GIT_NO_LAZY_FETCH: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'Q3 Studio',
    GIT_AUTHOR_EMAIL: 'q3studio@localhost',
    GIT_COMMITTER_NAME: 'Q3 Studio',
    GIT_COMMITTER_EMAIL: 'q3studio@localhost',
  }
}

function repository(root: string, objects?: string) {
  const env = objects
    ? { ...environment(), GIT_OBJECT_DIRECTORY: objects }
    : environment()
  function git(
    args: string[],
    input?: Buffer | string,
    index?: string,
  ): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = execFile(
        'git',
        [...flags, ...args],
        {
          cwd: root,
          env: index ? { ...env, GIT_INDEX_FILE: index } : env,
          encoding: 'utf8',
        },
        (error, stdout) => {
          if (error)
            reject(
              new ApiError(
                'CONFLICT',
                `Git could not safely complete ${args[0]}. Inspect the target and worktree.`,
              ),
            )
          else resolve(stdout.replace(/\n$/, ''))
        },
      )
      child.stdin?.on('error', reject)
      child.stdin?.end(input)
    })
  }
  return git
}

type Git = ReturnType<typeof repository>

type Reconcile = (
  run: StepRun,
  head: string,
  paths: string[],
  apply: ((validate: () => void) => void) | undefined,
) => void

// Only the live scheduler can replace review evidence or assign a repair.
const controllers = new Map<string, Set<Reconcile>>()
export function onOutputConflict(root: string, handler: Reconcile) {
  const key = realpathSync(root)
  const owners = controllers.get(key) ?? new Set<Reconcile>()
  controllers.set(key, owners)
  owners.add(handler)
  return () => {
    owners.delete(handler)
    if (!owners.size) controllers.delete(key)
  }
}

// Never run repository merge drivers or accept conflict markers. Git's
// three-way text merge must succeed without a preference for either side.
function mergeText(
  root: string,
  original: string,
  target: string,
  incoming: Buffer,
) {
  const maxBuffer = 1024 * 1024
  if (incoming.length > maxBuffer) return
  const temp = mkdtempSync(join(tmpdir(), 'q3-reconcile-'))
  try {
    const git = (...args: string[]) =>
      execFileSync('git', [...flags, ...args], {
        cwd: root,
        env: environment(),
        maxBuffer,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    const files = [
      incoming,
      git('cat-file', 'blob', original),
      git('cat-file', 'blob', target),
    ]
    const names = files.map((bytes, i) => {
      if (
        bytes.includes(0) ||
        !Buffer.from(bytes.toString('utf8')).equals(bytes)
      )
        throw new Error('Binary output')
      const name = join(temp, String(i))
      writeFileSync(name, bytes, { flag: 'wx', mode: 0o600 })
      return name
    })
    const merged = git('merge-file', '-p', '--', ...names)
    if (/^(?:<{7}|={7}|>{7}|\|{7})(?:\s|$)/m.test(merged.toString())) return
    return merged
  } catch {
    return undefined
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

function replaceEvidence(
  root: string,
  path: string,
  expected: Buffer,
  next: Buffer,
) {
  const source = file(root, path)
  if (!source?.bytes.equals(expected))
    conflict(`Output evidence changed: ${path}`)
  const temp = join(root, `.q3-reconcile-${crypto.randomUUID()}`)
  writeFileSync(temp, next, {
    flag: 'wx',
    mode: lstatSync(join(root, path)).mode & 0o777,
  })
  try {
    if (!file(root, path)?.bytes.equals(expected))
      conflict(`Output evidence changed: ${path}`)
    renameSync(temp, join(root, path))
  } finally {
    rmSync(temp, { force: true })
  }
}

function readGit(cwd: string, ...args: string[]) {
  const bytes = execFileSync('git', [...flags, ...args], {
    cwd,
    env: environment(),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const value = bytes.toString('utf8')
  if (!Buffer.from(value).equals(bytes))
    conflict('Unsupported Git path encoding.')
  return value.replace(/\n$/, '')
}

function gitDirectory(cwd: string, path: string) {
  // Git 2.30 can report repository paths relative to its command cwd.
  // Resolve on disk before collapsing any ".." after a symlink.
  if (!path) conflict('Missing Git directory.')
  try {
    return realpathSync.native(isAbsolute(path) ? path : `${cwd}/${path}`)
  } catch {
    return conflict('Cannot resolve the Git directory.')
  }
}

// Retain a prepared comparison independently of checkout movement and Git GC.
// Each ref names a specific object. Never replace or follow a foreign ref.
export function retainComparison(root: string, candidate: string) {
  if (!commitId.test(candidate)) conflict('Invalid prepared commit.')
  const ref = `refs/q3studio/comparisons/${candidate}`
  try {
    const existing = readGit(
      root,
      'for-each-ref',
      '--format=%(objectname) %(symref)',
      ref,
    )
    if (existing === `${candidate} `) return
    if (existing) conflict('Unexpected comparison reference.')
    readGit(
      root,
      'update-ref',
      '--no-deref',
      ref,
      candidate,
      '0'.repeat(candidate.length),
    )
  } catch {
    conflict('Could not retain the pending comparison commit.')
  }
}

export function targetCheckout(root: string, branch: string) {
  try {
    return readGit(root, 'symbolic-ref', 'HEAD') === `refs/heads/${branch}`
  } catch {
    return false
  }
}

// Read the exact local branch, never a tag, revision expression or symbolic alias.
export function targetHead(root: string, branch: string): string {
  const ref = `refs/heads/${branch}`
  try {
    if (typeof branch !== 'string' || !branch)
      conflict('Missing target branch.')
    readGit(root, 'check-ref-format', ref)
    const line = readGit(
      root,
      'for-each-ref',
      '--format=%(refname) %(objecttype) %(objectname) %(symref)',
      ref,
    )
    const oid = line.split(' ')[2]
    if (oid && commitId.test(oid) && line === `${ref} commit ${oid} `)
      return oid
  } catch {
    // Normalize invalid refs, missing repositories and unreadable objects.
  }
  return conflict('The recorded target branch is missing or invalid.')
}

function checkedOut(root: string, branch: string) {
  // Git 2.34 has no worktree list -z. Reject ambiguous records rather than
  // interpreting part of a path as a branch or silently missing a checkout.
  const listing = readGit(root, 'worktree', 'list', '--porcelain')
  const entries = listing.replace(/\n$/, '').split('\n\n')
  const seen = new Set<string>()
  let local = false
  for (const entry of entries) {
    const [line, head, state, ...extra] = entry.split('\n')
    const path = line?.startsWith('worktree ') ? line.slice(9) : ''
    if (
      !isAbsolute(path) ||
      /[\\\p{Cc}]/u.test(path) ||
      path.split('/').some((part) => part === '.' || part === '..') ||
      path.trimEnd() !== path ||
      !head?.startsWith('HEAD ') ||
      !commitId.test(head.slice(5)) ||
      (state !== 'detached' &&
        !/^branch refs\/heads\/[^\s\\]+$/.test(state ?? '')) ||
      extra.some((field) => !/^(locked|prunable)( .*)?$/.test(field))
    )
      conflict('Cannot safely identify the Git worktree checkouts.')
    const checkout = resolve(path)
    if (seen.has(checkout)) conflict('Duplicate Git worktree registration.')
    seen.add(checkout)
    if (state !== `branch refs/heads/${branch}`) continue
    if (checkout !== root)
      conflict('The recorded target branch is checked out in another worktree.')
    local = true
  }
  if (!seen.has(root)) conflict('Missing project worktree registration.')
  return local
}

// Use an independent index and empty configuration. Only read objects from
// the project. Disable Git's built-in transformations as well as filters.
async function snapshot(root: string, git: Git, temp: string, commit: string) {
  const objects = gitDirectory(
    root,
    await git(['rev-parse', '--git-path', 'objects']),
  )
  const format = commit.length === 64 ? 'sha256' : 'sha1'
  await repository(temp)([
    'init',
    '--quiet',
    '--template=',
    `--object-format=${format}`,
  ])
  const copy = repository(temp, objects)
  mkdirSync(join(temp, '.git', 'info'), { recursive: true })
  mkdirSync(join(temp, 'files'))
  writeFileSync(
    join(temp, '.git', 'info', 'attributes'),
    '* -filter -ident -text -crlf -eol -working-tree-encoding\n',
  )
  await copy(['read-tree', commit])
  const dir = join(temp, 'files')
  await copy(['checkout-index', '--all', `--prefix=${dir}/`])
  return dir
}

function treeEntry(tree: string, path: string) {
  if (!tree) return null
  const match = /^(100644|100755) blob ([a-f0-9]+)\t/.exec(tree)
  if (!match?.[1] || !match[2] || tree !== `${match[0]}${path}\0`)
    conflict(`Unsupported target entry: ${path}`)
  return { mode: match[1], oid: match[2] }
}

async function inspectTarget(
  git: Git,
  root: string,
  commit: string,
  path: string,
) {
  const tree = treeEntry(await git(['ls-tree', '-z', commit, '--', path]), path)
  const index = await git(['ls-files', '-svz', '--', path])
  const local = file(root, path)
  if (!tree) {
    if (index || local)
      throw new CheckoutBlocked(
        `Local file or staged change overlaps output: ${path}`,
      )
    return null
  }
  const { mode, oid } = tree
  if (
    !local ||
    index !== `H ${mode} ${oid} 0\t${path}\0` ||
    local.mode !== mode ||
    (await git(['hash-object', '--stdin', '--no-filters'], local.bytes)) !== oid
  )
    throw new CheckoutBlocked(`Local edits overlap output: ${path}`)
  return { mode, oid, digest: hash(local.bytes) }
}

class PrepareUnacknowledged extends ApiError {
  constructor() {
    super('CONFLICT', 'Git did not acknowledge the target ref lock.')
  }
}

const bufferedGit = new Set<string>()

async function waitForPrepare(reader: ReadableStreamDefaultReader<Uint8Array>) {
  const expired = Promise.withResolvers<never>()
  const timer = setTimeout(
    () => expired.reject(new PrepareUnacknowledged()),
    2000,
  )
  const expected = 'start: ok\nprepare: ok\n'
  let response = ''
  try {
    while (response.replaceAll('\r\n', '\n') !== expected) {
      const { value, done } = await Promise.race([
        reader.read(),
        expired.promise,
      ])
      if (done) return false
      response += Buffer.from(value).toString('utf8')
      if (
        !expected.startsWith(
          response.replaceAll('\r\n', '\n').replace(/\r$/, ''),
        )
      )
        conflict('Unexpected Git ref transaction response.')
    }
    return true
  } finally {
    clearTimeout(timer)
  }
}

async function refTransaction(
  root: string,
  command: string[],
  branch: string,
  old: string,
  next: string,
  verify: () => Promise<boolean>,
) {
  const ref = `refs/heads/${branch}`
  const child = Bun.spawn(command, {
    cwd: root,
    env: environment(),
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'ignore',
  })
  const reader = child.stdout.getReader()
  let commitSent = false
  let unanswered = false
  try {
    child.stdin.write(`start\nupdate ${ref} ${next} ${old}\nprepare\n`)
    await child.stdin.flush()
    if (!(await waitForPrepare(reader))) {
      if (targetHead(root, branch) !== old) throw new TargetAdvanced()
      conflict('Git could not lock the expected target revision.')
    }
    if (!(await verify())) return
    child.stdin.write('commit\n')
    commitSent = true
    await child.stdin.flush()
  } catch (error) {
    unanswered = error instanceof PrepareUnacknowledged
    throw error
  } finally {
    // Even if Git never flushed its prepare reply it may hold the ref lock.
    // Send abort and EOF first so Git can retire its own transaction.
    // Once commit is sent, wait without a deadline: the checkout may already
    // have changed and Git must finish publishing the ref.
    const terminate = commitSent
      ? undefined
      : setTimeout(() => child.kill('SIGTERM'), 2000)
    const kill = commitSent
      ? undefined
      : setTimeout(() => child.kill('SIGKILL'), 4000)
    try {
      if (child.exitCode === null) {
        try {
          try {
            if (!commitSent) {
              child.stdin.write('abort\n')
              await child.stdin.flush()
            }
          } finally {
            child.stdin.end()
          }
        } catch {
          // The pipe may already have closed; wait for Git to exit.
        }
      }
      await child.exited
      if (unanswered && child.exitCode !== 0)
        conflict('Git did not exit cleanly after the target ref lock timeout.')
    } finally {
      clearTimeout(terminate)
      clearTimeout(kill)
      reader.releaseLock()
    }
  }
  if (child.exitCode !== 0)
    conflict(
      'Git publication failed. Inspect the target checkout and index before retrying.',
    )
}

// Prepare a fast-forward under Git's ref lock. A two-tree checkout keeps
// unrelated index entries and working edits. Never force a checkout or reset.
async function publish(
  root: string,
  git: Git,
  branch: string,
  local: boolean,
  old: string,
  next: string,
  check: () => Promise<void>,
  prepare?: Prepare,
  stage?: ForkPublication['stage'],
  secondParent?: string,
) {
  const lookup = { PATH: process.env.PATH, cwd: root }
  const binary = Bun.which('git', lookup) ?? 'git'
  const args = [...flags, 'update-ref', '--no-deref', '--stdin']
  const run = (command: string[]) =>
    refTransaction(root, command, branch, old, next, verify)
  async function verify() {
    await check()
    if (stage) {
      retainComparison(root, next)
      stage(old, next)
      return false
    }
    prepare?.(old, next, secondParent)
    if (checkedOut(root, branch) !== local)
      conflict('Target checkout changed during acceptance.')
    if (local) await git(['read-tree', '-m', '-u', old, next])
    return true
  }
  const lineBuffer = () =>
    process.platform === 'linux' ? Bun.which('stdbuf', lookup) : null
  if (bufferedGit.has(binary)) {
    const stdbuf = lineBuffer()
    if (stdbuf) return run([stdbuf, '-oL', binary, ...args])
  }
  try {
    await run([binary, ...args])
  } catch (error) {
    if (!(error instanceof PrepareUnacknowledged)) throw error
    // Older Git buffers update-ref stdout on a pipe. Retry only after
    // aborting the unanswered transaction, with the same expected old ref.
    const stdbuf = lineBuffer()
    if (!stdbuf) throw error
    await run([stdbuf, '-oL', binary, ...args])
    bufferedGit.add(binary)
  }
}

function checkGitState(admin: string, targetLockHeld = false) {
  // Keep in sync with the registration and cleanup guard in worktrees.ts.
  for (const marker of [
    'MERGE_HEAD',
    'CHERRY_PICK_HEAD',
    'REVERT_HEAD',
    'BISECT_START',
    'rebase-merge',
    'rebase-apply',
    'sequencer',
    'index.lock',
    'HEAD.lock',
  ]) {
    if (
      !(targetLockHeld && marker === 'HEAD.lock') &&
      lstatSync(join(admin, marker), { throwIfNoEntry: false })
    )
      conflict(`Finish the pending Git operation first: ${marker}`)
  }
  if (!lstatSync(join(admin, 'index')).isFile())
    conflict('Expected a regular Git index.')
}

async function integrate(
  root: string,
  run: StepRun,
  record: ExecutionRecord,
  files: Map<string, string | null>,
  verify: Verify,
  prepare?: Prepare,
  fork?: ForkPublication,
) {
  const { branch, commit: recorded } = record.target
  const base = run.revision
  if (
    !commitId.test(base) ||
    !commitId.test(recorded) ||
    run.executionId !== record.state.execution.id ||
    !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(run.workId) ||
    run.worktree !== join(root, '.q3studio', 'state', 'worktrees', run.workId)
  )
    conflict('The worktree or execution identity changed.')
  for (const [path, digest] of files) validate(path, digest)
  if (
    !lstatSync(join(run.worktree, '.git'), { throwIfNoEntry: false })?.isFile()
  )
    conflict('Missing managed worktree.')
  await prepareWorktree(root, run.workId, base)
  const git = repository(root)
  const current = targetHead(root, branch)
  const retained = fork?.retained
  if (retained) {
    for (const oid of [retained.base, retained.revision])
      if (!commitId.test(oid) || oid.length !== current.length)
        conflict('Invalid retained work revision.')
    if (
      (await git(['rev-list', '--parents', '--no-walk', retained.revision])) !==
      `${retained.revision} ${retained.base}`
    )
      conflict('The retained work revision changed.')
    await git(['merge-base', '--is-ancestor', retained.base, current])
  }
  const local = checkedOut(root, branch)
  await git(['merge-base', '--is-ancestor', base, current])
  if (recorded !== base)
    await git(['merge-base', '--is-ancestor', recorded, current])
  if (local) checkGitState(await git(['rev-parse', '--absolute-git-dir']))
  const config = local
    ? await git(['config', '--null', '--name-only', '--list'])
    : ''
  if (
    config
      .split('\0')
      .some((name) =>
        /^filter\..*\.(smudge|process|clean)$|^core\.sparsecheckout$/is.test(
          name,
        ),
      )
  )
    throw new ApiError(
      'BLOCKED',
      'Custom checkout filters and sparse checkouts require manual integration.',
    )
  const changes: string[] = []
  const unresolved: string[] = []
  const edits: { path: string; bytes: Buffer; merged: Buffer }[] = []
  const originals = new Map<string, string | undefined>()
  const changed =
    base === current
      ? []
      : (
          await git([
            'diff-tree',
            '--no-renames',
            '--no-commit-id',
            '--name-only',
            '-z',
            '-r',
            base,
            current,
          ])
        )
          .split('\0')
          .filter(Boolean)
  for (const [path, digest] of files) {
    const bytes = evidence(run.worktree, path, digest)
    const checkout = local
      ? await inspectTarget(git, root, current, path)
      : undefined
    const before = local
      ? checkout
      : treeEntry(await git(['ls-tree', '-z', current, '--', path]), path)
    if (local) originals.set(path, checkout?.digest)
    if (bytes === null) {
      const original = treeEntry(
        await git(['ls-tree', '-z', base, '--', path]),
        path,
      )
      if (!original) conflict(`Deletion requires a tracked output: ${path}`)
      if (!before) continue
      if (original.oid !== before.oid || original.mode !== before.mode) {
        unresolved.push(path)
        continue
      }
      changes.push(`0 ${'0'.repeat(current.length)}\t${path}\0`)
      continue
    }
    const blob = await git(
      ['hash-object', '-w', '--stdin', '--no-filters'],
      bytes,
    )
    if (before?.oid === blob) continue
    if (changed.includes(path)) {
      const original = treeEntry(
        await git(['ls-tree', '-z', base, '--', path]),
        path,
      )
      const merged =
        original && before && original.mode === before.mode
          ? mergeText(root, original.oid, before.oid, bytes)
          : undefined
      if (!merged) unresolved.push(path)
      else if (!merged.equals(bytes)) edits.push({ path, bytes, merged })
    }
    const attrs = local
      ? await git([
          'check-attr',
          '-z',
          'filter',
          'ident',
          'text',
          'eol',
          'working-tree-encoding',
          '--',
          path,
        ])
      : ''
    if (
      attrs
        .split('\0')
        .some(
          (field, i) =>
            i % 3 === 2 && field !== 'unspecified' && field !== 'unset',
        )
    )
      conflict(`Checkout transformations are unsupported for ${path}`)
    changes.push(`${before?.mode ?? '100644'} ${blob}\t${path}\0`)
  }
  if (unresolved.length || edits.length) {
    if (retained) conflict('Target changes overlap the approved fork output.')
    const owners = controllers.get(root)
    const handler = owners?.size === 1 ? [...owners][0] : undefined
    if (targetHead(root, branch) !== current) throw new TargetAdvanced()
    for (const [path, digest] of files) evidence(run.worktree, path, digest)
    const paths = [...unresolved, ...edits.map((e) => e.path)]
    handler?.(
      run,
      current,
      paths,
      unresolved.length
        ? undefined
        : (validate) => {
            const applied: typeof edits = []
            try {
              for (const edit of edits) {
                replaceEvidence(
                  run.worktree,
                  edit.path,
                  edit.bytes,
                  edit.merged,
                )
                applied.push(edit)
              }
              if (targetHead(root, branch) !== current)
                throw new TargetAdvanced()
              validate()
            } catch (error) {
              for (const edit of applied.reverse())
                replaceEvidence(
                  run.worktree,
                  edit.path,
                  edit.merged,
                  edit.bytes,
                )
              throw error
            }
          },
    )
    conflict(`The target changed an accepted output: ${paths.join(', ')}`)
  }
  let candidate: string | undefined
  async function check() {
    if (targetHead(root, branch) !== current) throw new TargetAdvanced()
    if (checkedOut(root, branch) !== local)
      conflict('Target checkout changed during acceptance.')
    if (local) {
      for (const path of files.keys())
        await inspectTarget(git, root, current, path)
      verify(changed, current, root, candidate)
    } else {
      const temp = mkdtempSync(join(tmpdir(), 'q3-target-'))
      try {
        verify(
          changed,
          current,
          await snapshot(root, git, temp, current),
          candidate,
        )
      } finally {
        rmSync(temp, { recursive: true, force: true })
      }
    }
    if (checkedOut(root, branch) !== local)
      conflict('Target checkout changed during verification.')
    for (const [path, digest] of files) {
      evidence(run.worktree, path, digest)
      if (!local) continue
      const checkout = file(root, path)
      if ((checkout ? hash(checkout.bytes) : undefined) !== originals.get(path))
        conflict(`Local file changed during acceptance: ${path}`)
    }
  }
  if (!changes.length) {
    const included =
      !retained ||
      (await git(['merge-base', current, retained.revision])) ===
        retained.revision
    if (included) {
      await check()
      if (targetHead(root, branch) !== current) throw new TargetAdvanced()
      return current
    }
  }

  // Build from the committed target, never from either checkout's staging area.
  const temp = mkdtempSync(join(tmpdir(), 'q3-accept-'))
  let tree: string
  try {
    const index = join(temp, 'index')
    await git(['read-tree', current], undefined, index)
    await git(['update-index', '-z', '--index-info'], changes.join(''), index)
    tree = await git(['write-tree'], undefined, index)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
  const paths = await git([
    'diff-tree',
    '--no-renames',
    '--no-commit-id',
    '--name-only',
    '-z',
    '-r',
    current,
    tree,
  ])
  if (paths.split('\0').some((path) => path && !files.has(path)))
    conflict('Integration would change files outside the accepted output set.')
  const saved = record.comparisons?.[run.id]
  const reusable =
    saved &&
    saved.base === current &&
    commitId.test(saved.commit) &&
    (await git(['show', '--no-patch', '--format=%T %P', saved.commit])) ===
      `${tree} ${current}`
  const exactFork = retained && retained.base === current
  if (
    exactFork &&
    (await git(['show', '-s', '--format=%T', retained.revision])) !== tree
  )
    conflict('Approved fork outputs changed.')
  const secondParent = retained && !exactFork ? retained.revision : undefined
  const next = exactFork
    ? retained.revision
    : reusable && !retained
      ? saved.commit
      : await git(
          [
            'commit-tree',
            tree,
            '-p',
            current,
            ...(secondParent ? ['-p', secondParent] : []),
          ],
          `feat(workflow): accept step outputs\n\nExecution: ${run.executionId}\nWork: ${run.workId}\nStep-Run: ${run.id}\n`,
        )
  candidate = next
  await publish(
    root,
    git,
    branch,
    local,
    current,
    next,
    check,
    prepare,
    fork?.stage,
    secondParent,
  )
  return next
}

export async function acceptChanges(
  root: string,
  run: StepRun,
  record: ExecutionRecord,
  files: Map<string, string | null>,
  verify: Verify,
  prepare?: Prepare,
  fork?: ForkPublication,
): Promise<string> {
  const project = realpathSync(root)
  const scope = new Map(files)
  const previous = pending.get(project)
  const operation = (async () => {
    await previous?.catch(() => undefined)
    try {
      return await integrate(project, run, record, scope, verify, prepare, fork)
    } catch (error) {
      // A concurrent commit won the CAS before the journal was prepared.
      if (!(error instanceof TargetAdvanced)) throw error
      return integrate(project, run, record, scope, verify, prepare, fork)
    }
  })()
  pending.set(project, operation)
  try {
    return await operation
  } finally {
    if (pending.get(project) === operation) pending.delete(project)
  }
}

type OutputSet = ReadonlyMap<string, string | null>

export function verifyWorkWriteScope(
  directory: string,
  scope: (path: string) => boolean,
  previous: OutputSet,
) {
  const git = (...args: string[]) => readGit(directory, ...args)
  checkGitState(git('rev-parse', '--absolute-git-dir'))
  const overrides = filterOverrides(
    git('config', '--null', '--name-only', '--list'),
  )
  function preserve(path: string): never {
    conflict(
      `Preserve local changes to ${path} before running this step, then pause and resume.`,
    )
  }
  for (const line of git('ls-files', '-svz').split('\0')) {
    if (!line) continue
    const tab = line.indexOf('\t')
    const path = line.slice(tab + 1)
    if (!scope(path)) continue
    const baseline = treeEntry(git('ls-tree', '-z', 'HEAD', '--', path), path)
    if (!baseline || line !== `H ${baseline.mode} ${baseline.oid} 0\t${path}`)
      preserve(path)
    const material = file(directory, path)
    if (!material) {
      if (previous.get(path) !== null) preserve(path)
      continue
    }
    const digest = createHash(baseline.oid.length === 64 ? 'sha256' : 'sha1')
      .update(`blob ${material.bytes.length}\0`)
      .update(material.bytes)
      .digest('hex')
    if (
      material.mode !== baseline.mode ||
      (digest !== baseline.oid && previous.get(path) !== hash(material.bytes))
    )
      preserve(path)
  }
  for (const line of git(
    ...overrides,
    'status',
    '--porcelain=v1',
    '-z',
    '--no-renames',
    '--ignored',
    '--untracked-files=all',
  ).split('\0')) {
    if (!line) continue
    const path = line.slice(3)
    if (!scope(path)) continue
    const digest = previous.get(path)
    if (
      digest === undefined ||
      (!line.startsWith(' ') && !line.startsWith('?? '))
    )
      preserve(path)
    try {
      evidence(directory, path, digest ?? null)
      if (line.startsWith('?? ') && file(directory, path)?.mode !== '100644')
        preserve(path)
    } catch {
      preserve(path)
    }
  }
}

export type SelectedWork = {
  checkout: string
  scope: (path: string) => boolean
  reporterFiles: OutputSet
  verifyRepair: (before: string, after: string) => void
}

export async function prepareWorkCommit(
  root: string,
  run: StepRun,
  files: OutputSet,
  selected?: SelectedWork,
) {
  await prepareWorktree(root, run.workId, selected?.checkout ?? run.revision)
  const git = repository(root)
  const updates: string[] = []
  for (const [path, digest] of files) {
    validate(path, digest)
    const material = evidence(run.worktree, path, digest)
    const prior = treeEntry(
      await git(['ls-tree', '-z', run.revision, '--', path]),
      path,
    )
    if (selected?.scope(path)) {
      const chosen = treeEntry(
        await git(['ls-tree', '-z', selected.checkout, '--', path]),
        path,
      )
      const blob = material
        ? await git(['hash-object', '--stdin', '--no-filters'], material)
        : null
      if (
        (chosen?.oid ?? null) !== blob ||
        (chosen && chosen.mode !== file(run.worktree, path)?.mode)
      )
        conflict(`Selected commit evidence changed: ${path}`)
    }
    if (material === null) {
      if (!prior) conflict(`Deletion requires a tracked output: ${path}`)
      updates.push(`0 ${'0'.repeat(run.revision.length)}\t${path}\0`)
    } else {
      const blob = await git(
        ['hash-object', '-w', '--stdin', '--no-filters'],
        material,
      )
      const mode = prior?.mode ?? '100644'
      if (file(run.worktree, path)?.mode !== mode)
        conflict(`Output mode changed: ${path}`)
      if (prior?.oid !== blob) updates.push(`${mode} ${blob}\t${path}\0`)
    }
  }
  if (!updates.length && !selected) return run.revision
  const temp = mkdtempSync(join(tmpdir(), 'q3-work-commit-'))
  try {
    const index = join(temp, 'index')
    await git(['read-tree', run.revision], undefined, index)
    if (updates.length)
      await git(['update-index', '-z', '--index-info'], updates.join(''), index)
    const tree = await git(['write-tree'], undefined, index)
    if (selected) {
      const before = mkdtempSync(join(temp, 'base-'))
      const after = mkdtempSync(join(temp, 'repair-'))
      selected.verifyRepair(
        await snapshot(root, git, before, run.revision),
        await snapshot(root, git, after, tree),
      )
    }
    if (!updates.length) return run.revision
    const commit = await git(
      ['commit-tree', tree, '-p', run.revision],
      `feat(workflow): accept step outputs\n\nExecution: ${run.executionId}\nWork: ${run.workId}\nStep-Run: ${run.id}\n`,
    )
    retainComparison(root, commit)
    return commit
  } finally {
    rmSync(temp, { force: true, recursive: true })
  }
}

// The reviewed bytes already exist in the worktree. Update only scoped index
// entries and the detached HEAD; never check out over the reviewed files.
export function advanceWorkCheckout(
  root: string,
  run: StepRun,
  next: string,
  files: OutputSet,
  selected?: SelectedWork,
  checkOnly = false,
) {
  if (
    !/^[\w-]+$/.test(run.workId) ||
    !commitId.test(run.revision) ||
    !commitId.test(next) ||
    run.worktree !==
      join(root, '.q3studio', 'state', 'worktrees', run.workId) ||
    realpathSync(run.worktree) !== run.worktree ||
    !lstatSync(join(run.worktree, '.git')).isFile()
  )
    conflict('Invalid managed work checkout.')
  const git = (...args: string[]) => readGit(run.worktree, ...args)
  const admin = git('rev-parse', '--absolute-git-dir')
  if (
    realpathSync(admin) !== admin ||
    git('rev-parse', '--show-toplevel') !== run.worktree ||
    gitDirectory(run.worktree, git('rev-parse', '--git-common-dir')) !==
      gitDirectory(root, readGit(root, 'rev-parse', '--git-common-dir')) ||
    resolve(admin, readFileSync(join(admin, 'gitdir'), 'utf8').trimEnd()) !==
      join(run.worktree, '.git')
  )
    conflict('Managed work registration changed.')
  checkGitState(admin)
  const indexPath = join(admin, 'index')
  const originalIndex = readFileSync(indexPath)
  const head = readFileSync(join(admin, 'HEAD'), 'utf8').trimEnd()
  const checkout = selected?.checkout ?? run.revision
  if (
    !commitId.test(checkout) ||
    (head !== checkout && head !== next) ||
    (next !== run.revision &&
      (git('rev-list', '--parents', '--no-walk', next) !==
        `${next} ${run.revision}` ||
        readGit(root, 'rev-parse', `refs/q3studio/comparisons/${next}`) !==
          next))
  )
    conflict('Local acceptance revision changed.')
  const paths = new Set(
    git(
      'diff-tree',
      '--no-commit-id',
      '--no-renames',
      '--name-only',
      '-r',
      '-z',
      run.revision,
      next,
    )
      .split('\0')
      .filter(Boolean),
  )
  if ([...paths].some((path) => !files.has(path)))
    conflict('Local commit includes unapproved paths.')
  const selectedPaths = new Set<string>()
  if (selected) {
    git('merge-base', '--is-ancestor', checkout, run.revision)
    for (const path of git(
      'diff-tree',
      '--no-commit-id',
      '--no-renames',
      '--name-only',
      '-r',
      '-z',
      checkout,
      run.revision,
    ).split('\0')) {
      if (!path) continue
      if (!selected.scope(path) || !files.has(path))
        conflict(
          `Selected commit changes unapproved path: ${path}. Keep this work unpublished and rerun the affected steps with a selection limited to the assigned artifact.`,
        )
      selectedPaths.add(path)
    }
    if ([...paths].some((path) => !selected.scope(path)))
      conflict('Selected repair would change an unrelated output.')
    if (
      git('ls-files', '-v', '-z')
        .split('\0')
        .some((line) => line && !line.startsWith('H '))
    )
      conflict('Selected repair requires an ordinary checkout index.')
    const config = filterOverrides(
      git('config', '--null', '--name-only', '--list'),
    )
    for (const line of git(
      ...config,
      'status',
      '--porcelain=v1',
      '-z',
      '--no-renames',
      '--ignored',
      '--untracked-files=all',
      '--ignore-submodules=none',
    ).split('\0')) {
      if (!line) continue
      const path = line.slice(3)
      if (files.has(path) && selected.scope(path)) continue
      const reviewed = selected.reporterFiles.get(path)
      if (
        reviewed === undefined ||
        (!line.startsWith(' ') && !line.startsWith('?? '))
      )
        conflict(
          `Preserve unrelated checkout changes before accepting the repair: ${path}`,
        )
      evidence(run.worktree, path, reviewed)
    }
  }
  const updates: string[] = []
  for (const [path, digest] of files) {
    validate(path, digest)
    const bytes = evidence(run.worktree, path, digest)
    const blob =
      bytes &&
      createHash(next.length === 64 ? 'sha256' : 'sha1')
        .update(`blob ${bytes.length}\0`)
        .update(bytes)
        .digest('hex')
    const entry = (commit: string) =>
      treeEntry(git('ls-tree', '-z', commit, '--', path), path)
    const after = entry(next)
    const index = git('ls-files', '-svz', '--', path)
    const line = (e: ReturnType<typeof entry>) =>
      e ? `H ${e.mode} ${e.oid} 0\t${path}\0` : ''
    if (
      (index !== line(after) &&
        (head === next || index !== line(entry(checkout)))) ||
      (after
        ? blob !== after.oid || file(run.worktree, path)?.mode !== after.mode
        : blob !== null)
    )
      conflict(`Local index or accepted output changed: ${path}`)
    if (paths.has(path) || selectedPaths.has(path))
      updates.push(
        `${after ? `${after.mode} ${after.oid}` : `0 ${'0'.repeat(next.length)}`}\t${path}\0`,
      )
  }
  if (!checkOnly && head !== next) {
    const lock = `${indexPath}.lock`
    writeFileSync(lock, originalIndex, { flag: 'wx' })
    try {
      if (
        !readFileSync(indexPath).equals(originalIndex) ||
        readFileSync(join(admin, 'HEAD'), 'utf8').trimEnd() !== head
      )
        conflict('Local index or HEAD changed.')
      execFileSync('git', [...flags, 'update-index', '-z', '--index-info'], {
        cwd: run.worktree,
        env: { ...environment(), GIT_INDEX_FILE: lock },
        input: updates.join(''),
      })
      renameSync(lock, indexPath)
    } catch (error) {
      rmSync(lock, { force: true })
      throw error
    }
    git('update-ref', '--no-deref', 'HEAD', next, head)
  }
}

export async function publishWork(
  root: string,
  branch: string,
  base: string,
  heads: string[],
  verify: (position: number, before: string, after: string) => void,
  prepare: Prepare,
) {
  const git = repository(root)
  const current = targetHead(root, branch)
  const local = checkedOut(root, branch)
  await git(['merge-base', '--is-ancestor', base, current])
  const temp = mkdtempSync(join(tmpdir(), 'q3-work-merge-'))
  const index = join(temp, 'index')
  const paths = new Set<string>()
  const snapshots: string[] = []
  let prefix = base
  let next = current
  let secondParent: string | undefined
  try {
    await git(['read-tree', current], undefined, index)
    const materialize = async (tree: string) =>
      snapshot(root, git, mkdtempSync(join(temp, 'prefix-')), tree)
    snapshots.push(await materialize(current))
    for (const head of heads) {
      if (!commitId.test(head)) conflict('Invalid local work commit.')
      if (
        head !== prefix &&
        ((await git(['rev-list', '--parents', '--no-walk', head])) !==
          `${head} ${prefix}` ||
          readGit(root, 'rev-parse', `refs/q3studio/comparisons/${head}`) !==
            head)
      )
        conflict('Local work ancestry changed.')
      const changes = (
        await git([
          'diff-tree',
          '--no-commit-id',
          '--no-renames',
          '--name-only',
          '-r',
          '-z',
          prefix,
          head,
        ])
      )
        .split('\0')
        .filter(Boolean)
      const updates: string[] = []
      const entry = async (revision: string, path: string) =>
        treeEntry(await git(['ls-tree', '-z', revision, '--', path]), path)
      for (const path of changes) {
        validate(path, null)
        if (!paths.has(path)) {
          const [old, latest] = await Promise.all([
            entry(base, path),
            entry(current, path),
          ])
          if (old?.oid !== latest?.oid || old?.mode !== latest?.mode)
            conflict(`Target changed an accepted output: ${path}`)
          paths.add(path)
        }
        const after = await entry(head, path)
        updates.push(
          `${after ? `${after.mode} ${after.oid}` : `0 ${'0'.repeat(head.length)}`}\t${path}\0`,
        )
      }
      if (updates.length)
        await git(
          ['update-index', '-z', '--index-info'],
          updates.join(''),
          index,
        )
      snapshots.push(
        await materialize(await git(['write-tree'], undefined, index)),
      )
      prefix = head
    }
    if (prefix !== base && base === current) next = prefix
    else if (prefix !== base) {
      secondParent = prefix
      next = await git(
        [
          'commit-tree',
          await git(['write-tree'], undefined, index),
          '-p',
          current,
          '-p',
          prefix,
        ],
        'feat(workflow): integrate accepted work\n',
      )
    }
    const check = async () => {
      if (
        targetHead(root, branch) !== current ||
        checkedOut(root, branch) !== local
      )
        throw new TargetAdvanced()
      if (local) {
        // The prepared target ref transaction may itself lock symbolic HEAD.
        checkGitState(await git(['rev-parse', '--absolute-git-dir']), true)
        const config = await git(['config', '--null', '--name-only', '--list'])
        if (
          config
            .split('\0')
            .some((name) =>
              /^filter\..*\.(smudge|process|clean)$|^core\.sparsecheckout$/i.test(
                name,
              ),
            )
        )
          conflict(
            'Custom checkout filters and sparse checkouts require manual integration.',
          )
        for (const path of paths) {
          const before = await inspectTarget(git, root, current, path)
          const attrs = await git([
            'check-attr',
            '-z',
            'filter',
            'ident',
            'text',
            'eol',
            'working-tree-encoding',
            '--',
            path,
          ])
          if (
            attrs
              .split('\0')
              .some(
                (field, i) =>
                  i % 3 === 2 && field !== 'unspecified' && field !== 'unset',
              )
          )
            conflict(`Checkout transformations are unsupported for ${path}`)
          if (before) {
            // Restoring a draft can leave the old index stat cache stale.
            // Refresh metadata only, then recheck the bytes and index entry.
            await git(['add', '--refresh', '--', path])
            await inspectTarget(git, root, current, path)
          }
        }
      }
      for (const [i, before] of snapshots.slice(0, -1).entries()) {
        const after = snapshots[i + 1]
        if (!after) conflict('Missing prepared work prefix.')
        verify(i, before, after)
      }
    }
    if (local) checkGitState(await git(['rev-parse', '--absolute-git-dir']))
    await publish(
      root,
      git,
      branch,
      local,
      current,
      next,
      check,
      prepare,
      undefined,
      secondParent,
    )
    return next
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

// Startup reconciliation is intentionally synchronous. Never check out files,
// refresh the index or repair a partial checkout while determining the outcome.
export function recoverPublication(
  root: string,
  branch: string,
  base: string,
  next: string,
  secondParent?: string,
  linear?: string[],
): 'published' | 'aborted' | 'conflict' {
  try {
    if (
      !commitId.test(base) ||
      !commitId.test(next) ||
      base.length !== next.length ||
      base === next ||
      typeof branch !== 'string' ||
      !branch
    )
      return 'conflict'
    const cwd = realpathSync(root)
    const marker = lstatSync(join(cwd, '.git'))
    if (!marker.isDirectory() && !marker.isFile()) return 'conflict'
    const git = (...args: string[]) => readGit(cwd, ...args)
    const ref = `refs/heads/${branch}`
    if (git('rev-parse', '--show-prefix', '--is-inside-work-tree') !== '\ntrue')
      return 'conflict'
    if (
      secondParent !== undefined &&
      (!commitId.test(secondParent) ||
        secondParent.length !== base.length ||
        secondParent === base ||
        secondParent === next)
    )
      return 'conflict'
    for (const oid of [base, next, ...(secondParent ? [secondParent] : [])]) {
      if (git('rev-parse', '--verify', `${oid}^{commit}`) !== oid)
        return 'conflict'
    }
    const parents = secondParent ? `${base} ${secondParent}` : base
    const expected = linear
      ? !secondParent &&
        linear.at(-1) === next &&
        git('rev-list', '--first-parent', '--reverse', next, `^${base}`) ===
          linear.join('\n') &&
        linear.every(
          (oid, i) =>
            git('rev-list', '--parents', '--no-walk', oid) ===
            `${oid} ${linear[i - 1] ?? base}`,
        )
      : git('rev-list', '--parents', '--no-walk', next) === `${next} ${parents}`
    if (!expected) return 'conflict'
    const paths = git(
      'diff-tree',
      '--no-renames',
      '--no-commit-id',
      '--name-only',
      '-z',
      '-r',
      base,
      next,
    )
      .split('\0')
      .filter(Boolean)
    if (!paths.length && !secondParent && !linear) return 'conflict'
    const changes = paths.map((path) => {
      validate(path, null)
      const at = (oid: string) =>
        treeEntry(git('ls-tree', '-z', oid, '--', path), path)
      return { path, before: at(base), after: at(next) }
    })
    const head = targetHead(cwd, branch)
    if (head !== base) {
      git('merge-base', '--is-ancestor', next, head)
      return 'published'
    }
    // A ref-only publication never stages files in the unrelated checkout.
    if (!checkedOut(cwd, branch))
      return targetHead(cwd, branch) === base ? 'aborted' : 'conflict'
    const admin = git('rev-parse', '--absolute-git-dir')
    if (readFileSync(join(admin, 'HEAD'), 'utf8').trimEnd() !== `ref: ${ref}`)
      return 'conflict'
    checkGitState(admin)
    let atBase = true
    let atNext = true
    for (const { path, before, after } of changes) {
      const index = git('ls-files', '-svz', '--', path)
      const local = file(cwd, path)
      const oid =
        local &&
        createHash(base.length === 40 ? 'sha1' : 'sha256')
          .update(`blob ${local.bytes.length}\0`)
          .update(local.bytes)
          .digest('hex')
      function matches(entry: ReturnType<typeof treeEntry>) {
        if (!entry) return !index && !local
        return (
          entry.mode === local?.mode &&
          entry.oid === oid &&
          index === `H ${entry.mode} ${entry.oid} 0\t${path}\0`
        )
      }
      atBase &&= matches(before)
      atNext &&= matches(after)
      if (!atBase && !atNext) return 'conflict'
    }
    if (
      !checkedOut(cwd, branch) ||
      git('symbolic-ref', 'HEAD') !== ref ||
      git('rev-parse', 'HEAD') !== base
    )
      return 'conflict'
    if (atBase) return 'aborted'
    if (!atNext) return 'conflict'
    git('update-ref', '--no-deref', ref, next, base)
    return 'published'
  } catch {
    return 'conflict'
  }
}
