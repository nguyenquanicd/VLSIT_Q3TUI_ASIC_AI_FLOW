import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { artifactConflict, matchesArtifact } from '../../api/artifact-claims'
import type { ConfirmManualEditRequest, ManualEdit } from '../../api/artifacts'
import { ApiError } from '../../api/error'
import type {
  ResolvedArtifact,
  ResolvedFlow,
  StepInstanceId,
} from '../../api/workflow'
import type { ProjectState } from '../persistence/project-state'
import { gitTarget } from '../workspace/git-target'
import { prepareWorktree } from '../workspace/worktrees'
import { capture, diff, type Evidence, readBlob } from './evidence'

type Entry = { mode: string; oid: string }
type Selection = {
  path: string
  original?: Entry
  draft?: Entry
  hash?: string
  index?: string
}
type Candidate = {
  edit: ManualEdit
  stepId: StepInstanceId
  branch: string
  base: string
  sourceRunId?: string
  changes: Map<string, Selection>
  recorded: Map<string, string | undefined>
}
const hash = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex')

export function selectionEvidence(
  prior: Evidence,
  current: Evidence,
  unselected: string[],
): Evidence {
  const keep = new Set(unselected)
  const files = [
    ...current.files.filter((f) => !keep.has(f.path)),
    ...prior.files.filter((f) => keep.has(f.path)),
  ].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  const hashes: Record<string, string> = Object.create(null)
  for (const { path } of files) {
    const digest = (keep.has(path) ? prior : current).hashes[path]
    if (!digest) conflict('Missing selected evidence.')
    hashes[path] = digest
  }
  return {
    files,
    hashes,
    revision: hash(files.map(({ path }) => [path, hashes[path]])),
  }
}
function conflict(
  message = 'Manual edit changed. Refresh the diff before confirming.',
): never {
  throw new ApiError('CONFLICT', message)
}
function invalid(): never {
  throw new ApiError(
    'VALIDATION_ERROR',
    'Choose an available action and paths from this manual edit.',
  )
}

function git(
  root: string,
  args: string[],
  input?: Buffer | string,
  index?: string,
) {
  try {
    return execFileSync(
      'git',
      [
        '--literal-pathspecs',
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'core.fsmonitor=false',
        '-c',
        'commit.gpgSign=false',
        '-c',
        'gc.auto=0',
        ...args,
      ],
      {
        cwd: root,
        input,
        stdio: ['pipe', 'pipe', 'pipe'],
        maxBuffer: 128 * 1024 * 1024,
        env: {
          ...Object.fromEntries(
            Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)),
          ),
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_ALLOW_PROTOCOL: '',
          GIT_ATTR_NOSYSTEM: '1',
          GIT_NO_LAZY_FETCH: '1',
          GIT_NO_REPLACE_OBJECTS: '1',
          GIT_OPTIONAL_LOCKS: '0',
          GIT_TERMINAL_PROMPT: '0',
          GIT_AUTHOR_NAME: 'Q3 Studio',
          GIT_AUTHOR_EMAIL: 'q3studio@localhost',
          GIT_COMMITTER_NAME: 'Q3 Studio',
          GIT_COMMITTER_EMAIL: 'q3studio@localhost',
          ...(index ? { GIT_INDEX_FILE: index } : {}),
        },
      },
    )
  } catch {
    return conflict('Git could not verify or record the selected edit.')
  }
}

