import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse } from 'yaml'
import { selectScope } from '../ci/scope'
import { affected, matrix } from './selection'

const base = 'a'.repeat(40)
const commit = 'b'.repeat(40)
const zero = '0'.repeat(40)
const tag = 'v1.2.3'
const tagged = { name: 'push', ref: `refs/tags/${tag}`, before: zero }
const devPush = { name: 'push', ref: 'refs/heads/dev/topic' }
const noHistory = {
  hasCommit: () => false,
  mergeBase: () => undefined,
  compareTrees: () => 'unavailable' as const,
}

test('candidate and main pushes and PRs, and manual runs, always run full', () => {
  const unneededHistory = {
    hasCommit: () => {
      throw new Error('unexpected history lookup')
    },
    mergeBase: () => {
      throw new Error('unexpected merge-base lookup')
    },
    compareTrees: () => {
      throw new Error('unexpected tree comparison')
    },
  }
  for (const branch of ['dev/candidate', 'main']) {
    for (const event of [
      { name: 'push', ref: `refs/heads/${branch}`, before: base },
      { name: 'pull_request', ref: 'refs/pull/1/merge', baseRef: branch },
    ])
      expect(selectScope(event, unneededHistory)).toEqual({
        mode: 'full',
        reason: 'event-policy',
      })
  }
  expect(
    selectScope({ ...devPush, name: 'workflow_dispatch' }, unneededHistory),
  ).toEqual({ mode: 'full', reason: 'event-policy' })
  for (const event of [
    { name: 'pull_request', baseRef: 'dev/topic' },
    { name: 'pull_request_target', baseRef: 'main' },
  ])
    expect(() => selectScope(event, noHistory)).toThrow('Unsupported CI event')
})

test('scope accepts only a new verified stable tag and never uses history for it', () => {
  expect(selectScope({ ...tagged, verifiedTag: commit }, noHistory)).toEqual({
    mode: 'full',
    reason: 'version-tag',
  })
  for (const event of [
    { ...tagged, verifiedTag: undefined },
    { ...tagged, before: base },
    { ...tagged, ref: 'refs/tags/v01.2.3' },
    { ...tagged, ref: 'refs/tags/v1.2.3-rc.1' },
    { ...tagged, ref: 'refs/tags/v1.2.3\n' },
  ])
    expect(() => selectScope(event, noHistory)).toThrow('stable version tag')
})

test('existing dev branch compares exactly the old tip, even for force pushes', () => {
  expect(
    selectScope(
      { ...devPush, before: base },
      {
        hasCommit: (sha) => sha === base,
        mergeBase: () => {
          throw new Error('must compare trees, not ancestors')
        },
        compareTrees: (sha) => {
          expect(sha).toBe(base)
          return 'different'
        },
      },
    ),
  ).toEqual({ mode: 'scoped', reason: 'previous-tip', base })
})

test('only a proven tree match can skip checks for an empty dev push', () => {
  for (const before of [base, zero]) {
    const history = {
      hasCommit: (sha: string) => sha === base,
      mergeBase: () => base,
    }
    expect(
      selectScope(
        { ...devPush, before },
        {
          ...history,
          compareTrees: () => 'same',
        },
      ),
    ).toEqual({ mode: 'noop', reason: 'identical-trees' })
    expect(
      selectScope(
        { ...devPush, before },
        {
          ...history,
          compareTrees: () => 'unavailable',
        },
      ),
    ).toEqual({ mode: 'full', reason: 'unavailable-history' })
  }
})

test('new dev branch chooses the first usable candidate, develop, or main merge base', () => {
  const refs = ['dev/candidate', 'develop', 'main'].map(
    (branch) => `refs/remotes/origin/${branch}`,
  )
  refs.forEach((target, index) => {
    const checked: string[] = []
    const scope = selectScope(
      { ...devPush, before: zero },
      {
        hasCommit: (sha) => sha === base,
        mergeBase: (ref) => {
          checked.push(ref)
          return ref === target ? base : 'c'.repeat(40)
        },
        compareTrees: () => 'different',
      },
    )
    expect(checked).toEqual(refs.slice(0, index + 1))
    expect(scope).toEqual({
      mode: 'scoped',
      reason: 'new-branch-merge-base',
      base,
    })
  })
})

