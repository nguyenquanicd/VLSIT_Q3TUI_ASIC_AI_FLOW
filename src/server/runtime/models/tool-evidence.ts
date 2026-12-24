import { ApiError } from '../../../api/error'
import type { TaskInvocation } from '../../../api/execution'
import type { ToolCallDetails } from '../../../api/tools'
import type { ResolvedStep } from '../../../api/workflow'
import { fingerprint, readPage } from '../../artifacts/evidence'
import type { ToolEvidence } from '../../persistence/tool-store'
import { readClosedLog } from '../tools/log'
import { active, grant } from './plugin'
import type { ModelContext } from './types'

type Producer = Extract<ResolvedStep['tasks'][number], { type: 'tool' }>

function authorize(
  ctx: ModelContext,
  invocation: TaskInvocation,
  producer: Producer,
  call: ToolCallDetails,
  inputs: Map<string, string>,
) {
  const { run, state } = ctx
  if (
    invocation.status !== 'completed' ||
    invocation.stepRunId !== run.id ||
    invocation.type !== 'tool' ||
    invocation.taskId !== producer.id ||
    call.taskInvocationId !== invocation.id ||
    call.executionId !== run.executionId ||
    call.stepId !== run.stepId ||
    call.worktree !== run.worktree ||
    call.tool !== producer.tool ||
    call.status !== 'completed' ||
    !call.endedAt ||
    call.exitCode === null
  )
    return
  const writes = producer.write.map(({ artifactId }) => artifactId)
  const ids = new Set([...producer.read, ...writes])
  if (!ids.size || [...ids].some((id) => !ctx.task.read.includes(id))) return
  const saved = state.tools.evidence(call.id)
  if (!saved || saved.workId !== run.workId || saved.revision !== run.revision)
    return
  const artifacts = new Map([...ids].map((id) => [id, grant(ctx, id, 'read')]))
  for (const id of producer.read) {
    const artifact = artifacts.get(id)
    if (!artifact) return
    if (!inputs.has(id)) inputs.set(id, fingerprint(run.worktree, artifact))
    if (inputs.get(id) !== call.inputRevisions?.[id]) return
  }
  const reports = saved.reports.flatMap((report, index) => {
    const artifact = artifacts.get(report.artifactId)
    if (
      !artifact ||
      !writes.includes(report.artifactId) ||
      JSON.stringify([artifact.paths, artifact.excludes]) !==
        JSON.stringify([report.paths, report.excludes])
    )
      return []
    return [{ ref: `report:${call.id}:${index}`, report }]
  })
  if (reports.length !== saved.reports.length) return
  return {
    reports,
    log: saved.log ? { ref: `log:${call.id}`, identity: saved.log } : undefined,
  }
}

type CallRefs = NonNullable<ReturnType<typeof authorize>>

// Current capability set; never resolve a model-provided ID directly in storage.
export function currentToolEvidence(ctx: ModelContext) {
  active(ctx)
  const calls = new Map<string, CallRefs>()
  const inputs = new Map<string, string>()
  const ordered = ctx.state.tools.invocations(ctx.run.id)
  const position = ordered.findIndex(({ id }) => id === ctx.invocation.id)
  const activeInvocation = ordered[position]
  if (
    activeInvocation?.type !== 'llm' ||
    activeInvocation.status !== 'running' ||
    activeInvocation.taskId !== ctx.task.id ||
    activeInvocation.declarationId !== ctx.declaration.id
  )
    return calls
  for (const invocation of ordered.slice(0, position)) {
    if (invocation.type !== 'tool' || invocation.status !== 'completed')
      continue
    const producer = ctx.step.tasks.find(
      (task): task is Producer =>
        task.id === invocation.taskId && task.type === 'tool',
    )
    if (!producer) continue
    for (const id of invocation.toolCallIds) {
      try {
        const refs = authorize(
          ctx,
          invocation,
          producer,
          ctx.state.tools.call(id),
          inputs,
        )
        if (refs && (refs.log || refs.reports.length)) calls.set(id, refs)
      } catch (error) {
        if (!(error instanceof ApiError)) throw error
      }
    }
  }
  return calls
}