function safe(path: string) {
  return (
    !/[\\:\p{Cc}]/u.test(path) &&
    path
      .split('/')
      .every(
        (part) =>
          part &&
          part !== '.' &&
          part !== '..' &&
          !/^(?:\.git(?:attributes)?|\.q3studio|\.ssh|\.aws|\.env(?:\..*)?|\.netrc|\.npmrc|credentials(?:\.json)?|id_(?:rsa|ed25519|ecdsa)|.*\.(?:pem|p12|pfx|key))$/i.test(
            part,
          ),
      )
  )
}
function tree(root: string, commit: string) {
  const result = new Map<string, Entry>()
  for (const line of git(root, ['ls-tree', '-rz', commit])
    .toString()
    .split('\0')) {
    const [meta, path] = line.split('\t')
    const [mode, , oid] = meta?.split(' ') ?? []
    if (path && mode && oid && safe(path) && line.endsWith(`\t${path}`))
      result.set(path, { mode, oid })
  }
  return result
}
function staging(directory: string) {
  const result = new Map<string, string>()
  for (const line of git(directory, ['ls-files', '-svz'])
    .toString()
    .split('\0')) {
    const [meta, path] = line.split('\t')
    if (meta && path) result.set(path, meta)
  }
  return result
}

export { matchesArtifact }

function file(directory: string, path: string, create = false) {
  if (!safe(path)) invalid()
  let current = directory
  for (const part of path.split('/').slice(0, -1)) {
    current = join(current, part)
    if (!lstatSync(current, { throwIfNoEntry: false })) {
      if (!create) return undefined
      mkdirSync(current)
    }
    if (!lstatSync(current).isDirectory()) conflict()
  }
  const entry = lstatSync(join(directory, path), { throwIfNoEntry: false })
  if (entry && (!entry.isFile() || entry.nlink !== 1)) conflict()
  return entry
}
function blob(bytes: Buffer, base: string, mode: string): Entry {
  const oid = createHash(base.length === 40 ? 'sha1' : 'sha256')
    .update(`blob ${bytes.length}\0`)
    .update(bytes)
    .digest('hex')
  return { oid, mode }
}
function same(a?: Entry, b?: Entry) {
  return a?.mode === b?.mode && a?.oid === b?.oid
}
function previous(root: string, entry: Entry) {
  if (!/^100(644|755)$/.test(entry.mode)) conflict('Unsupported Git file type.')
  return git(root, ['cat-file', 'blob', entry.oid])
}

