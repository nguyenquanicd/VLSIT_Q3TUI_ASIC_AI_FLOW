import type {
  ArtifactApi,
  ArtifactContext,
  ArtifactKey,
  ConfirmManualEditRequest,
  ManualEdit,
} from '../../api/artifacts'
import type { FlowKey, PageRequest } from '../../api/common'
import { ApiError } from '../../api/error'
import type { ResultRef, ReviewApi } from '../../api/review'

interface ResultService {
  review: Omit<ReviewApi, 'previewRepair' | 'confirmRepair'>
  artifacts: ArtifactApi
}

function invalid(): never {
  throw new ApiError('VALIDATION_ERROR', 'Invalid artifact or review request.')
}

function fields(input: unknown, ...allowed: string[]): Record<string, unknown> {
  if (
    !input ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    Object.keys(input).some((key) => !allowed.includes(key))
  )
    invalid()
  return input as Record<string, unknown>
}

function text(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0'))
    invalid()
  return value
}

function filePath(value: unknown) {
  const path = text(value)
  if (
    /^(?:[a-z]:|[/\\])/i.test(path) ||
    path.split(/[/\\]/).some((part) => part === '..' || part === '.' || !part)
  )
    invalid()
  return path
}

function flowKey(value: unknown): FlowKey {
  const flow = fields(value, 'id', 'source', 'kind')
  if (flow.kind !== undefined && flow.kind !== 'flow') invalid()
  const id = text(flow.id)
  const { kind, siteId } = fields(flow.source, 'kind', 'siteId')
  if (kind === 'site') return { id, source: { kind, siteId: text(siteId) } }
  if ((kind === 'user' || kind === 'project') && siteId === undefined)
    return { id, source: { kind } }
  return invalid()
}

function context(value: unknown): ArtifactContext {
  const { kind, workId } = fields(value, 'kind', 'workId')
  if (kind === 'worktree') return { kind, workId: text(workId) }
  if (kind === 'target' && workId === undefined) return { kind }
  return invalid()
}

function page(
  { cursor, limit }: Record<string, unknown>,
  maxLimit = 500,
): PageRequest {
  const result: PageRequest = {}
  if (cursor !== undefined) result.cursor = text(cursor)
  if (limit !== undefined) {
    if (
      typeof limit !== 'number' ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > maxLimit
    )
      invalid()
    result.limit = limit
  }
  return result
}

function resultRef(value: unknown): ResultRef {
  const ref = fields(value, 'stepRunId', 'revision')
  return { stepRunId: text(ref.stepRunId), revision: text(ref.revision) }
}

function artifactKey(input: Record<string, unknown>) {
  return { flow: flowKey(input.flow), artifactId: text(input.artifactId) }
}

const paging = ['cursor', 'limit']
const artifact = ['flow', 'artifactId']

// Match the private file exclusions used when capturing artifact evidence.
const privateName =
  /^(?:\.git|\.q3studio|\.ssh|\.aws|\.env(?:\..*)?|\.netrc|\.npmrc|credentials(?:\.json)?|id_(?:rsa|ed25519|ecdsa)|.*\.(?:pem|p12|pfx|key))$/i

function manualPath(value: unknown) {
  const path = filePath(value)
  if (
    /[\\:\r\n]/.test(path) ||
    path.split('/').some((part) => privateName.test(part))
  )
    invalid()
  return path
}

function manualDecision(input: unknown): ConfirmManualEditRequest {
  const r = fields(input, 'id', 'revision', 'action', 'paths')
  const id = text(r.id)
  const revision = text(r.revision)
  const { action, paths } = r
  if (action === 'leave_pending' || action === 'use_committed') {
    if (Object.hasOwn(r, 'paths')) invalid()
    return { id, revision, action }
  }
  if (action !== 'commit' && action !== 'import' && action !== 'move') invalid()
  if (
    !Array.isArray(paths) ||
    !paths.length ||
    new Set(paths).size !== paths.length
  )
    invalid()
  return {
    id,
    revision,
    action,
    paths: [manualPath(paths[0]), ...paths.slice(1).map(manualPath)],
  }
}

function publicKey({
  flow: { id, source },
  artifactId,
}: ArtifactKey): ArtifactKey {
  const origin: FlowKey['source'] =
    source.kind === 'site'
      ? { kind: source.kind, siteId: source.siteId }
      : { kind: source.kind }
  return { flow: { id, source: origin }, artifactId }
}

