import { execFile, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { lstat, mkdir, readFile, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import { ApiError } from '../../api/error'
import type { StepRun } from '../../api/execution'
import { matchesGenerated } from './generated'

const run = promisify(execFile)
const pending = new Map<string, { commit: string; result: Promise<string> }>()

function conflict(message: string): never {
  throw new ApiError('CONFLICT', message)
}

function gitEnvironment() {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)),
  )
  return {
    ...env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: '',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ATTR_NOSYSTEM: '1',
  }
}

const flags = [
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.sparseCheckout=false',
  '-c',
  'submodule.recurse=false',
  '-c',
  'maintenance.auto=false',
  '-c',
  'gc.auto=0',
]

async function git(cwd: string, ...args: string[]) {
  const { stdout } = await run('git', [...flags, ...args], {
    cwd,
    env: gitEnvironment(),
  })
  return stdout.replace(/\r?\n$/, '')
}

async function entry(path: string) {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })
}

async function directory(path: string, create = false) {
  if (create)
    await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error
    })
  if (!(await entry(path))?.isDirectory())
    conflict(`Expected a local worktree directory: ${path}`)
  return path
}

async function commonDirectory(root: string) {
  return realpath(
    resolve(root, await git(root, 'rev-parse', '--git-common-dir')),
  )
}

async function verifyRegistration(
  checkout: string,
  common: string,
  commit: string,
) {
  const marker = join(checkout, '.git')
  if (!(await entry(marker))?.isFile())
    conflict('The worktree path is already occupied.')
  const admin = await realpath(
    await git(checkout, 'rev-parse', '--absolute-git-dir'),
  )
  if (
    relative(join(common, 'worktrees'), dirname(admin)) ||
    relative(common, await commonDirectory(checkout))
  )
    conflict('Worktree belongs to another repository.')
  const backlink = join(admin, 'gitdir')
  if (!(await entry(backlink))?.isFile())
    conflict('Missing Git worktree registration.')
  const registered = (await readFile(backlink, 'utf8')).replace(/\r?\n$/, '')
  if (relative(marker, resolve(admin, registered)))
    conflict('Worktree registration points to a different path.')
  // Reading HEAD directly distinguishes detached HEAD from a branch at the same commit.
  const head = join(admin, 'HEAD')
  if (
    !(await entry(head))?.isFile() ||
    (await readFile(head, 'utf8')).trim() !== commit
  )
    conflict('Expected a detached worktree at the requested commit.')
  return admin
}

// Resolve conditional includes in the new worktree before materializing files.
// Override local clean/smudge and long-running filter commands for this Git call only.
export function filterOverrides(config: string) {
  const overrides: string[] = []
  for (const key of new Set(config.split('\0'))) {
    if (/^filter\..*\.(clean|smudge|process|required)$/is.test(key)) {
      if (key.includes('=') || /[\r\n]/.test(key))
        conflict('Cannot safely override this Git filter name.')
      overrides.push('-c', `${key}=${/\.required$/i.test(key) ? 'false' : ''}`)
    }
  }
  return overrides
}

async function checkoutFiles(checkout: string, admin: string, commit: string) {
  const config = await git(
    checkout,
    'config',
    '--null',
    '--name-only',
    '--list',
  )
  await git(
    checkout,
    ...filterOverrides(config),
    '--git-dir',
    admin,
    '--work-tree',
    checkout,
    'read-tree',
    '-m',
    '-u',
    commit,
  )
}

async function prepare(root: string, checkout: string, commit: string) {
  const marker = await entry(join(root, '.git'))
  if (!marker?.isDirectory() && !marker?.isFile())
    conflict('The project must be a Git working tree.')
  const location = await git(
    root,
    'rev-parse',
    '--show-prefix',
    '--is-inside-work-tree',
  )
  if (!/^\r?\ntrue$/.test(location))
    conflict('The project must be rooted at a Git working tree.')
  const common = await commonDirectory(root)
  const registrations = join(common, 'worktrees')
  if (await entry(registrations)) await directory(registrations)
  const actual = await git(
    root,
    'rev-parse',
    '--verify',
    `${commit}^{commit}`,
  ).catch(() => null)
  if (actual !== commit)
    throw new ApiError('NOT_FOUND', 'The requested Git commit is unavailable.')

  const project = await directory(join(root, '.q3studio'))
  const state = await directory(join(project, 'state'), true)
  await directory(join(state, 'worktrees'), true)
  const creating = !(await entry(checkout))
  if (creating) {
    // Never force, reset or prune. A failed materialization remains available for recovery.
    await git(
      root,
      'worktree',
      'add',
      '--detach',
      '--no-checkout',
      '--',
      checkout,
      commit,
    )
  }
  await directory(checkout)
  const admin = await verifyRegistration(checkout, common, commit)
  const index = join(admin, 'index')
  if (creating) {
    if (await entry(index)) conflict('Unexpected index in a new worktree.')
    await checkoutFiles(checkout, admin, commit)
  }
  if (!(await entry(index))?.isFile())
    conflict('Worktree checkout is incomplete. Inspect it before retrying.')
  return checkout
}

