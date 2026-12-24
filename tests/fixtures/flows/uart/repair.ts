import { execFileSync } from 'node:child_process'
import { until } from '../../../integration/runtime-fixture'
import { openUartAuthoringProject } from './authoring'

export async function openUartRepairProject() {
  const project = await openUartAuthoringProject('published-repair')
  const { client, state } = project
  try {
    const current = (await client.getSnapshot()).execution
    const originalId = current?.steps['rtl.spec']?.currentRunId
    if (!current || !originalId) throw Error('Missing Specification run')
    const result = await client.review.getResult({ stepRunId: originalId })
    await client.review.approve(result.ref)
    const original = await client.execution.getStepRun(originalId)
    await until(() =>
      state.tools.live().some((call) => call.stepId === 'rtl.generate'),
    )
    const generationId = (await client.getSnapshot()).execution?.steps[
      'rtl.generate'
    ]?.currentRunId
    if (
      !generationId ||
      (await client.execution.getStepRun(generationId)).workId ===
        original.workId
    )
      throw Error('Expected Generation to run in independent work')
    const published = execFileSync('git', ['show', 'HEAD:spec.md'], {
      cwd: project.root,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        HOME: project.home,
        GIT_CONFIG_NOSYSTEM: '1',
      },
    })
    if (published !== '# Specification\n')
      throw Error('Expected the original Specification on the target')
    const context = {
      stepRunId: originalId,
      workId: original.workId,
      revision: original.revision,
    }
    const ticket = await client.tickets.createFeedback({
      context,
      target: { kind: 'step' },
      intent: 'discuss',
      content: 'Recheck the Specification',
    })
    await client.tickets.decideFeedback({
      ticketId: ticket.id,
      context,
      outcome: 'repair',
      reason: 'Verify the revised Specification',
    })
    const plan = await client.review.previewRepair(ticket.id)
    const repair = await client.review.confirmRepair({
      previewId: plan.id,
      affectedRuns: 'keep_running',
    })
    await until(() =>
      state.executions
        .get(repair.executionId)
        .runs.some(
          (run) => run.id === repair.stepRunId && run.status === 'waiting',
        ),
    )
    const replacement = await client.execution.getStepRun(repair.stepRunId)
    if (replacement.workId === original.workId)
      throw Error('Expected separate worktrees')
    return { ...project, original, replacement }
  } catch (error) {
    await project[Symbol.asyncDispose]()
    throw error
  }
}