// Feed only eligible changed HEAD blobs to the same bounded diff used for recorded evidence.
function headHash(root: string, entry: Entry, artifact: ResolvedArtifact) {
  const temp = mkdtempSync(join(tmpdir(), 'q3-before-'))
  try {
    writeFileSync(join(temp, 'blob'), previous(root, entry))
    return (
      capture(root, temp, { ...artifact, paths: ['blob'], excludes: [] }).hashes
        .blob ?? conflict()
    )
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

function inspect(
  root: string,
  flow: ResolvedFlow,
  stepId: StepInstanceId,
  artifacts: ResolvedArtifact[],
  target: { commit: string; branch: string },
  base: string,
  directory: string,
  baseline: Map<string, Evidence> | undefined,
  sourceRunId?: string,
  workId?: string,
  deleted: string[] = [],
) {
  const source: ManualEdit['source'] = workId
    ? { kind: 'worktree', workId }
    : { kind: 'target' }
  const id = hash([flow.key, source, stepId])
  const edit: ManualEdit = {
    id,
    source,
    revision: '',
    artifacts: [],
    changes: [],
    affectedSteps: [stepId],
  }
  const changes = new Map<string, Selection>()
  const saved = new Map<string, string | undefined>()
  const entries = tree(root, base),
    index = staging(directory)
  const revisions: unknown[] = []
  for (const artifact of artifacts) {
    const recorded = baseline?.get(artifact.id)
    if (baseline && !recorded) conflict('Missing recorded artifact evidence.')
    const current = capture(root, directory, artifact)
    const prior = recorded ?? {
      revision: base,
      files: [],
      hashes: Object.create(null) as Record<string, string>,
    }
    const matches = matchesArtifact(artifact)
    if (recorded) {
      for (const [path, digest] of Object.entries(recorded.hashes)) {
        if (!matches(path) || !safe(path) || saved.has(path)) conflict()
        saved.set(path, digest)
      }
      for (const path of deleted)
        if (safe(path) && matches(path) && !saved.has(path))
          saved.set(path, undefined)
    }
    const names = new Set([
      ...Object.keys(current.hashes),
      ...(recorded
        ? Object.keys(recorded.hashes)
        : [...entries.keys()].filter(matches)),
    ])
    const modeChanges = new Set<string>()
    const count = changes.size
    for (const path of [...names].sort()) {
      if (!safe(path) || !matches(path)) conflict('Unsafe manual edit scope.')
      const original = entries.get(path)
      const digest = Object.hasOwn(current.hashes, path)
        ? current.hashes[path]
        : undefined
      const draft = digest
        ? blob(
            readBlob(root, digest),
            base,
            (file(directory, path)?.mode ?? 0) & 0o100 ? '100755' : '100644',
          )
        : undefined
      if (!recorded && original) {
        if (digest && original.oid === draft?.oid) {
          prior.hashes[path] = digest
          if (original.mode !== draft.mode) modeChanges.add(path)
        } else prior.hashes[path] = headHash(root, original, artifact)
      }
      const old = Object.hasOwn(prior.hashes, path)
        ? prior.hashes[path]
        : undefined
      if (old === digest && !modeChanges.has(path)) continue
      if (changes.has(path)) {
        const overlap = artifactConflict(flow.artifacts, [path], stepId)
        conflict(overlap?.message)
      }
      changes.set(path, {
        path,
        original,
        draft,
        hash: digest,
        index: index.get(path),
      })
    }
    revisions.push([artifact.id, prior.revision, current.revision])
    if (count === changes.size) continue
    edit.artifacts.push({ flow: flow.key, artifactId: artifact.id })
    let cursor: string | undefined
    do {
      const page = diff(root, prior, current, { limit: 16, cursor })
      edit.changes.push(...page.items)
      cursor = page.nextCursor
    } while (cursor)
    for (const path of modeChanges)
      edit.changes.push({
        path,
        change: 'modified',
        patch: 'Executable permission changed.',
      })
  }
  if (!changes.size) return
  edit.changes.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  edit.revision = hash([
    id,
    target,
    base,
    sourceRunId,
    artifacts,
    revisions,
    [...changes.values()],
  ])
  return {
    edit,
    stepId,
    branch: target.branch,
    base,
    sourceRunId,
    changes,
    recorded: saved,
  }
}

async function discover(root: string, state: ProjectState, flow: ResolvedFlow) {
  const target = await gitTarget(root)
  if ('blocker' in target) return []
  const candidates: Candidate[] = []
  const steps = flow.stages.flatMap((stage) => stage.steps)
  const writable = flow.artifacts.filter(
    (a) => a.source.kind === 'output' || a.source.writable,
  )
  for (const step of steps) {
    const owned = writable.filter(
      (a) =>
        (step.outputs.includes(a.id) || step.modifies.includes(a.id)) &&
        (a.modifiers.at(-1) ??
          (a.source.kind === 'output' ? a.source.stepId : step.id)) === step.id,
    )
    if (!owned.length) continue
    const candidate = inspect(
      root,
      flow,
      step.id,
      owned,
      target,
      target.commit,
      root,
      undefined,
    )
    if (candidate) candidates.push(candidate)
  }
  const seen = new Set<string>()
  const record = state.executions.latest()
  if (!record) return candidates
  for (const data of state.results.all(flow.key)) {
    if (data.executionId !== record.state.execution.id) continue
    if (seen.has(data.workId)) continue
    seen.add(data.workId)
    if (data.commit || data.result.approval || data.result.repairStarted)
      continue
    const run = record.runs.find((r) => r.id === data.result.ref.stepRunId)
    if (
      run?.status !== 'waiting' ||
      run.workId !== data.workId ||
      record.state.steps[run.stepId]?.currentRunId !== run.id ||
      record.state.execution.status === 'superseded'
    )
      continue
    const step = steps.find((s) => s.id === run.stepId)
    if (!step || record.target.branch !== target.branch) continue
    const dir = join(root, '.q3studio', 'state', 'worktrees', run.workId)
    if (
      run.worktree !== dir ||
      !lstatSync(join(dir, '.git'), { throwIfNoEntry: false })?.isFile()
    )
      continue
    await prepareWorktree(root, run.workId, run.revision)
    git(root, ['merge-base', '--is-ancestor', run.revision, target.commit])
    if (record.target.commit !== run.revision)
      git(root, [
        'merge-base',
        '--is-ancestor',
        record.target.commit,
        target.commit,
      ])
    const baseline = new Map<string, Evidence>()
    for (const output of data.result.outputs) {
      const evidence = data.evidence.find((e) => e.revision === output.revision)
      if (evidence) baseline.set(output.artifactId, evidence)
    }
    const owned = writable.filter(
      (a) => step.outputs.includes(a.id) || step.modifies.includes(a.id),
    )
    const candidate = inspect(
      root,
      flow,
      step.id,
      owned,
      target,
      run.revision,
      dir,
      baseline,
      run.id,
      run.workId,
      data.deleted,
    )
    if (candidate) candidates.push(candidate)
  }
  return candidates
}

export async function edits(
  root: string,
  state: ProjectState,
  flow: ResolvedFlow,
): Promise<ManualEdit[]> {
  const first = await discover(root, state, flow)
  if (!first.length) return []
  await Bun.sleep(40)
  const stable = new Set(
    (await discover(root, state, flow)).map((c) => c.edit.revision),
  )
  return first.filter((c) => stable.has(c.edit.revision)).map((c) => c.edit)
}

function verifyFile(
  directory: string,
  item: Selection,
  base: string,
  expected?: Entry,
) {
  const entry = file(directory, item.path)
  const actual = entry
    ? blob(
        readFileSync(join(directory, item.path)),
        base,
        entry.mode & 0o100 ? '100755' : '100644',
      )
    : undefined
  if (!same(actual, expected)) conflict()
}
function replace(
  directory: string,
  path: string,
  entry?: Entry,
  bytes?: Buffer,
) {
  const existing = file(directory, path, !!entry)
  const dest = join(directory, path)
  if (!entry) {
    if (existing) unlinkSync(dest)
    return
  }
  if (!bytes) conflict()
  const temp = join(dirname(dest), `.q3-${randomUUID()}`)
  writeFileSync(temp, bytes, {
    flag: 'wx',
    mode: entry.mode === '100755' ? 0o755 : 0o644,
    flush: true,
  })
  try {
    renameSync(temp, dest)
  } finally {
    rmSync(temp, { force: true })
  }
}
function indexLine(path: string, base: string, entry?: Entry) {
  return `${entry ? `${entry.mode} ${entry.oid}` : `0 ${'0'.repeat(base.length)}`}\t${path}\0`
}
function recordCommit(root: string, base: string, chosen: Selection[]) {
  const temp = mkdtempSync(join(tmpdir(), 'q3-manual-index-'))
  const index = join(temp, 'index')
  try {
    git(root, ['read-tree', base], undefined, index)
    for (const item of chosen) {
      if (!item.draft || !item.hash) continue
      const oid = git(
        root,
        ['hash-object', '-w', '--stdin', '--no-filters'],
        readBlob(root, item.hash),
      )
        .toString()
        .trim()
      if (oid !== item.draft.oid) conflict()
    }
    git(
      root,
      ['update-index', '-z', '--index-info'],
      chosen.map((c) => indexLine(c.path, base, c.draft)).join(''),
      index,
    )
    const treeId = git(root, ['write-tree'], undefined, index).toString().trim()
    const scope = new Set(chosen.map((item) => item.path))
    const changed = git(root, [
      'diff-tree',
      '--no-renames',
      '--no-commit-id',
      '--name-only',
      '-r',
      '-z',
      base,
      treeId,
    ])
      .toString()
      .split('\0')
    if (changed.some((path) => path && !scope.has(path)))
      conflict('Unexpected paths in the manual snapshot.')
    const commit = git(
      root,
      ['commit-tree', treeId, '-p', base],
      'feat(workflow): record selected manual edits\n',
    )
      .toString()
      .trim()
    const ref = `refs/q3studio/manual/${randomUUID()}`
    git(root, ['update-ref', ref, commit, '0'.repeat(base.length)])
    return { ref, commit }
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}
function indexEntry(entry?: Entry) {
  return entry ? `H ${entry.mode} ${entry.oid} 0` : undefined
}
function cleanupMove(
  root: string,
  base: string,
  branch: string,
  chosen: Selection[],
) {
  const admin = git(root, ['rev-parse', '--absolute-git-dir']).toString().trim()
  const index = join(admin, 'index'),
    lock = `${index}.lock`
  // Hold the usual Git index lock from the recheck through publication.
  const original = readFileSync(index)
  try {
    writeFileSync(lock, original, { flag: 'wx' })
  } catch {
    conflict(
      'Cannot lock the target index. The original edit is still pending.',
    )
  }
  try {
    if (!readFileSync(index).equals(original)) conflict()
    const staged = staging(root)
    const restores = chosen.map((item) => {
      if (staged.get(item.path) !== item.index) conflict()
      verifyFile(root, item, base, item.draft)
      return item.original ? previous(root, item.original) : undefined
    })
    git(
      root,
      ['update-index', '-z', '--index-info'],
      chosen.map((c) => indexLine(c.path, base, c.original)).join(''),
      lock,
    )
    if (
      git(root, ['symbolic-ref', 'HEAD']).toString().trim() !==
        `refs/heads/${branch}` ||
      git(root, ['rev-parse', 'HEAD']).toString().trim() !== base
    )
      conflict()
    for (const [i, item] of chosen.entries()) {
      verifyFile(root, item, base, item.draft)
      replace(root, item.path, item.original, restores[i])
    }
    renameSync(lock, index)
  } catch (error) {
    rmSync(lock, { force: true })
    throw error
  }
}

export async function applyEdit(
  root: string,
  state: ProjectState,
  flow: ResolvedFlow,
  request: ConfirmManualEditRequest,
) {
  const find = async () => {
    const item = (await discover(root, state, flow)).find(
      (c) => c.edit.id === request.id,
    )
    if (!item || item.edit.revision !== request.revision)
      throw new ApiError(
        'CONFLICT',
        'Manual edit changed. Refresh the diff before confirming.',
        {
          target: {
            kind: 'manual_edit',
            id: request.id,
            revision: request.revision,
          },
          currentRevision: item?.edit.revision,
        },
      )
    return item
  }
  const current = await find()
  const { edit, stepId, base, branch, sourceRunId, changes } = current
  const managed = edit.source.kind === 'worktree'
  if (
    managed
      ? request.action === 'leave_pending'
      : request.action === 'use_committed'
  )
    return null
  if (
    !('paths' in request) ||
    !Array.isArray(request.paths) ||
    !request.paths.length ||
    (managed
      ? request.action !== 'commit'
      : request.action !== 'import' && request.action !== 'move') ||
    new Set(request.paths).size !== request.paths.length
  )
    invalid()
  const selectedPaths = new Set<string>(request.paths)
  const unselected = managed
    ? [...changes.keys()].filter((path) => !selectedPaths.has(path))
    : undefined
  const move = request.action === 'move'
  const chosen = request.paths.map((path) => {
    const item = changes.get(path)
    if (!item) invalid()
    if (
      move &&
      item.index !== indexEntry(item.original) &&
      item.index !== indexEntry(item.draft)
    )
      conflict('A separate staged change overlaps the selected move.')
    return item
  })
  const overlap = artifactConflict(flow.artifacts, selectedPaths, stepId)
  if (overlap) conflict(overlap.message)
  const workId =
    edit.source.kind === 'worktree'
      ? edit.source.workId
      : `manual-${randomUUID()}`
  const directory = await prepareWorktree(root, workId, base)
  const inputs: Record<string, string> | undefined = managed
    ? undefined
    : Object.create(null)
  if (inputs) {
    const step = flow.stages
      .flatMap((stage) => stage.steps)
      .find((s) => s.id === stepId)
    for (const id of step?.modifies ?? []) {
      const artifact = flow.artifacts.find((a) => a.id === id)
      if (!artifact) conflict()
      inputs[id] = capture(root, directory, artifact).revision
    }
  }
  if (!managed) {
    for (const item of chosen) {
      verifyFile(directory, item, base, item.original)
      replace(
        directory,
        item.path,
        item.draft,
        item.hash ? readBlob(root, item.hash) : undefined,
      )
    }
  }
  await find()
  for (const item of chosen) verifyFile(directory, item, base, item.draft)
  // Preserve engine writes from immutable evidence, never from the live index.
  const snapshot = [...chosen]
  if (managed) {
    const entries = tree(root, base)
    for (const [path, digest] of current.recorded) {
      if (selectedPaths.has(path)) continue
      const original = entries.get(path)
      const draft = digest
        ? blob(readBlob(root, digest), base, original?.mode ?? '100644')
        : undefined
      if (!same(original, draft)) snapshot.push({ path, hash: digest, draft })
    }
  }
  const { ref, commit } = recordCommit(root, base, snapshot)
  const deleted = chosen
    .filter((c) => c.original && !c.draft)
    .map((c) => c.path)
  async function finish() {
    if (!move) return
    if (
      !lstatSync(join(directory, '.git'), { throwIfNoEntry: false })?.isFile()
    )
      conflict()
    await prepareWorktree(root, workId, base)
    if (git(root, ['rev-parse', '--verify', ref]).toString().trim() !== commit)
      conflict()
    const saved = tree(root, commit)
    for (const item of chosen) {
      if (!same(saved.get(item.path), item.draft)) conflict()
      if (item.draft) git(root, ['cat-file', '-e', item.draft.oid])
      verifyFile(directory, item, base, item.draft)
    }
    cleanupMove(root, base, branch, chosen)
  }
  return {
    directory,
    workId,
    stepId,
    base,
    branch,
    commit,
    deleted,
    unselected,
    inputs,
    sourceRunId,
    finish,
  }
}

function ticketCommonDirectory(cwd: string) {
  const bytes = git(cwd, ['rev-parse', '--git-common-dir'])
  const value = bytes.toString('utf8')
  const path = value.replace(/\r?\n$/, '')
  if (!path || !Buffer.from(value).equals(bytes))
    conflict('The ticket checkout or revision changed.')
  try {
    // Older Git reports relative paths from the checkout used for this call.
    return realpathSync.native(isAbsolute(path) ? path : `${cwd}/${path}`)
  } catch {
    return conflict('The ticket checkout or revision changed.')
  }
}

// Manual ticket verification must read the managed checkout, never the main tree.
export function validateTicketCheckout(
  root: string,
  workId: string,
  worktree: string,
  revision: string,
) {
  if (
    !/^[a-zA-Z0-9_-]+$/.test(workId) ||
    worktree !== join(root, '.q3studio', 'state', 'worktrees', workId) ||
    realpathSync(worktree) !== worktree ||
    !lstatSync(join(worktree, '.git')).isFile() ||
    git(worktree, ['rev-parse', 'HEAD']).toString().trim() !== revision ||
    git(worktree, ['rev-parse', '--abbrev-ref', 'HEAD']).toString().trim() !==
      'HEAD' ||
    ticketCommonDirectory(worktree) !== ticketCommonDirectory(root)
  )
    conflict('The ticket checkout or revision changed.')
}
