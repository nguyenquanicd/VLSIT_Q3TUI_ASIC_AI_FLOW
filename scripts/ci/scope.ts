import { appendFileSync } from 'node:fs'

const fullBranches = ['refs/heads/dev/candidate', 'refs/heads/main']
const newBranch = '0'.repeat(40)
const sha = /^[0-9a-f]{40}$/

type Scope =
  | {
      mode: 'full'
      reason: 'event-policy' | 'unavailable-history' | 'version-tag'
    }
  | { mode: 'noop'; reason: 'identical-trees' }
  | {
      mode: 'scoped'
      reason: 'previous-tip' | 'new-branch-merge-base'
      base: string
    }
type Event = {
  name?: string
  ref?: string
  baseRef?: string
  before?: string
  verifiedTag?: string
}
type History = {
  hasCommit: (commit: string) => boolean
  mergeBase: (ref: string) => string | undefined
  compareTrees: (base: string) => 'same' | 'different' | 'unavailable'
}

function validCommit(commit: string | undefined): commit is string {
  return commit?.length === 40 && sha.test(commit) && commit !== newBranch
}

function compare(
  history: History,
  base: string,
  reason: Extract<Scope, { mode: 'scoped' }>['reason'],
): Scope {
  switch (history.compareTrees(base)) {
    case 'same':
      return { mode: 'noop', reason: 'identical-trees' }
    case 'different':
      return { mode: 'scoped', reason, base }
    case 'unavailable':
      return { mode: 'full', reason: 'unavailable-history' }
  }
}

export function selectScope(event: Event, history: History): Scope {
  if (event.name === 'push' && event.ref?.startsWith('refs/tags/')) {
    const version = event.ref.slice('refs/tags/'.length)
    if (
      /[^0-9.v]/.test(version) ||
      !/^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/.test(version) ||
      event.before !== newBranch ||
      !validCommit(event.verifiedTag)
    )
      throw new Error('Expected a new, verified stable version tag')
    return { mode: 'full', reason: 'version-tag' }
  }
  if (
    event.name === 'workflow_dispatch' ||
    (event.name === 'pull_request' &&
      fullBranches.includes(`refs/heads/${event.baseRef}`)) ||
    (event.name === 'push' && fullBranches.includes(event.ref ?? ''))
  )
    return { mode: 'full', reason: 'event-policy' }

  if (event.name !== 'push' || !event.ref?.startsWith('refs/heads/dev/'))
    throw new Error('Unsupported CI event or branch')

  // Compare both trees even if the old tip is not a parent after a force push.
  // A merge base on existing branches could miss changes removed by that push.
  if (validCommit(event.before) && history.hasCommit(event.before))
    return compare(history, event.before, 'previous-tip')

  if (event.before === newBranch) {
    for (const branch of ['dev/candidate', 'develop', 'main']) {
      const base = history.mergeBase(`refs/remotes/origin/${branch}`)
      if (validCommit(base) && history.hasCommit(base))
        return compare(history, base, 'new-branch-merge-base')
    }
  }
  return { mode: 'full', reason: 'unavailable-history' }
}

if (import.meta.main) {
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(['git', ...args], {
      stdout: 'pipe',
      stderr: 'ignore',
    })
    return result.exitCode === 0 ? result.stdout.toString().trim() : undefined
  }
  const verifiedTag = process.env.CI_TAG_COMMIT
  const head = verifiedTag || process.env.GITHUB_SHA
  if (!validCommit(head) || git('rev-parse', 'HEAD') !== head)
    throw new Error('Checked-out HEAD must match the triggering commit')

  const scope = selectScope(
    {
      name: process.env.GITHUB_EVENT_NAME,
      ref: process.env.GITHUB_REF,
      baseRef: process.env.GITHUB_BASE_REF,
      before: process.env.CI_BEFORE,
      verifiedTag,
    },
    {
      hasCommit: (commit) => git('cat-file', '-t', commit) === 'commit',
      mergeBase: (ref) => git('merge-base', 'HEAD', ref),
      compareTrees: (base) => {
        const before = git('rev-parse', '--verify', `${base}^{tree}`)
        const after = git('rev-parse', '--verify', `${head}^{tree}`)
        if (!validCommit(before) || !validCommit(after)) return 'unavailable'
        return before === after ? 'same' : 'different'
      },
    },
  )
  const output = process.env.GITHUB_OUTPUT
  if (!output) throw new Error('GITHUB_OUTPUT is required')
  appendFileSync(
    output,
    `mode=${scope.mode}\nreason=${scope.reason}\nbase=${scope.mode === 'scoped' ? scope.base : ''}\n`,
  )
}