function validateWorktree(root: string, workId: string, commit: string) {
  if (
    typeof root !== 'string' ||
    !root ||
    root.includes('\0') ||
    typeof workId !== 'string' ||
    !/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(workId) ||
    workId.endsWith('.') ||
    typeof commit !== 'string' ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(commit)
  )
    throw new ApiError(
      'VALIDATION_ERROR',
      'Expected a safe work ID and full Git commit hash.',
    )
}

// Read-only check for a returned model tool call. Unlike preparation, this
// never creates a checkout or modifies its registration, index or HEAD.
export async function worktreeIsCurrent(
  root: string,
  { workId, worktree, revision }: StepRun,
): Promise<boolean> {
  try {
    validateWorktree(root, workId, revision)
    const project = await realpath(root)
    const expected = join(project, '.q3studio', 'state', 'worktrees', workId)
    if (
      worktree !== expected ||
      relative(expected, await realpath(expected)) ||
      pending.has(expected)
    )
      return false
    await directory(expected)
    const admin = await verifyRegistration(
      expected,
      await commonDirectory(project),
      revision.toLowerCase(),
    )
    return (await entry(join(admin, 'index')))?.isFile() === true
  } catch {
    return false
  }
}

export async function prepareWorktree(
  root: string,
  workId: string,
  commit: string,
): Promise<string> {
  validateWorktree(root, workId, commit)
  try {
    const project = await realpath(root)
    const checkout = join(project, '.q3studio', 'state', 'worktrees', workId)
    const sha = commit.toLowerCase()
    const active = pending.get(checkout)
    if (active) {
      if (active.commit !== sha)
        conflict('A different revision is being prepared for this work ID.')
      return await active.result
    }
    const result = prepare(project, checkout, sha)
    pending.set(checkout, { commit: sha, result })
    try {
      return await result
    } finally {
      pending.delete(checkout)
    }
  } catch (error) {
    if (error instanceof ApiError) throw error
    throw new ApiError(
      'UNAVAILABLE',
      'Cannot prepare the Git worktree. Inspect the repository and worktree registration.',
    )
  }
}

const inProgress = [
  'MERGE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'BISECT_START',
  'rebase-merge',
  'rebase-apply',
  'sequencer',
  'index.lock',
  'HEAD.lock',
]

