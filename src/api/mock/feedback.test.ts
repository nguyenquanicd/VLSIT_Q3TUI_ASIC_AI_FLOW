import { expect, test } from 'bun:test'
import { createMockLauncher } from './index'
import { need } from './state'

async function setup() {
  const launcher = createMockLauncher('flow-tree')
  const c = await launcher.openProject('/demo')
  const execution = need((await c.getSnapshot()).execution)
  const run = await c.execution.getStepRun(
    need(execution.steps['rtl.generate']?.currentRunId),
  )
  const context = {
    stepRunId: run.id,
    workId: run.workId,
    revision: run.revision,
  }
  const result = await c.review.getResult(context)
  const output = need(result.outputs.find((o) => o.artifactId === 'generate'))
  const request = {
    context,
    target: {
      kind: 'output',
      artifactId: output.artifactId,
      artifactRevision: output.revision,
      path: 'rtl/uart.sv',
    },
    selection: { kind: 'lines', first: 1, last: 2 },
    content: 'Check reset.',
    intent: 'request_changes',
  } as const
  return { launcher, c, context, request, result }
}

test('Feedback blocks only the gate and no-change acceptance preserves the run', async () => {
  const { c, context, request, result } = await setup()
  const page = await c.review.getReviewItems({ result: result.ref, limit: 1 })
  expect(page.nextCursor).toBeDefined()
  const first = need(page.items[0])
  const ticket = await c.tickets.createFeedback({
    ...request,
    target: {
      kind: 'output',
      artifactId: first.artifactId,
      artifactRevision: need(
        result.outputs.find((o) => o.artifactId === first.artifactId),
      ).revision,
      path: first.path,
      item: { itemId: first.itemId, itemRevision: first.itemRevision },
    },
    selection: undefined,
  })
  expect(ticket.blocking).toBe(true)
  expect(
    (await c.review.getReviewItems({ result: result.ref })).items[0]?.tickets,
  ).toEqual([ticket.id])
  await c.review.confirmItem(first)
  expect(
    (await c.review.getReviewItems({ result: result.ref, pendingOnly: true }))
      .items,
  ).toHaveLength(2)
  const all = await c.review.confirmAll(result.ref)
  expect(all.review.byArtifact).toEqual([
    { artifactId: 'metrics', total: 3, remaining: 0 },
  ])
  expect(all.approval).toBeNull()
  await expect(c.review.approve(result.ref)).rejects.toMatchObject({
    code: 'BLOCKED',
  })
  await expect(c.review.previewRepair(ticket.id)).rejects.toMatchObject({
    code: 'BLOCKED',
  })
  const decision = {
    ticketId: ticket.id,
    context,
    outcome: 'no_change',
    reason: 'The row matches the specification.',
  } as const
  expect((await c.tickets.decideFeedback(decision)).status).toBe('done')
  expect((await c.tickets.getResolution(ticket.id))?.summary).toBe(
    decision.reason,
  )
  expect(
    (await c.tickets.listMessages({ ticketId: ticket.id })).items.map(
      (m) => m.content,
    ),
  ).toEqual([request.content, decision.reason])
  expect(
    (await c.getSnapshot()).execution?.steps['rtl.generate']?.currentRunId,
  ).toBe(context.stepRunId)
  await c.review.approve(result.ref)
})

test('Discuss starts repair only after a decision, preview and explicit confirmation', async () => {
  const { c, request, context } = await setup()
  const t = await c.tickets.createFeedback({ ...request, intent: 'discuss' })
  expect(t.blocking).toBe(false)
  expect(t.feedback?.selection).toEqual(request.selection)
  await c.tickets.decideFeedback({
    ticketId: t.id,
    context,
    outcome: 'repair',
    reason: 'Add reset.',
  })
  const p = await c.review.previewRepair(t.id)
  expect(p.affectedRuns.length).toBeGreaterThan(0)
  await expect(
    c.review.confirmRepair({ previewId: p.id }),
  ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
  expect(
    (await c.getSnapshot()).execution?.steps['rtl.generate']?.currentRunId,
  ).toBe(context.stepRunId)
  const repair = await c.review.confirmRepair({
    previewId: p.id,
    affectedRuns: 'keep_running',
  })
  expect((await c.tickets.getTicket(t.id)).feedback?.repairRunId).toBe(
    repair.stepRunId,
  )
  expect((await c.execution.getStepRun(repair.stepRunId)).workId).toBe(
    context.workId,
  )
  await expect(
    c.review.confirmRepair({ previewId: p.id, affectedRuns: 'stop' }),
  ).rejects.toMatchObject({ code: 'CONFLICT' })
})

test('Feedback checks scope, blocking overrides, obsolete previews and observer access', async () => {
  const { c, launcher, context, request, result } = await setup()
  const observer = await launcher.openProject('/demo')
  await expect(observer.tickets.createFeedback(request)).rejects.toThrow()
  await expect(observer.review.confirmAll(result.ref)).rejects.toThrow()
  await expect(
    c.review.confirmAll({ ...result.ref, revision: 'stale' }),
  ).rejects.toMatchObject({ code: 'CONFLICT' })
  await expect(
    c.tickets.createFeedback({
      ...request,
      selection: { kind: 'lines', first: 3, last: 99 },
    }),
  ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
  await expect(
    c.tickets.createFeedback({
      ...request,
      context: { ...context, workId: 'other' },
    }),
  ).rejects.toMatchObject({ code: 'CONFLICT' })
  const t = await c.tickets.createFeedback({ ...request, blocking: false })
  expect(t.blocking).toBe(false)
  const task = need(
    (await c.execution.listInvocations({ stepRunId: context.stepRunId }))
      .items[0],
  )
  const log = await c.tickets.createFeedback({
    ...request,
    target: { kind: 'log', invocationId: task.id },
    selection: { kind: 'text', text: 'UART' },
    intent: 'discuss',
    blocking: true,
  })
  expect(log.blocking).toBe(true)
  await c.tickets.decideFeedback({
    ticketId: t.id,
    context,
    outcome: 'repair',
    reason: 'Agreed.',
  })
  const preview = await c.review.previewRepair(t.id)
  launcher.control().finishRun(need(preview.affectedRuns[0]).stepRunId)
  await expect(
    c.review.confirmRepair({ previewId: preview.id, affectedRuns: 'stop' }),
  ).rejects.toMatchObject({ code: 'CONFLICT' })
})
