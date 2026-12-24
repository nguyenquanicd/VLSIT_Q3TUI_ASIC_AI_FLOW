import { afterEach, beforeEach, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { StepRun } from '../../src/api/execution'
import type { ExecutionRecord } from '../../src/server/persistence/execution-store'
import { ProjectState } from '../../src/server/persistence/project-state'
import {
  acceptChanges,
  recoverPublication,
  targetHead,
} from '../../src/server/workspace/acceptance'
import { prepareWorktree } from '../../src/server/workspace/worktrees'

const linux = test.skipIf(process.platform !== 'linux')
let root: string
let run: StepRun
let record: ExecutionRecord
function git(...args: string[]) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)),
  )
  return execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    env: { ...env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  }).trim()
}
function fixtureRevision() {
  const tree = git('write-tree')
  const oid = git('commit-tree', tree, '-m', 'test(workflow): prepare fixture')
  git('update-ref', 'refs/heads/main', oid)
  return oid
}
function digest(value: string | Buffer) {
  return createHash('sha256').update(value).digest('hex')
}
function output(path: string, content: string | Buffer, work = run) {
  writeFileSync(join(work.worktree, path), content)
  return new Map([[path, digest(content)]])
}
const noop = () => {}

const removed = 'nested-old/removed'
function deletion(work = run) {
  rmSync(join(work.worktree, 'nested-old'), { recursive: true })
  return new Map<string, string | null>([[removed, null]])
}

linux(
  'prepares a deletion under lock after verification and preserves a parallel addition',
  async () => {
    const second = {
      ...run,
      id: 'second',
      workId: 'parallel',
      worktree: await prepareWorktree(root, 'parallel', run.revision),
    }
    const calls: string[] = []
    let prepared = ''
    const [a, b] = await Promise.all([
      acceptChanges(root, second, record, output('added', 'new', second), noop),
      acceptChanges(
        root,
        run,
        record,
        deletion(),
        () => calls.push('verify'),
        (base, next) => {
          calls.push('prepare')
          prepared = next
          expect(existsSync(join(root, '.git/refs/heads/main.lock'))).toBe(true)
          expect(git('rev-parse', 'HEAD')).toBe(base)
          expect(git('rev-parse', `${next}^`)).toBe(base)
          expect(readFileSync(join(root, removed), 'utf8')).toBe('delete me')
        },
      ),
    ])
    expect(calls).toEqual(['verify', 'prepare'])
    expect(b).toBe(prepared)
    expect(git('rev-parse', `${b}^`)).toBe(a)
    expect(git('show', 'HEAD:added')).toBe('new')
    expect(existsSync(join(root, removed))).toBe(false)
    expect(git('ls-files', '--', removed)).toBe('')
  },
  30000,
)