function publicEdit({
  id,
  revision,
  source,
  artifacts,
  changes,
  affectedSteps,
}: ManualEdit): ManualEdit {
  return {
    id,
    revision,
    source:
      source.kind === 'target'
        ? { kind: 'target' }
        : { kind: 'worktree', workId: source.workId },
    artifacts: artifacts.map(publicKey),
    changes: changes.map(({ path, change, patch }) => ({
      path: manualPath(path),
      change,
      patch,
    })),
    affectedSteps,
  }
}

/** IPC and dispatch check client access before handing off commands. */
export async function resultRequest(
  route: string,
  input: unknown,
  service: ResultService,
): Promise<unknown> {
  switch (route) {
    case 'GET /artifacts/listManualEdits': {
      const request =
        input === undefined ? undefined : page(fields(input, ...paging))
      const { items, nextCursor } =
        await service.artifacts.listManualEdits(request)
      return {
        items: items.map(publicEdit),
        ...(nextCursor === undefined ? {} : { nextCursor }),
      }
    }
    case 'POST /artifacts/confirmManualEdit': {
      const refs = await service.artifacts.confirmManualEdit(
        manualDecision(input),
      )
      return refs.map((ref) => ({ ...publicKey(ref), revision: ref.revision }))
    }
    case 'GET /artifacts/getRevision': {
      const r = fields(input, ...artifact, 'revision', 'context')
      return service.artifacts.getRevision({
        ...artifactKey(r),
        revision: text(r.revision),
        context: context(r.context),
      })
    }
    case 'GET /artifacts/listRevisions': {
      const r = fields(input, ...artifact, 'context', ...paging)
      return service.artifacts.listRevisions({
        ...artifactKey(r),
        context: context(r.context),
        ...page(r),
      })
    }
    case 'GET /artifacts/getFileContent': {
      const r = fields(input, ...artifact, 'revision', 'path', ...paging)
      // Evidence reads cap bytes independently of the item count used for pages.
      return service.artifacts.getFileContent({
        ...artifactKey(r),
        revision: text(r.revision),
        path: filePath(r.path),
        ...page(r, Number.MAX_SAFE_INTEGER),
      })
    }
    case 'GET /artifacts/getDiff': {
      const r = fields(input, ...artifact, 'from', 'to', ...paging)
      return service.artifacts.getDiff({
        ...artifactKey(r),
        from: text(r.from),
        to: text(r.to),
        ...page(r),
      })
    }
    case 'GET /artifacts/getOutputView': {
      const r = fields(
        input,
        ...artifact,
        'revision',
        'stepRunId',
        'path',
        ...paging,
      )
      return service.artifacts.getOutputView({
        ...artifactKey(r),
        revision: text(r.revision),
        stepRunId: text(r.stepRunId),
        ...(r.path === undefined ? {} : { path: filePath(r.path) }),
        ...page(r),
      })
    }
    case 'GET /review/getResult': {
      const r = fields(input, 'stepRunId', 'revision')
      return service.review.getResult(
        r.revision === undefined
          ? { stepRunId: text(r.stepRunId) }
          : resultRef(r),
      )
    }
    case 'GET /review/getChecks':
      return service.review.getChecks(resultRef(input))
    case 'GET /review/getReviewItems': {
      const r = fields(input, 'result', 'artifactId', 'pendingOnly', ...paging)
      if (r.pendingOnly !== undefined && typeof r.pendingOnly !== 'boolean')
        invalid()
      return service.review.getReviewItems({
        result: resultRef(r.result),
        ...page(r),
        ...(r.artifactId === undefined
          ? {}
          : { artifactId: text(r.artifactId) }),
        ...(r.pendingOnly === undefined ? {} : { pendingOnly: r.pendingOnly }),
      })
    }
    case 'POST /review/confirmItem': {
      const r = fields(input, 'result', 'artifactId', 'itemId', 'itemRevision')
      return service.review.confirmItem({
        result: resultRef(r.result),
        artifactId: text(r.artifactId),
        itemId: text(r.itemId),
        itemRevision: text(r.itemRevision),
      })
    }
    case 'POST /review/confirmAll':
      return service.review.confirmAll(resultRef(input))
    case 'POST /review/approve':
      return service.review.approve(resultRef(input))
    default:
      throw new ApiError('NOT_FOUND', 'Unknown artifact or review operation.')
  }
}