test('missing, invalid, or unavailable history cannot produce a silent scoped pass', () => {
  for (const before of [undefined, '', zero, 'HEAD', `${base}\n`, base])
    expect(selectScope({ ...devPush, before }, noHistory)).toEqual({
      mode: 'full',
      reason: 'unavailable-history',
    })
  expect(
    selectScope(
      { ...devPush, before: `--${base}` },
      {
        ...noHistory,
        hasCommit: () => {
          throw new Error('invalid input reached Git')
        },
        mergeBase: () => {
          throw new Error('must not substitute an unrelated branch')
        },
      },
    ).mode,
  ).toBe('full')
})

type Step = {
  id?: string
  name?: string
  uses?: string
  run?: string
  if?: string
  env?: Record<string, string>
  with?: Record<string, unknown>
}
type Job = { steps: Step[]; [key: string]: unknown }
const workflow = parse(
  readFileSync(
    new URL('../../.github/workflows/ci.yml', import.meta.url),
    'utf8',
  ),
) as {
  on: unknown
  permissions: unknown
  concurrency?: unknown
  jobs: { verify: Job; draft: Job }
}

test('workflow registers the approved events and isolates writes from checkout and test steps', () => {
  const { verify, draft } = workflow.jobs
  expect(workflow.on).toEqual({
    push: { branches: ['dev/**', 'main'], tags: ['v*'] },
    pull_request: { branches: ['dev/candidate', 'main'] },
    workflow_dispatch: null,
  })
  expect(workflow.permissions).toEqual({})
  expect(verify['runs-on']).toBe('ubuntu-24.04')
  expect(draft['runs-on']).toBe('ubuntu-24.04')
  expect(verify.permissions).toEqual({ contents: 'read', actions: 'read' })
  expect(verify.if).toBe(
    "github.event_name != 'push' || github.event.deleted != true",
  )
  expect(draft.permissions).toEqual({ contents: 'write' })
  expect(draft.needs).toBe('verify')
  expect(draft.if).toBe(
    "github.event_name == 'push' && github.ref_type == 'tag' && github.event.created && !github.event.deleted && !github.event.forced && startsWith(github.ref, 'refs/tags/v') && needs.verify.result == 'success' && needs.verify.outputs.release-commit != '' && needs.verify.outputs.release-object != ''",
  )
  expect(
    verify.steps.filter((step) => step.env?.GH_TOKEN).map((step) => step.id),
  ).toEqual(['tag'])
  expect(verify.steps[0]?.id).toBe('tag')
  expect(verify.steps[0]?.if).toBe(
    "github.event_name == 'push' && github.ref_type == 'tag' && startsWith(github.ref, 'refs/tags/')",
  )
  expect(draft.steps).toHaveLength(3)
  expect(draft.steps[0]?.uses).toBe(
    'actions/download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093',
  )
  expect(draft.steps[0]?.with?.name).toBe('q3studio-linux-x64')
  expect(draft.steps[1]?.run).toBe(verify.steps[0]?.run)
  expect(draft.steps[1]?.env?.CI_EXPECTED_OBJECT).toBe(
    `\${{ needs.verify.outputs.release-object }}`,
  )
  expect(draft.steps[2]?.env?.CI_EXPECTED_COMMIT).toBe(
    `\${{ steps.recheck.outputs.commit }}`,
  )
  for (const step of draft.steps.slice(1)) {
    expect(step.env?.GH_TOKEN).toBe(`\${{ github.token }}`)
    expect(step.run).not.toMatch(/\$\{\{|scripts\/|--clobber/)
  }
})

test('consecutive dev pushes must each run: a later docs or empty range cannot check earlier rendering changes', () => {
  const features = matrix(
    readFileSync(new URL('./features.yaml', import.meta.url), 'utf8'),
  )
  const first = selectScope(
    { ...devPush, before: base },
    {
      ...noHistory,
      hasCommit: (sha) => sha === base,
      compareTrees: () => 'different',
    },
  )
  expect(first).toEqual({
    mode: 'scoped',
    reason: 'previous-tip',
    base,
  })
  expect(
    affected(features, [
      'src/tui/features/assistant/components/assistant-markdown.tsx',
    ]),
  ).toEqual(['assistant-rendering'])
  for (const comparison of ['different', 'same'] as const) {
    const next = selectScope(
      { ...devPush, before: commit },
      {
        ...noHistory,
        hasCommit: (sha) => sha === commit,
        compareTrees: () => comparison,
      },
    )
    if (comparison === 'different') {
      expect(next).toEqual({
        mode: 'scoped',
        reason: 'previous-tip',
        base: commit,
      })
      expect(affected(features, ['docs/STATE.md'])).toEqual(['docs'])
    } else {
      expect(next).toEqual({ mode: 'noop', reason: 'identical-trees' })
    }
  }
  // Even cancel-in-progress: false can replace a pending run in a group.
  expect(workflow).not.toHaveProperty('concurrency')
  expect(workflow.jobs.verify).not.toHaveProperty('concurrency')
  expect(workflow.jobs.draft.concurrency).toEqual({
    group: `q3studio-draft-\${{ github.ref }}`,
    'cancel-in-progress': false,
  })
})

test('workflow uses pinned tools and gates packaging after one sequential full check', () => {
  const { steps } = workflow.jobs.verify
  const uses = steps.filter((step) => step.uses)
  expect(uses.map((step) => step.uses)).toEqual([
    'actions/checkout@11d5960a326750d5838078e36cf38b85af677262',
    'actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020',
    'oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6',
    'actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02',
  ])
  expect(uses[0]?.with).toEqual({
    'fetch-depth': 0,
    'persist-credentials': false,
  })
  expect(uses[1]?.with?.['node-version']).toBe('26.13.1')
  expect(uses[2]?.with?.['bun-version']).toBe('1.4.4')
  expect(uses[3]?.with?.['retention-days']).toBe(14)
  expect(uses[3]?.with?.['if-no-files-found']).toBe('error')
  const scope = steps.findIndex(
    (step) => step.run === 'bun run verify --since "$CI_BASE"',
  )
  expect(steps[scope - 2]?.run).toBe('bun install --frozen-lockfile')
  expect(steps[scope - 2]?.if).toBeUndefined()
  expect(steps[scope - 1]?.if).toBe(
    "steps.scope.outputs.mode == 'scoped' || steps.scope.outputs.mode == 'noop'",
  )
  expect(steps[scope - 1]?.run).toBe('bun run typecheck\nbun run lint\n')
  expect(steps[scope]?.if).toBe("steps.scope.outputs.mode == 'scoped'")
  expect(steps.slice(scope + 1, scope + 4).map((step) => step.run)).toEqual([
    'bun run check',
    'bun run check:release',
    `GITHUB_SHA="\${CI_TAG_COMMIT:-$GITHUB_SHA}" bash scripts/ci/package.sh "$RUNNER_TEMP/q3studio-linux-x64"`,
  ])
  expect(steps.slice(scope + 1, scope + 6).map((step) => step.if)).toEqual([
    ...Array(3).fill("steps.scope.outputs.mode == 'full'"),
    "steps.scope.outputs.reason == 'version-tag'",
    "steps.scope.outputs.mode == 'full'",
  ])
  expect(steps[scope + 4]?.run).toBe(
    'bun scripts/ci/release-notes.ts "$GITHUB_REF_NAME" CHANGELOG.md "$RUNNER_TEMP/q3studio-linux-x64/release-notes.md"',
  )
  expect(uses[3]?.with?.path).toContain('/q3studio-linux-x64/release-notes.md')
  expect(steps[scope + 6]?.name).toBe('Record verified main branch push')
  expect(steps[scope + 6]?.if).toBe(
    "github.event_name == 'push' && github.ref_type == 'branch' && github.ref == 'refs/heads/main' && github.event.deleted != true",
  )
})

const archive = 'q3studio-linux-x64.tar.gz'
const packageScript = new URL('../ci/package.sh', import.meta.url).pathname

function isolated(run: (dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'q3-ci-'))
  try {
    run(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function local(command: string[], cwd: string, env: Record<string, string>) {
  return Bun.spawnSync(command, {
    cwd,
    env: { PATH: process.env.PATH, ...env },
    stdout: 'pipe',
    stderr: 'pipe',
  })
}

test('scope entrypoint rejects checkout drift and marks a verified empty comparison as noop', () =>
  isolated((dir) => {
    const path = join(dir, 'scope-output')
    writeFileSync(path, '')
    writeFileSync(
      join(dir, 'git'),
      `#!/bin/sh
case "$*" in
  "rev-parse HEAD") printf '%s\\n' "$FIXTURE_HEAD" ;;
  "cat-file -t ${base}") echo commit ;;
  "rev-parse --verify ${base}^{tree}"|"rev-parse --verify ${commit}^{tree}") echo '${'c'.repeat(40)}' ;;
  *) exit 1 ;;
esac
`,
      { mode: 0o755 },
    )
    const script = new URL('../ci/scope.ts', import.meta.url).pathname
    const run = (head: string) =>
      local([process.execPath, script], dir, {
        PATH: `${dir}:${process.env.PATH}`,
        GITHUB_SHA: commit,
        GITHUB_EVENT_NAME: devPush.name,
        GITHUB_REF: devPush.ref,
        GITHUB_OUTPUT: path,
        CI_BEFORE: base,
        FIXTURE_HEAD: head,
      })
    const drift = run(base)
    expect(drift.exitCode).not.toBe(0)
    expect(drift.stderr.toString()).toContain('Checked-out HEAD must match')
    expect(readFileSync(path, 'utf8')).toBe('')
    expect(run(commit).exitCode).toBe(0)
    expect(readFileSync(path, 'utf8')).toBe(
      'mode=noop\nreason=identical-trees\nbase=\n',
    )
  }))

function checksum(payload: string | Buffer) {
  return `${createHash('sha256').update(payload).digest('hex')}  ${archive}\n`
}

test.skipIf(process.platform !== 'linux' || process.arch !== 'x64')(
  'package includes exactly the tested bytes, metadata and checksum; invalid inputs fail',
  () =>
    isolated((dir) => {
      mkdirSync(join(dir, 'dist'))
      const run = (sha: string) =>
        local(['bash', packageScript, 'artifact'], dir, { GITHUB_SHA: sha })
      expect(run(commit).exitCode).not.toBe(0)
      const binary = 'synthetic standalone bytes\n'
      writeFileSync(join(dir, 'dist/q3studio'), binary, { mode: 0o755 })
      writeFileSync(join(dir, 'dist/unrelated'), 'do not package')
      expect(run('HEAD').exitCode).not.toBe(0)
      const result = run(commit)
      expect(result.stderr.toString()).toBe('')
      expect(result.exitCode).toBe(0)
      const path = join('artifact', archive)
      expect(local(['tar', '-tzf', path], dir, {}).stdout.toString()).toBe(
        'q3studio\n',
      )
      expect(
        local(['tar', '-xOzf', path, 'q3studio'], dir, {}).stdout.toString(),
      ).toBe(binary)
      expect(local(['tar', '-tvzf', path], dir, {}).stdout.toString()).toMatch(
        /^-rwx/,
      )
      expect(readFileSync(join(dir, 'artifact/SHA256SUMS'), 'utf8')).toBe(
        checksum(readFileSync(join(dir, path))),
      )
      expect(
        readFileSync(join(dir, 'artifact/build-info.txt'), 'utf8'),
      ).toMatch(new RegExp(`^commit=${commit}\nplatform=linux-x64\n`))
      expect(run(commit).exitCode).not.toBe(0)
    }),
)

// Exercise the exact privileged step offline. This function replaces gh;
// neither the GitHub API nor any credential is available to the subprocess.
const mockGh = `
gh() {
  printf '%s\\n' "$@" >> "$MOCK_CALLS"
  case "$1:$2" in
    api:repos/example/fixture/git/ref/tags/${tag})
      case "$MOCK_SCENARIO" in
        missing-tag) return 1 ;;
        annotated|replaced-object) printf 'tag\\t%s\\n' '${base}' ;;
        moved) printf 'commit\\t%s\\n' '${base}' ;;
        *) printf 'commit\\t%s\\n' '${commit}' ;;
      esac ;;
    api:repos/example/fixture/git/tags/${base}) printf 'commit\\t%s\\n' '${commit}' ;;
    api:repos/example/fixture/git/ref/heads/main)
      if [[ "$MOCK_SCENARIO" == main-moved ]]; then
        printf 'commit\\t%s\\n' '${base}'
      else
        printf 'commit\\t%s\\n' '${commit}'
      fi ;;
    api:"repos/example/fixture/actions/workflows/ci.yml/runs?branch=main&event=push&head_sha=${commit}&status=success&per_page=1")
      case "$MOCK_SCENARIO" in
        no-proof) return 0 ;;
        wrong-proof) echo '${base}' ;;
        proof-error) echo 'raw error' >&2; return 1 ;;
        *) printf '123\\t2\\n' ;;
      esac ;;
    api:"repos/example/fixture/actions/runs/123/attempts/2/jobs?per_page=100")
      case "$MOCK_SCENARIO" in
        missing-branch-evidence) return 0 ;;
        skipped-branch-evidence) echo skipped ;;
        evidence-error) echo 'raw error' >&2; return 1 ;;
        *) echo success ;;
      esac ;;
    api:--paginate)
      case "$MOCK_SCENARIO" in
        existing) echo '${tag}' ;;
        lookup-error) echo 'raw error' >&2; return 1 ;;
      esac ;;
    release:create)
      [[ "$MOCK_SCENARIO" != create-error ]] || { echo 'raw error' >&2; return 1; } ;;
    *) return 1 ;;
  esac
}
`

const tagEvent = {
  GITHUB_REPOSITORY: 'example/fixture',
  GITHUB_EVENT_NAME: 'push',
  GITHUB_REF_NAME: tag,
  GITHUB_REF_TYPE: 'tag',
  GITHUB_REF: tagged.ref,
  GITHUB_SHA: commit,
  CI_AFTER: commit,
  CI_BEFORE: zero,
  CI_CREATED: 'true',
  CI_FORCED: 'false',
  CI_DELETED: 'false',
}

test.each([
  ['valid', {}, true],
  ['annotated', { CI_AFTER: base, GITHUB_SHA: base }, true],
  [
    'invalid-tag',
    { GITHUB_REF_NAME: 'v1.2.3-rc', GITHUB_REF: 'refs/tags/v1.2.3-rc' },
    false,
  ],
  [
    'main-push',
    { GITHUB_REF_NAME: 'main', GITHUB_REF: 'refs/heads/main' },
    false,
  ],
  ['forced', { CI_FORCED: 'true' }, false],
  ['wrong-ref-type', { GITHUB_REF_TYPE: 'branch' }, false],
  ['deleted', { CI_DELETED: 'true' }, false],
  ['not-new', { CI_CREATED: 'false', CI_BEFORE: base }, false],
  ['missing-tag', {}, false],
  ['moved', {}, false],
  ['main-moved', {}, false],
  ['no-proof', {}, false],
  ['wrong-proof', {}, false],
  ['proof-error', {}, false],
  ['missing-branch-evidence', {}, false],
  ['skipped-branch-evidence', {}, false],
  ['evidence-error', {}, false],
] as const)('release eligibility gate: %s', (scenario, patch, ok) =>
  isolated((dir) => {
    const output = join(dir, 'outputs')
    const calls = join(dir, 'calls')
    writeFileSync(output, '')
    writeFileSync(calls, '')
    const result = local(
      [
        'bash',
        '-eo',
        'pipefail',
        '-c',
        mockGh + workflow.jobs.verify.steps[0]?.run,
      ],
      dir,
      {
        ...tagEvent,
        ...patch,
        CI_REQUIRE_MAIN_RUN: 'true',
        GITHUB_OUTPUT: output,
        MOCK_CALLS: calls,
        MOCK_SCENARIO: scenario,
      },
    )
    expect(result.exitCode === 0).toBe(ok)
    expect(result.stderr.toString()).not.toContain('raw error')
    expect(readFileSync(output, 'utf8')).toBe(
      ok
        ? `commit=${commit}\ntag_object=${scenario === 'annotated' ? base : commit}\n`
        : '',
    )
    const logged = readFileSync(calls, 'utf8')
    if (ok) {
      expect(logged).toContain(
        `actions/workflows/ci.yml/runs?branch=main&event=push&head_sha=${commit}&status=success`,
      )
      expect(logged).toContain('actions/runs/123/attempts/2/jobs?per_page=100')
      expect(logged).toContain(
        'select(.name == "Record verified main branch push" and .status == "completed" and .conclusion == "success")',
      )
    }
    if (Object.keys(patch).length && scenario !== 'annotated')
      expect(logged).toBe('')
  }),
)

test.each(['annotated', 'replaced-object', 'main-moved', 'missing-tag'])(
  'privileged recheck uses the previously verified object and still-current main: %s',
  (scenario) =>
    isolated((dir) => {
      const output = join(dir, 'outputs')
      const calls = join(dir, 'calls')
      writeFileSync(output, '')
      writeFileSync(calls, '')
      const result = local(
        [
          'bash',
          '-eo',
          'pipefail',
          '-c',
          mockGh + workflow.jobs.draft.steps[1]?.run,
        ],
        dir,
        {
          ...tagEvent,
          CI_EXPECTED_COMMIT: commit,
          CI_EXPECTED_OBJECT: scenario === 'annotated' ? base : commit,
          CI_REQUIRE_MAIN_RUN: 'false',
          GITHUB_OUTPUT: output,
          MOCK_CALLS: calls,
          MOCK_SCENARIO: scenario,
        },
      )
      expect(result.exitCode === 0).toBe(scenario === 'annotated')
      expect(readFileSync(calls, 'utf8')).not.toContain('/actions/')
      expect(readFileSync(output, 'utf8')).toBe(
        scenario === 'annotated'
          ? `commit=${commit}\ntag_object=${base}\n`
          : '',
      )
    }),
)

function testDraft(scenario: string) {
  isolated((dir) => {
    const payload = 'synthetic archive bytes'
    writeFileSync(join(dir, archive), payload)
    writeFileSync(join(dir, 'calls'), '')
    if (scenario !== 'missing-notes')
      writeFileSync(
        join(dir, 'release-notes.md'),
        scenario === 'empty-notes' ? ' \n' : '- Verified changes.\n',
      )
    writeFileSync(
      join(dir, 'build-info.txt'),
      `commit=${scenario === 'wrong-commit' ? base : commit}\n`,
    )
    writeFileSync(
      join(dir, 'SHA256SUMS'),
      checksum(scenario === 'tampered' ? 'other bytes' : payload),
    )
    const result = local(
      [
        'bash',
        '-eo',
        'pipefail',
        '-c',
        mockGh + workflow.jobs.draft.steps[2]?.run,
      ],
      dir,
      {
        ...tagEvent,
        CI_EXPECTED_COMMIT: commit,
        GITHUB_STEP_SUMMARY: 'summary',
        MOCK_CALLS: join(dir, 'calls'),
        MOCK_SCENARIO: scenario,
      },
    )
    const calls = readFileSync(join(dir, 'calls'), 'utf8')
    if (
      ['tampered', 'wrong-commit', 'missing-notes', 'empty-notes'].includes(
        scenario,
      )
    ) {
      expect(calls).toBe('')
    } else {
      expect(calls).toContain(
        'api\n--paginate\nrepos/example/fixture/releases?per_page=100\n',
      )
    }
    if (scenario === 'new' || scenario === 'create-error') {
      expect(calls).toContain(`release\ncreate\n${tag}\n`)
      expect(calls).toContain('--verify-tag\n--draft\n')
      expect(calls).toContain('--notes-file\nrelease-notes.md\n')
      expect(calls).not.toMatch(/--clobber|--target/)
    } else {
      expect(calls).not.toContain('release\ncreate\n')
    }
    expect(result.exitCode === 0).toBe(['new', 'existing'].includes(scenario))
    expect(result.stderr.toString()).not.toContain('raw error')
  })
}

test.each([
  'new',
  'existing',
  'lookup-error',
  'create-error',
  'tampered',
  'wrong-commit',
  'missing-notes',
  'empty-notes',
])('draft step is safe for %s', testDraft)