linux(
  'rejects implicit, untracked, reappearing and concurrently changed deletions',
  async () => {
    let prepared = 0
    const remove = (path: string, verify = noop) =>
      acceptChanges(root, run, record, new Map([[path, null]]), verify, () => {
        prepared++
      })
    await expect(remove('result')).rejects.toMatchObject({ code: 'CONFLICT' })
    await expect(remove('never-tracked')).rejects.toMatchObject({
      code: 'CONFLICT',
    })
    rmSync(join(run.worktree, 'result'))
    await expect(
      remove('result', () => {
        output('result', 'reappeared')
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
    rmSync(join(run.worktree, 'result'))
    writeFileSync(join(root, 'result'), 'local edit')
    await expect(remove('result')).rejects.toMatchObject({ code: 'CONFLICT' })
    git('add', 'result')
    const advanced = git(
      'commit-tree',
      git('write-tree'),
      '-p',
      run.revision,
      '-m',
      'test(workflow): advance result',
    )
    git('update-ref', 'refs/heads/main', advanced, run.revision)
    await expect(remove('result')).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(prepared).toBe(0)
    expect(git('show', 'HEAD:result')).toBe('local edit')
  },
  30000,
)

linux('does not checkpoint a no-op or failed verification', async () => {
  let prepared = 0
  const prepare = () => {
    prepared++
  }
  await acceptChanges(
    root,
    run,
    record,
    output('result', 'initial'),
    noop,
    prepare,
  )
  await expect(
    acceptChanges(
      root,
      run,
      record,
      output('result', 'next'),
      () => {
        throw new Error('stale')
      },
      prepare,
    ),
  ).rejects.toThrow('stale')
  expect(prepared).toBe(0)
  expect(git('rev-parse', 'HEAD')).toBe(run.revision)
})

async function interrupted() {
  const files = deletion()
  for (const [path, value] of [
    ['result', 'changed'],
    ['added', 'new'],
  ] as const)
    files.set(path, output(path, value).get(path) ?? null)
  let next = ''
  await expect(
    acceptChanges(root, run, record, files, noop, (_base, commit) => {
      next = commit
      throw new Error('stop before checkout')
    }),
  ).rejects.toThrow('stop before checkout')
  expect(next).not.toBe('')
  expect(git('rev-parse', 'HEAD')).toBe(run.revision)
  return next
}
function recover(next: string) {
  return recoverPublication(root, 'main', run.revision, next)
}

linux(
  'reconciles prepared, checked out, published and subsequently advanced snapshots',
  async () => {
    const next = await interrupted()
    writeFileSync(join(root, 'other'), 'unrelated staging')
    git('add', 'other')
    writeFileSync(join(root, 'other'), 'unrelated edit')
    expect(recover(next)).toBe('aborted')
    git('read-tree', '-m', '-u', run.revision, next)
    const hooks = join(root, 'hooks')
    mkdirSync(hooks)
    writeFileSync(
      join(hooks, 'reference-transaction'),
      '#!/bin/sh\ntouch hook-ran\nexit 1\n',
      { mode: 0o755 },
    )
    git('config', 'core.hooksPath', hooks)
    expect(recover(next)).toBe('published')
    expect(existsSync(join(root, 'hook-ran'))).toBe(false)
    git('config', '--unset', 'core.hooksPath')
    expect(git('rev-parse', 'HEAD')).toBe(next)
    expect(git('show', ':other')).toBe('unrelated staging')
    expect(readFileSync(join(root, 'other'), 'utf8')).toBe('unrelated edit')
    writeFileSync(join(root, 'result'), 'post-publication edit')
    expect(recover(next)).toBe('published')
    const advanced = git(
      'commit-tree',
      git('write-tree'),
      '-p',
      next,
      '-m',
      'test(workflow): advance target',
    )
    git('update-ref', 'refs/heads/main', advanced, next)
    expect(recover(next)).toBe('published')
    expect(git('rev-parse', 'HEAD')).toBe(advanced)
    expect(readFileSync(join(root, 'result'), 'utf8')).toBe(
      'post-publication edit',
    )
  },
  30000,
)

linux(
  'recovery leaves mixed snapshots, changed bytes, links and competing locks untouched',
  async () => {
    const next = await interrupted()
    git('read-tree', next)
    expect(recover(next)).toBe('conflict')
    writeFileSync(join(root, 'result'), 'changed')
    writeFileSync(join(root, 'added'), 'new')
    expect(recover(next)).toBe('conflict')
    rmSync(join(root, removed))
    symlinkSync(join(root, 'result'), join(root, removed))
    expect(recover(next)).toBe('conflict')
    rmSync(join(root, removed))
    writeFileSync(join(root, 'result'), 'changed again')
    expect(recover(next)).toBe('conflict')
    expect(readFileSync(join(root, 'result'), 'utf8')).toBe('changed again')
    writeFileSync(join(root, 'result'), 'changed')
    writeFileSync(join(root, '.git/refs/heads/main.lock'), 'busy')
    expect(recover(next)).toBe('conflict')
    expect(git('rev-parse', 'HEAD')).toBe(run.revision)
    expect(git('show', ':result')).toBe('changed')
  },
  30000,
)

linux(
  'recovery requires exact commits, a direct parent and the recorded branch',
  async () => {
    const next = await interrupted()
    expect(recover('HEAD')).toBe('conflict')
    expect(recover(next.slice(0, 12))).toBe('conflict')
    expect(recover(run.revision)).toBe('conflict')
    expect(recoverPublication(root, 'other', run.revision, next)).toBe(
      'conflict',
    )
    const orphan = git(
      'commit-tree',
      git('rev-parse', `${next}^{tree}`),
      '-m',
      'test(workflow): unrelated history',
    )
    expect(recover(orphan)).toBe('conflict')
    git('update-ref', 'refs/heads/main', orphan, run.revision)
    expect(recover(next)).toBe('conflict')
    expect(git('rev-parse', 'HEAD')).toBe(orphan)
  },
  30000,
)

linux('preserves a competing branch lock and the original target', async () => {
  const lock = join(root, '.git', 'refs', 'heads', 'main.lock')
  writeFileSync(lock, 'other writer')
  await expect(
    acceptChanges(root, run, record, output('result', 'candidate'), noop),
  ).rejects.toMatchObject({ code: 'CONFLICT' })
  expect(readFileSync(lock, 'utf8')).toBe('other writer')
  expect(readFileSync(join(root, 'result'), 'utf8')).toBe('initial')
  expect(git('rev-parse', 'HEAD')).toBe(run.revision)
})

linux(
  'preserves local files created during the final evidence check',
  async () => {
    const files = output('new', 'approved')
    await expect(
      acceptChanges(root, run, record, files, () => {
        writeFileSync(join(root, 'new'), 'local')
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(readFileSync(join(root, 'new'), 'utf8')).toBe('local')
    expect(git('rev-parse', 'HEAD')).toBe(run.revision)
  },
)
beforeEach(async () => {
  if (process.platform !== 'linux') return
  root = realpathSync(mkdtempSync(join(tmpdir(), 'q3 acceptance-')))
  mkdirSync(join(root, '.q3studio'))
  git('init', '-q', '-b', 'main')
  git('config', 'user.name', 'Fixture')
  git('config', 'user.email', 'fixture@example.invalid')
  for (const name of ['result', 'other'])
    writeFileSync(join(root, name), 'initial')
  mkdirSync(join(root, 'nested-old'))
  writeFileSync(join(root, 'nested-old/removed'), 'delete me')
  git('add', 'result', 'other', 'nested-old/removed')
  const commit = fixtureRevision()
  run = {
    id: 'step-run',
    executionId: 'execution',
    workId: 'work',
    worktree: await prepareWorktree(root, 'work', commit),
    revision: commit,
    stepId: 'stage.step',
    status: 'running',
    freshness: 'missing',
    startedAt: new Date().toISOString(),
    finishedAt: null,
  }
  record = {
    target: { branch: 'main', commit },
    state: { execution: { id: 'execution' } },
    runs: [run],
  } as ExecutionRecord
})
afterEach(() => {
  if (process.platform === 'linux')
    rmSync(root, { recursive: true, force: true })
})

linux(
  'retains fork ancestry across target advance and exact journal recovery',
  async () => {
    const files = output('result', 'approved bytes')
    let staged = ''
    const revision = await acceptChanges(
      root,
      run,
      record,
      files,
      noop,
      undefined,
      {
        stage(base, candidate) {
          expect(base).toBe(run.revision)
          staged = candidate
        },
      },
    )
    expect(staged).toBe(revision)
    expect(git('rev-parse', 'HEAD')).toBe(run.revision)
    expect(git('rev-parse', `refs/q3studio/comparisons/${revision}`)).toBe(
      revision,
    )
    expect(readFileSync(join(root, 'result'), 'utf8')).toBe('initial')

    writeFileSync(join(root, 'other'), 'independent')
    git('add', 'other')
    git('commit', '-qm', 'advance')
    const target = git('rev-parse', 'HEAD')
    writeFileSync(join(root, 'result'), 'uncommitted')
    const publish = (prepare?: Parameters<typeof acceptChanges>[5]) =>
      acceptChanges(root, run, record, files, noop, prepare, {
        retained: { base: run.revision, revision },
      })
    let prepared = false
    await expect(
      publish(() => {
        prepared = true
      }),
    ).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'Local edits overlap output: result',
    })
    expect(prepared).toBe(false)
    expect(git('rev-parse', 'HEAD')).toBe(target)
    expect(readFileSync(join(root, 'result'), 'utf8')).toBe('uncommitted')
    git('restore', '--worktree', '--', 'result')
    git('add', '--refresh', '--', 'result')
    expect(git('show', ':result')).toBe('initial')
    expect(readFileSync(join(root, 'result'), 'utf8')).toBe('initial')

    const state = ProjectState.open(root)
    let merged: string
    try {
      merged = await publish((base, next, secondParent) => {
        expect(base).toBe(target)
        expect(secondParent).toBe(revision)
        state.integration.begin({
          ref: { stepRunId: run.id, revision: 'reviewed' },
          executionId: run.executionId,
          branch: 'main',
          base,
          next,
          secondParent,
        })
      })
    } finally {
      state.close()
    }
    const reopened = ProjectState.open(root)
    try {
      const intent = reopened.integration.pending()
      if (!intent) throw Error('Missing publication intent after reopen.')
      expect(intent.next).toBe(merged)
      expect(intent.secondParent).toBe(revision)
      const recover = (secondParent?: string) =>
        recoverPublication(
          root,
          intent.branch,
          intent.base,
          intent.next,
          secondParent,
        )
      expect(recover()).toBe('conflict')
      expect(recover(run.revision)).toBe('conflict')
      expect(recover('0'.repeat(revision.length))).toBe('conflict')
      expect(recover(intent.secondParent)).toBe('published')
      expect(recover(intent.secondParent)).toBe('published')
      expect(git('rev-list', '--parents', '--no-walk', 'HEAD')).toBe(
        `${merged} ${target} ${revision}`,
      )
      expect(readFileSync(join(root, 'other'), 'utf8')).toBe('independent')
      expect(readFileSync(join(root, 'result'), 'utf8')).toBe('approved bytes')
    } finally {
      reopened.close()
    }
  },
)

linux(
  'integrates only verified bytes while preserving unrelated staging and worktree edits',
  async () => {
    writeFileSync(join(root, 'other'), 'staged')
    git('add', 'other')
    writeFileSync(join(root, 'other'), 'unstaged')
    writeFileSync(join(run.worktree, 'other'), 'not accepted')
    git('-C', run.worktree, 'add', 'other')
    const binary = Buffer.from([0, 13, 10, 255])
    mkdirSync(join(run.worktree, 'nested'))
    const files = new Map([
      ...output('result', 'accepted'),
      ...output('nested/output file', binary),
    ])
    let checks = 0
    const commit = await acceptChanges(root, run, record, files, () => {
      checks++
    })
    expect(checks).toBe(1)
    expect(git('rev-parse', 'HEAD')).toBe(commit)
    expect(git('rev-parse', 'HEAD^')).toBe(run.revision)
    expect(
      git('diff-tree', '--no-commit-id', '--name-only', '-r', commit),
    ).toBe('nested/output file\nresult')
    expect(git('show', 'HEAD:result')).toBe('accepted')
    expect(readFileSync(join(root, 'nested/output file'))).toEqual(binary)
    expect(git('show', 'HEAD:other')).toBe('initial')
    expect(git('show', ':other')).toBe('staged')
    expect(readFileSync(join(root, 'other'), 'utf8')).toBe('unstaged')
    expect(git('-C', run.worktree, 'show', ':other')).toBe('not accepted')
    expect(await acceptChanges(root, run, record, files, noop)).toBe(commit)
  },
  30000,
)

linux('unchanged outputs produce no empty commit', async () => {
  let checked = false
  expect(
    await acceptChanges(root, run, record, output('result', 'initial'), () => {
      checked = true
    }),
  ).toBe(run.revision)
  expect(checked).toBe(true)
  expect(git('rev-parse', 'HEAD')).toBe(run.revision)
})

linux(
  'verification failure and changed output evidence leave the target untouched',
  async () => {
    const files = output('result', 'approved')
    await expect(
      acceptChanges(root, run, record, files, () => {
        throw new Error('stale inputs')
      }),
    ).rejects.toThrow('stale inputs')
    expect(git('rev-parse', 'HEAD')).toBe(run.revision)
    await expect(
      acceptChanges(root, run, record, files, () => {
        output('result', 'changed')
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
    await expect(
      acceptChanges(root, run, record, files, noop),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(git('rev-parse', 'HEAD')).toBe(run.revision)
    expect(git('show', ':result')).toBe('initial')
    expect(readFileSync(join(root, 'result'), 'utf8')).toBe('initial')
  },
)

linux(
  'rejects local staged, unstaged and untracked conflicts without overwriting them',
  async () => {
    writeFileSync(join(root, 'result'), 'local')
    const files = output('result', 'approved')
    await expect(
      acceptChanges(root, run, record, files, noop),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
    git('add', 'result')
    writeFileSync(join(root, 'result'), 'initial')
    await expect(
      acceptChanges(root, run, record, files, noop),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
    writeFileSync(join(root, 'new'), 'mine')
    await expect(
      acceptChanges(root, run, record, output('new', 'theirs'), noop),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(readFileSync(join(root, 'new'), 'utf8')).toBe('mine')
    expect(git('show', ':result')).toBe('local')
    expect(git('rev-parse', 'HEAD')).toBe(run.revision)
  },
)

linux(
  'serializes independent results and rejects overlapping target advances',
  async () => {
    const second = {
      ...run,
      id: 'next',
      workId: 'second',
      worktree: await prepareWorktree(root, 'second', run.revision),
    }
    const [a, b] = await Promise.all([
      acceptChanges(root, run, record, output('result', 'one'), noop),
      acceptChanges(root, second, record, output('other', 'two', second), noop),
    ])
    expect(git('rev-parse', 'HEAD')).toBe(b)
    expect(git('rev-parse', 'HEAD^')).toBe(a)
    await expect(
      acceptChanges(
        root,
        second,
        record,
        output('result', 'conflict', second),
        noop,
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(git('show', 'HEAD:result')).toBe('one')
    expect(git('show', 'HEAD:other')).toBe('two')
  },
  30000,
)

linux(
  'rejects unsafe paths, links, missing targets and wrong worktrees',
  async () => {
    for (const path of [
      '../other',
      '/tmp/out',
      '.git/config',
      '.q3studio/state/file',
      'bad\0name',
    ]) {
      await expect(
        acceptChanges(root, run, record, new Map([[path, digest('x')]]), noop),
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
    }
    symlinkSync(join(root, 'result'), join(run.worktree, 'link'))
    await expect(
      acceptChanges(
        root,
        run,
        record,
        new Map([['link', digest('initial')]]),
        noop,
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
    const files = output('result', 'approved')
    await expect(
      acceptChanges(root, { ...run, worktree: root }, record, files, noop),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
    git('switch', '-q', '-c', 'other')
    await expect(
      acceptChanges(
        root,
        run,
        { ...record, target: { ...record.target, branch: 'missing' } },
        files,
        noop,
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(git('rev-parse', 'main')).toBe(run.revision)
  },
)

linux(
  'publishes to the recorded branch without touching the switched checkout or its index',
  async () => {
    git('switch', '-q', '-c', 'topic')
    writeFileSync(join(root, 'result'), 'topic staged')
    git('add', 'result')
    writeFileSync(join(root, 'result'), 'topic draft')
    writeFileSync(join(root, 'new'), 'topic untracked')
    const index = readFileSync(join(root, '.git/index'))
    const files = deletion()
    for (const [path, value] of [
      ['result', 'accepted'],
      ['new', 'created'],
    ] as const)
      files.set(path, output(path, value).get(path) ?? null)
    let directory = ''
    const next = await acceptChanges(
      root,
      run,
      record,
      files,
      (changed, head, snapshot) => {
        expect(changed).toEqual([])
        expect(head).toBe(run.revision)
        if (!snapshot) throw Error('Missing committed target snapshot')
        directory = snapshot
        expect(readFileSync(join(snapshot, 'result'), 'utf8')).toBe('initial')
        expect(existsSync(join(snapshot, 'new'))).toBe(false)
        expect(readFileSync(join(snapshot, removed), 'utf8')).toBe('delete me')
      },
      (base) => {
        expect(base).toBe(run.revision)
        expect(existsSync(join(root, '.git/refs/heads/main.lock'))).toBe(true)
      },
    )
    expect(existsSync(directory)).toBe(false)
    expect(targetHead(root, 'main')).toBe(next)
    expect(git('show', 'main:result')).toBe('accepted')
    expect(git('show', 'main:new')).toBe('created')
    expect(git('ls-tree', 'main', '--', removed)).toBe('')
    expect(git('symbolic-ref', 'HEAD')).toBe('refs/heads/topic')
    expect(git('rev-parse', 'HEAD')).toBe(run.revision)
    expect(readFileSync(join(root, '.git/index'))).toEqual(index)
    expect(git('show', ':result')).toBe('topic staged')
    expect(readFileSync(join(root, 'result'), 'utf8')).toBe('topic draft')
    expect(readFileSync(join(root, 'new'), 'utf8')).toBe('topic untracked')
    expect(readFileSync(join(root, removed), 'utf8')).toBe('delete me')
    expect(recover(next)).toBe('published')
  },
  30000,
)

linux(
  'verifies raw committed inputs after a target advance without hooks or filters',
  async () => {
    git('switch', '-q', '-c', 'topic')
    writeFileSync(join(root, 'other'), 'committed $Id$\n')
    writeFileSync(
      join(root, '.gitattributes'),
      'other filter=fixture ident eol=crlf\n',
    )
    git('add', 'other', '.gitattributes')
    const advanced = git(
      'commit-tree',
      git('write-tree'),
      '-p',
      run.revision,
      '-m',
      'test(workflow): advance input',
    )
    git('update-ref', 'refs/heads/main', advanced, run.revision)
    writeFileSync(join(root, 'other'), 'topic only')
    const marker = join(root, 'executed')
    const hooks = join(root, 'hooks')
    mkdirSync(hooks)
    writeFileSync(
      join(hooks, 'reference-transaction'),
      `#!/bin/sh\ntouch "${marker}"\nexit 1\n`,
      { mode: 0o755 },
    )
    git('config', 'core.hooksPath', hooks)
    git('config', 'filter.fixture.smudge', `touch "${marker}"; cat`)
    git('config', 'filter.fixture.required', 'true')
    const files = output('result', 'candidate')
    let directory = ''
    await expect(
      acceptChanges(root, run, record, files, (changed, head, snapshot) => {
        expect(head).toBe(advanced)
        expect(changed).toContain('other')
        if (!snapshot) throw Error('Missing target snapshot')
        directory = snapshot
        expect(readFileSync(join(snapshot, 'other'), 'utf8')).toBe(
          'committed $Id$\n',
        )
        throw Error('stale input')
      }),
    ).rejects.toThrow('stale input')
    expect(existsSync(directory)).toBe(false)
    expect(targetHead(root, 'main')).toBe(advanced)
    const next = await acceptChanges(root, run, record, files, noop)
    expect(git('rev-parse', `${next}^`)).toBe(advanced)
    expect(readFileSync(join(root, 'other'), 'utf8')).toBe('topic only')
    expect(existsSync(marker)).toBe(false)
  },
  30000,
)

linux(
  'recovery ignores the unrelated index and refuses a target checked out elsewhere',
  async () => {
    git('switch', '-q', '-c', 'topic')
    const next = await interrupted()
    git('read-tree', '-m', '-u', run.revision, next)
    expect(recover(next)).toBe('aborted')
    expect(targetHead(root, 'main')).toBe(run.revision)
    const other = join(root, 'other-checkout')
    git('worktree', 'add', '-q', other, 'main')
    expect(recover(next)).toBe('conflict')
    await expect(
      acceptChanges(root, run, record, output('result', 'update'), noop),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(targetHead(root, 'main')).toBe(run.revision)
    expect(readFileSync(join(other, 'result'), 'utf8')).toBe('initial')
    expect(git('show', ':result')).toBe('changed')
  },
  30000,
)

linux(
  'rejects ambiguous worktree paths in line-oriented Git listings',
  async () => {
    git('switch', '-q', '-c', 'topic')
    git(
      'worktree',
      'add',
      '--detach',
      '-q',
      join(root, 'ambiguous\tcheckout'),
      run.revision,
    )
    await expect(
      acceptChanges(root, run, record, output('result', 'candidate'), noop),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(targetHead(root, 'main')).toBe(run.revision)
    expect(readFileSync(join(root, 'result'), 'utf8')).toBe('initial')
  },
  30000,
)

linux(
  'refuses symbolic branch aliases and a target checkout appearing during verification',
  async () => {
    git('switch', '-q', '-c', 'topic')
    git('symbolic-ref', 'refs/heads/alias', 'refs/heads/main')
    for (const name of ['alias', 'main^', 'main\nstart', 'missing'])
      expect(() => targetHead(root, name)).toThrow()
    const other = join(root, 'another')
    git('worktree', 'add', '-q', '--detach', other, run.revision)
    await expect(
      acceptChanges(root, run, record, output('result', 'update'), () => {
        git('-C', other, 'symbolic-ref', 'HEAD', 'refs/heads/main')
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(targetHead(root, 'main')).toBe(run.revision)
    expect(git('symbolic-ref', 'HEAD')).toBe('refs/heads/topic')
  },
  30000,
)

linux('skips hooks and inherited Git settings', async () => {
  const hooks = join(root, 'hooks')
  mkdirSync(hooks)
  for (const name of [
    'pre-commit',
    'post-commit',
    'reference-transaction',
    'post-index-change',
    'post-checkout',
  ]) {
    writeFileSync(join(hooks, name), '#!/bin/sh\ntouch hook-ran\nexit 1\n', {
      mode: 0o755,
    })
  }
  git('config', 'core.hooksPath', hooks)
  const old = process.env.GIT_DIR
  try {
    process.env.GIT_DIR = join(root, 'missing')
    await acceptChanges(root, run, record, output('result', 'approved'), noop)
  } finally {
    if (old === undefined) delete process.env.GIT_DIR
    else process.env.GIT_DIR = old
  }
  expect(existsSync(join(root, 'hook-ran'))).toBe(false)
  expect(git('show', 'HEAD:result')).toBe('approved')
})
