import type { ArtifactRef } from '../../src/api/artifacts'
import type { ProjectClient } from '../../src/api/client'
import type { ResultRef, ReviewItemRef } from '../../src/api/review'

// Compile-only examples for the artifact inspector and review actions.
export async function compareContexts(client: ProjectClient, ref: ArtifactRef) {
  const target = await client.artifacts.getRevision({
    ...ref,
    context: { kind: 'target' },
  })
  if (target.origin === 'failed_attempt') {
    const usable: false = target.usable
    return { usable }
  }
  if (!target.workId) return
  const worktree = await client.artifacts.getRevision({
    ...ref,
    context: { kind: 'worktree', workId: target.workId },
  })
  return { target: target.freshness, worktree: worktree.freshness }
}

export async function inspectTable(
  client: ProjectClient,
  artifact: ArtifactRef,
  result: ResultRef,
) {
  const view = await client.artifacts.getOutputView({
    ...artifact,
    stepRunId: result.stepRunId,
  })
  if (view.kind !== 'table') return
  return view.rows.items.map(
    (row): ReviewItemRef => ({
      result,
      artifactId: artifact.artifactId,
      itemId: row.id,
      itemRevision: row.revision,
    }),
  )
}

export async function prepareRepair(client: ProjectClient, ticketId: string) {
  const preview = await client.review.previewRepair(ticketId)
  if (preview.repair.kind === 'blocked') return preview.repair
  return (affectedRuns: 'stop' | 'keep_running') =>
    client.review.confirmRepair({ previewId: preview.id, affectedRuns })
}

export async function invalidActions(
  client: ProjectClient,
  ref: ArtifactRef,
  result: ResultRef,
) {
  // @ts-expect-error Freshness requires a checkout context.
  await client.artifacts.getRevision(ref)
  // @ts-expect-error The selected diff revision is required.
  await client.artifacts.confirmManualEdit({
    id: 'edit-1',
    action: 'import',
    paths: ['core.sv'],
  })
  // @ts-expect-error Approval must target the displayed result revision.
  await client.review.approve({ stepRunId: result.stepRunId })
  // @ts-expect-error Confirmation must include the item's content revision.
  await client.review.confirmItem({
    result,
    artifactId: ref.artifactId,
    itemId: 'row-1',
  })
  const request = { target: result, feedback: 'Fix timing.' }
  // @ts-expect-error A feedback message cannot authorize a repair.
  await client.review.confirmRepair(request)
}