export function displayedEvidence(items: unknown) {
  const refs = new Set<string>()
  if (!Array.isArray(items)) return refs
  for (const item of items) {
    if (item?.kind !== 'tool') continue
    if (typeof item.log_ref === 'string') refs.add(item.log_ref)
    if (Array.isArray(item.report_refs))
      for (const ref of item.report_refs)
        if (typeof ref === 'string') refs.add(ref)
  }
  return refs
}

function deny(): never {
  throw new ApiError(
    'PERMISSION_DENIED',
    'Invalid or unauthorized tool request.',
  )
}

const filePageSize = 8

function reportPage(
  ctx: ModelContext,
  ref: string,
  report: ToolEvidence['reports'][number],
  file: number | undefined,
  cursor: string | undefined,
) {
  const { evidence, artifactId } = report
  if (file === undefined) {
    const offset =
      cursor === undefined ? 0 : Number(cursor.slice(ref.length + 1))
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset >= evidence.files.length ||
      (cursor !== undefined && cursor !== `${ref}:${offset}`)
    )
      deny()
    const files = evidence.files.slice(offset, offset + filePageSize)
    const next = offset + files.length
    return {
      artifact_id: artifactId,
      revision: evidence.revision,
      files: files.map(({ path, binary }, index) => ({
        file: offset + index,
        path,
        text: !binary,
      })),
      ...(next < evidence.files.length
        ? { next_cursor: `${ref}:${next}` }
        : {}),
    }
  }
  const entry = evidence.files[file]
  if (!entry || entry.binary || !Object.hasOwn(evidence.hashes, entry.path))
    deny()
  // Bind the model cursor to the reference/file as well as the blob page.
  const prefix = `${ref}:${file}:`
  if (cursor !== undefined && !cursor.startsWith(prefix)) deny()
  const page = readPage(ctx.state.root, evidence.hashes[entry.path] ?? deny(), {
    flow: ctx.record.flow.key,
    artifactId,
    revision: evidence.revision,
    path: entry.path,
    limit: 8192,
    cursor: cursor?.slice(prefix.length),
  })
  if (page.encoding !== 'utf8') deny()
  return {
    text: page.content,
    ...(page.nextCursor ? { next_cursor: prefix + page.nextCursor } : {}),
  }
}

export function readToolEvidence(
  ctx: ModelContext,
  displayed: ReadonlySet<string>,
  request: unknown,
) {
  active(ctx)
  if (!request || typeof request !== 'object' || Array.isArray(request)) deny()
  const { ref, file, cursor } = request as Record<string, unknown>
  if (
    Object.keys(request).some(
      (key) => !['tool', 'ref', 'file', 'cursor'].includes(key),
    ) ||
    typeof ref !== 'string' ||
    ref.length > 128 ||
    !displayed.has(ref) ||
    (file !== undefined &&
      (typeof file !== 'number' || !Number.isSafeInteger(file) || file < 0)) ||
    (cursor !== undefined &&
      (typeof cursor !== 'string' || cursor.length > 256))
  )
    deny()
  for (const [callId, refs] of currentToolEvidence(ctx)) {
    try {
      if (ref === refs.log?.ref) {
        if (file !== undefined) deny()
        return readClosedLog(
          ctx.state.root,
          ctx.run.executionId,
          callId,
          refs.log.identity,
          { after: cursor ?? `${ctx.run.executionId}:${callId}:0` },
        )
      }
      const report = refs.reports.find((item) => item.ref === ref)?.report
      if (report) return reportPage(ctx, ref, report, file, cursor)
    } catch {
      deny()
    }
  }
  deny()
}