// A work can retain its original detached HEAD or advance locally on acceptance.
// Only published outputs and identified tool files may be dirty.
export async function removeMergedWorktree(
  root: string,
  work: StepRun,
  branch: string,
  commits: readonly string[],
  outputs: ReadonlyMap<string, string | null>,
  beforeRemove: () => void,
  generated?: Record<string, string>,
  acceptedHead?: string,
) {
  validateWorktree(root, work.workId, work.revision)
  const checkoutHead = acceptedHead ?? work.revision
  const project = await realpath(root)
  const checkout = join(project, '.q3studio', 'state', 'worktrees', work.workId)
  if (work.worktree !== checkout || pending.has(checkout) || !commits.length)
    conflict('Managed worktree identity changed.')
  if (
    (
      await git(project, 'rev-parse', '--show-prefix', '--is-inside-work-tree')
    ).replace(/\r/g, '') !== '\ntrue'
  )
    conflict('Expected a project Git root.')
  const common = await commonDirectory(project)
  const target = `refs/heads/${branch}`
  await git(project, 'check-ref-format', target)
  if (acceptedHead) {
    validateWorktree(project, work.workId, checkoutHead)
    if (!commits.includes(checkoutHead))
      conflict('Managed worktree HEAD is not a published work commit.')
    await git(
      project,
      'merge-base',
      '--is-ancestor',
      work.revision,
      checkoutHead,
    )
    await git(project, 'merge-base', '--is-ancestor', checkoutHead, target)
  }
  for (const commit of new Set(commits)) {
    validateWorktree(project, work.workId, commit)
    if (acceptedHead)
      await git(project, 'merge-base', '--is-ancestor', commit, checkoutHead)
    else
      await git(project, 'merge-base', '--is-ancestor', work.revision, commit)
    await git(project, 'merge-base', '--is-ancestor', commit, target)
  }
  const parent = dirname(checkout)
  if (relative(parent, await realpath(parent)))
    conflict('Managed worktree directory was redirected.')
  if (!(await entry(checkout))) {
    // Crash after Git removed the checkout but before the execution was saved.
    // Older Git has no -z for worktree list. Do not guess at C-quoted
    // names, non-canonical paths or ambiguous record boundaries.
    const list = await git(
      project,
      '-c',
      'core.quotePath=false',
      'worktree',
      'list',
      '--porcelain',
    )
    for (const block of list
      .replaceAll('\r\n', '\n')
      .replace(/\n$/, '')
      .split('\n\n')) {
      const [header, head, ...fields] = block.split('\n')
      const path = header?.startsWith('worktree ') ? header.slice(9) : ''
      if (
        !isAbsolute(path) ||
        /[\p{Cc}\uFFFD"\\]/u.test(path) ||
        resolve(path).replaceAll('\\', '/') !== path ||
        (head !== 'bare' &&
          !/^HEAD (?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head ?? '')) ||
        fields.some(
          (line) =>
            !/^(?:branch refs\/heads\/.+|detached|(?:prunable|locked)(?: .*)?)$/.test(
              line,
            ),
        )
      )
        conflict('Cannot safely identify registered Git worktrees.')
      if (!relative(checkout, path))
        conflict('Missing checkout still has a Git registration.')
    }
    beforeRemove()
    return
  }
  await directory(checkout)
  const admin = await verifyRegistration(checkout, common, checkoutHead)
  const overrides = filterOverrides(
    await git(checkout, 'config', '--null', '--name-only', '--list'),
  )
  const env = gitEnvironment()
  const local = (...args: string[]) =>
    execFileSync('git', [...flags, ...overrides, ...args], {
      cwd: checkout,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).replace(/\r?\n$/, '')

  // Keep the final ownership, index and content checks together with removal.
  if (
    pending.has(checkout) ||
    relative(checkout, realpathSync(checkout)) ||
    relative(admin, realpathSync(admin)) ||
    !lstatSync(join(checkout, '.git')).isFile() ||
    !lstatSync(join(admin, 'index')).isFile() ||
    relative(admin, local('rev-parse', '--absolute-git-dir')) ||
    relative(checkout, local('rev-parse', '--show-toplevel')) ||
    relative(
      join(checkout, '.git'),
      resolve(admin, readFileSync(join(admin, 'gitdir'), 'utf8').trimEnd()),
    ) ||
    readFileSync(join(admin, 'HEAD'), 'utf8').trim() !== checkoutHead ||
    [...inProgress, 'locked'].some((name) => existsSync(join(admin, name)))
  )
    conflict('Managed worktree registration or Git state changed.')
  if (
    local('ls-files', '--stage', '-v', '-z')
      .split('\0')
      .some((line) => line && !/^H (?:100644|100755|120000) /.test(line))
  )
    conflict('Worktree index may hide local edits.')
  local('diff-index', '--cached', '--quiet', checkoutHead, '--')
  beforeRemove()
  const changes = local(
    '-c',
    'core.fileMode=true',
    'status',
    '--porcelain=v1',
    '-z',
    '--no-renames',
    '--ignored',
    '--untracked-files=all',
    '--ignore-submodules=none',
  )
  for (const row of changes.split('\0')) {
    if (!row) continue
    const path = row.slice(3)
    if (path.includes('\uFFFD'))
      conflict('Ambiguous file name in the managed worktree.')
    const expected = outputs.get(path)
    if (
      (row.startsWith('?? ') || row.startsWith('!! ')) &&
      !outputs.has(path) &&
      generated &&
      matchesGenerated(checkout, path, generated)
    )
      continue
    if (row.startsWith(' D ') && expected === null) continue
    if (![' M ', '?? ', '!! '].includes(row.slice(0, 3)) || !expected)
      conflict('Worktree contains changes outside the merged outputs.')
    const file = join(checkout, path)
    const stat = lstatSync(file)
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      relative(file, realpathSync(file)) ||
      createHash('sha256').update(readFileSync(file)).digest('hex') !== expected
    )
      conflict('A merged output was edited locally.')
  }
  // Git refuses the reviewed output delta without --force. Never force a
  // locked registration or remove a path outside Git's worktree registry.
  execFileSync(
    'git',
    [
      ...flags,
      ...overrides,
      'worktree',
      'remove',
      ...(changes ? ['--force'] : []),
      '--',
      checkout,
    ],
    {
      cwd: project,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
}

export async function prepareTicketRevision(
  root: string,
  workId: string,
  head: string,
  commit: string,
): Promise<{ apply: () => void; rollback: () => void }> {
  validateWorktree(root, workId, head)
  validateWorktree(root, workId, commit)
  const original = head.toLowerCase()
  const prior = commit.toLowerCase()
  if (original === prior || original.length !== prior.length)
    conflict('Select a prior commit from this worktree history.')

  try {
    const project = await realpath(root)
    const checkout = join(project, '.q3studio', 'state', 'worktrees', workId)
    if ((await git(project, 'rev-parse', '--show-prefix')) !== '')
      conflict('Expected the project Git root.')
    const common = await commonDirectory(project)
    const admin = await verifyRegistration(checkout, common, original)
    const env = gitEnvironment()
    const runGit = (...args: string[]) =>
      execFileSync('git', [...flags, ...args], {
        cwd: checkout,
        env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).replace(/\r?\n$/, '')

    function check(expected: string) {
      for (const path of [checkout, admin]) {
        if (
          relative(path, realpathSync(path)) ||
          !lstatSync(path).isDirectory()
        )
          conflict('The managed worktree path changed.')
      }
      const read = (path: string) => {
        if (!lstatSync(path).isFile())
          conflict('Invalid worktree registration.')
        return readFileSync(path, 'utf8').replace(/\r?\n$/, '')
      }
      const marker = join(checkout, '.git')
      const [gitDir, shared, top, oid] = runGit(
        'rev-parse',
        '--absolute-git-dir',
        '--git-common-dir',
        '--show-toplevel',
        '--verify',
        `${prior}^{commit}`,
      ).split(/\r?\n/)
      if (
        !lstatSync(marker).isFile() ||
        !lstatSync(join(admin, 'index')).isFile() ||
        relative(marker, resolve(admin, read(join(admin, 'gitdir')))) ||
        read(join(admin, 'HEAD')) !== expected ||
        !gitDir ||
        relative(admin, gitDir) ||
        !shared ||
        relative(common, realpathSync(resolve(checkout, shared))) ||
        !top ||
        relative(checkout, top) ||
        oid !== prior
      )
        conflict('The detached worktree or selected revision changed.')
      if (inProgress.some((name) => existsSync(join(admin, name))))
        conflict(
          'Finish the pending Git operation before selecting a revision.',
        )
      runGit('merge-base', '--is-ancestor', prior, original)
      const overrides = filterOverrides(
        runGit('config', '--null', '--name-only', '--list'),
      )
      // Skip-worktree and assume-unchanged entries can hide local edits from status.
      if (
        runGit('ls-files', '-v', '-z')
          .split('\0')
          .some((line) => line && !line.startsWith('H ')) ||
        runGit(
          ...overrides,
          'status',
          '--porcelain=v1',
          '--ignored',
          '--untracked-files=all',
          '--ignore-submodules=none',
        )
      )
        conflict(
          'Preserve pending worktree changes before selecting a revision.',
        )
      return overrides
    }

    check(original)
    let applied = false
    function move(from: string, to: string) {
      try {
        const overrides = check(from)
        if (from === original) {
          // Detached commits may have no other durable reference.
          runGit(
            'update-ref',
            '--no-deref',
            `refs/q3studio/tickets/${original}`,
            original,
          )
        }
        runGit(
          ...overrides,
          'checkout',
          '--detach',
          '--no-overwrite-ignore',
          to,
        )
        applied = to === prior
      } catch (error) {
        if (error instanceof ApiError) throw error
        conflict('Cannot safely switch the ticket worktree revision.')
      }
    }
    return {
      apply: () => move(original, prior),
      rollback() {
        if (applied) move(prior, original)
      },
    }
  } catch (error) {
    if (error instanceof ApiError) throw error
    conflict('Expected a managed worktree and a local prior commit.')
  }
}
