import type { ArtifactApi, ArtifactRef, ArtifactRevision } from '../artifacts'
import type { ExecutionState, StepDelegation } from '../execution'
import type { RepairPreview, ResultRef, ReviewApi, StepResult } from '../review'
import { begin, reachable, refresh, setRun } from './execution'
import {
  generationReport,
  modules,
  now,
  sections,
  synthesisSections,
  utilization,
} from './fixtures/uart'
import { captureSettings } from './settings'
import { fail, need, page, type State, same } from './state'
import { resolve } from './workflow'

export function updateGate(r: StepResult) {
  r.canApprove =
    !r.repairStarted &&
    !r.approval &&
    !r.blockingTickets.length &&
    !r.review.remaining
}

export function review(s: State): ReviewApi {
  const previews = new Map<string, { ticketId: string; fingerprint: string }>()
  function result(ref: Pick<ResultRef, 'stepRunId'> & { revision?: string }) {
    const item = need(s.results.find((r) => r.ref.stepRunId === ref.stepRunId))
    if (ref.revision !== undefined && item.ref.revision !== ref.revision)
      fail('CONFLICT', 'Result changed')
    return item
  }
  function record(r: StepResult) {
    const pending = s.items.filter(
      (i) => i.result.stepRunId === r.ref.stepRunId && !i.confirmedAt,
    )
    r.review.remaining = pending.length
    for (const group of r.review.byArtifact)
      group.remaining = pending.filter(
        (i) => i.artifactId === group.artifactId,
      ).length
    updateGate(r)
    s.change('review')
  }
  function plan(ticketId: string) {
    const ticket = need(s.tickets.find((t) => t.id === ticketId))
    const { feedback, context } = ticket
    const decision = feedback?.decision
    if (
      ticket.requester.type !== 'user' ||
      ticket.escalation ||
      ticket.openQuestions.some(
        (id) =>
          !s.questions.some((q) => q.id === id && q.ticketId === ticketId),
      ) ||
      s.questions.some(
        (q) => q.ticketId === ticketId && q.blocking && q.status === 'open',
      ) ||
      decision?.outcome !== 'repair' ||
      !decision.reason.trim() ||
      feedback?.repairRunId ||
      ticket.status !== 'in-progress'
    )
      fail('BLOCKED', 'No agreed repair')
    const target = result(context)
    const run = need(s.runs.find((r) => r.id === context.stepRunId))
    const record = need(
      s.executions.find((e) => e.execution.id === run.executionId),
    )
    const stepId = run.stepId
    if (
      decision.ticketId !== ticketId ||
      decision.context.stepRunId !== run.id ||
      decision.context.workId !== context.workId ||
      decision.context.revision !== context.revision ||
      target.repairStarted ||
      target.stepId !== stepId ||
      run.status === 'running' ||
      run.revision !== context.revision ||
      run.workId !== context.workId ||
      run.executionId !== ticket.executionId ||
      !same(record.execution.flow, ticket.flow) ||
      record.steps[stepId]?.currentRunId !== run.id
    )
      fail('CONFLICT', 'Repair target changed')
    const current = s.current
    const active =
      current &&
      ['running', 'waiting', 'blocked'].includes(current.execution.status)
        ? current
        : undefined
    const owner =
      active && same(active.execution.flow, ticket.flow) ? active : undefined
    const flow = active
      ? need(s.recorded.get(owner?.execution.id ?? run.executionId))
      : resolve(s, ticket.flow)
    const step = flow.stages
      .flatMap((stage) => stage.steps)
      .find((row) => row.id === stepId)
    if (!step?.tasks.length) fail('CONFLICT', 'Repair step changed')
    const authority = owner?.delegation.find((row) => row.stepId === stepId)
    let repair: RepairPreview['repair']
    if (active) {
      const { id: executionId, status } = active.execution
      const row = owner?.steps[stepId]
      repair =
        authority && row && row.status !== 'running'
          ? { kind: 'active', executionId }
          : { kind: 'blocked', executionId, status }
    } else {
      const gate = step.gate
      const grant: StepDelegation =
        gate === 'manual'
          ? { stepId, gate, approval: false, questions: false }
          : gate === 'auto'
            ? { stepId, gate, approval: true, questions: false }
            : { stepId, gate, approval: true, questions: true }
      repair = { kind: 'new', delegation: [grant] }
    }
    const downstream = reachable(flow, stepId, 'from')
    downstream.delete(stepId)
    const affectedRuns = s.runs
      .filter(
        (r) =>
          r.executionId === owner?.execution.id &&
          r.status === 'running' &&
          downstream.has(r.stepId) &&
          owner?.steps[r.stepId]?.currentRunId === r.id,
      )
      .map((r) => ({ stepId: r.stepId, stepRunId: r.id }))
    const preview = { ticketId, result: target.ref, repair, affectedRuns }
    const fingerprint = JSON.stringify({
      preview,
      ticket,
      authority,
      flow,
      settings: active ? undefined : s.settingsRevision,
    })
    return { ticket, target, run, owner, flow, preview, fingerprint }
  }
  return {
    getResult: async (ref) => result(ref),
    getChecks: async (ref) =>
      result(ref).outputs.map((out) => ({
        check: { kind: 'exists', artifact: out.artifactId, onFail: 'fail' },
        status: 'passed',
        evidence: [],
      })),
    getReviewItems: async (r) => {
      const target = result(r.result)
      return page(
        s.items.filter(
          (i) =>
            i.result.stepRunId === target.ref.stepRunId &&
            (!r.pendingOnly || !i.confirmedAt) &&
            (!r.artifactId || i.artifactId === r.artifactId),
        ),
        r,
      )
    },
    confirmAll: async (ref) => {
      const r = result(ref)
      for (const i of s.items)
        if (i.result.stepRunId === ref.stepRunId && !i.confirmedAt)
          i.confirmedAt = now
      record(r)
      return r
    },
    confirmItem: async (ref) => {
      if (s.scenario === 'review-error') fail('CONFLICT', 'Item changed')
      const r = result(ref.result)
      const item = need(
        s.items.find(
          (i) =>
            i.result.stepRunId === ref.result.stepRunId &&
            i.itemId === ref.itemId &&
            i.artifactId === ref.artifactId,
        ),
      )
      if (item.itemRevision !== ref.itemRevision)
        fail('CONFLICT', 'Item changed')
      item.confirmedAt ??= now
      record(r)
      return item
    },
    approve: async (ref) => {
      const r = result(ref)
      if (!r.canApprove) fail('BLOCKED', 'Review incomplete')
      r.approval = {
        result: r.ref,
        approvedAt: now,
        actor: 'user',
        authorization: null,
        evidence: [],
      }
      r.canApprove = false
      const run = need(s.runs.find((x) => x.id === ref.stepRunId))
      const state = need(
        s.executions.find((e) => e.execution.id === run.executionId),
      )
      need(state.steps[run.stepId]).status = 'completed'
      s.activities.push({
        id: `approved-${run.id}`,
        executionId: run.executionId,
        stepId: run.stepId,
        stepRunId: run.id,
        timestamp: now,
        level: 'info',
        message: 'Result approved',
      })
      refresh(s, state)
      s.change('review')
      return r.approval
    },
    previewRepair: async (ticketId) => {
      const { preview, fingerprint } = plan(ticketId)
      const id = s.id('repair')
      if (previews.size >= 32)
        previews.delete(previews.keys().next().value ?? '')
      previews.set(id, { ticketId, fingerprint })
      return { ...preview, id }
    },
    confirmRepair: async ({ previewId, affectedRuns: choice }) => {
      const saved = previews.get(previewId)
      if (!saved) fail('CONFLICT', 'Invalid repair preview')
      let current: ReturnType<typeof plan>
      try {
        current = plan(saved.ticketId)
        if (current.fingerprint !== saved.fingerprint)
          fail('CONFLICT', 'Repair plan changed')
      } catch {
        previews.delete(previewId)
        fail('CONFLICT', 'Repair plan changed')
      }
      const { ticket, target, run, owner, flow, preview } = current
      const { repair: route, affectedRuns } = preview
      if (route.kind === 'blocked')
        fail('BLOCKED', 'Pause the conflicting execution and preview again')
      if (
        (choice !== undefined || affectedRuns.length) &&
        choice !== 'stop' &&
        choice !== 'keep_running'
      )
        fail('VALIDATION_ERROR', 'Choose how to handle affected steps')
      previews.delete(previewId)
      let state: ExecutionState
      if (route.kind === 'new') {
        const id = s.id('execution')
        const stepId = run.stepId
        state = {
          execution: {
            id,
            flow: ticket.flow,
            mode: 'default',
            scope: { type: 'from-to', from: stepId, to: stepId },
            status: 'running',
            startedAt: now,
            finishedAt: null,
            progress: {
              total: 1,
              completed: 0,
              running: 0,
              waiting: 0,
              blocked: 0,
              failed: 0,
              pending: 1,
              paused: 0,
              skipped: 0,
            },
          },
          steps: {
            [stepId]: {
              status: 'pending',
              freshness: 'missing',
              currentRunId: null,
              reused: false,
            },
          },
          delegation: route.delegation,
        }
        captureSettings(s, id)
        s.recorded.set(id, structuredClone(flow))
        s.executions.unshift(state)
      } else state = need(owner)
      target.repairStarted = true
      updateGate(target)
      if (choice === 'stop')
        for (const a of affectedRuns)
          setRun(s, need(s.runs.find((x) => x.id === a.stepRunId)), 'skipped')
      const repair = begin(s, state, target.stepId, 'running', run)
      need(ticket.feedback).repairRunId = repair.id
      refresh(s)
      s.change('tickets', 'review')
      return {
        ticketId: ticket.id,
        original: target.ref,
        executionId: state.execution.id,
        stepRunId: repair.id,
      }
    },
  }
}
export function artifacts(s: State): ArtifactApi {
  function lookup(r: ArtifactRef) {
    const out = need(
      s.results.find((item) =>
        item.outputs.some(
          (o) =>
            same(o.flow, r.flow) &&
            o.revision === r.revision &&
            o.artifactId === r.artifactId,
        ),
      ),
    )
    const run = need(s.runs.find((x) => x.id === out.ref.stepRunId))
    const artifact = need(
      s.fixture.resolved.artifacts.find((a) => a.id === r.artifactId),
    )
    const files = artifact.paths.map((path) => ({
      path,
      size: content(path, r.artifactId).length,
      binary: path.endsWith('.bin'),
    }))
    return { run, files, artifact }
  }
  function content(path: string, id: string) {
    if (id === 'report' && s.flowDemo) return generationReport
    if (id === 'metrics') return JSON.stringify({ modules }, null, 2)
    if (id === 'utilization') return JSON.stringify({ modules: utilization })
    if (path.endsWith('empty.txt')) return ''
    if (path.endsWith('uart.v'))
      return Array.from(
        { length: 120 },
        (_, i) => `assign out_${i} = data[${i}];`,
      ).join('\n')
    if ((id === 'spec' || id === 'synth') && s.flowDemo)
      return (id === 'synth' ? synthesisSections : sections)
        .map(({ id, level, title, content }) => {
          const heading = `${'#'.repeat(level)} ${title}`
          return content
            ? `<!-- section: ${id} -->\n${heading}\n\n${content}`
            : heading
        })
        .join('\n\n')
    if (path === 'rtl/uart_tx.sv')
      return 'module uart_tx(input logic data, output logic tx);\n  assign tx = data;\nendmodule\n'
    if (path === 'rtl/uart_rx.sv')
      return 'module uart_rx(input logic rx, output logic data);\n  assign data = rx;\nendmodule\n'
    if (path === 'rtl/uart.sv')
      return 'module uart(input logic clk, rx, output logic tx);\n  assign tx = rx;\nendmodule\n'
    return `# UART ${id}\n\n8N1, 115200 baud.\n`
  }
  const revision: ArtifactApi['getRevision'] = async (r) => {
    const { run, files } = lookup(r)
    if (r.context.kind === 'worktree' && r.context.workId !== run.workId)
      fail('NOT_FOUND', 'Wrong worktree')
    return {
      flow: r.flow,
      artifactId: r.artifactId,
      revision: r.revision,
      context: r.context,
      createdAt: now,
      files,
      freshness: 'fresh',
      origin: 'step',
      workId: run.workId,
      stepRunId: run.id,
      usable: true,
    }
  }
  return {
    getRevision: revision,
    listRevisions: async (r) => {
      const rows: ArtifactRevision[] = []
      for (const item of s.results)
        for (const o of item.outputs)
          if (
            o.artifactId === r.artifactId &&
            same(o.flow, r.flow) &&
            (r.context.kind === 'target' ||
              lookup(o).run.workId === r.context.workId)
          )
            rows.push(await revision({ ...o, context: r.context }))
      return page(rows, r)
    },
    getFileContent: async (r) => {
      const { files } = lookup(r)
      if (!files.some((file) => file.path === r.path))
        fail('NOT_FOUND', 'File missing')
      return { encoding: 'utf8', content: content(r.path, r.artifactId) }
    },
    getDiff: async (r) => {
      lookup({ ...r, revision: r.from })
      lookup({ ...r, revision: r.to })
      return page([])
    },
    getOutputView: async (r) => {
      const { files, run, artifact } = lookup(r)
      if (run.id !== r.stepRunId) fail('CONFLICT', 'Run changed')
      if (r.path !== undefined && !files.some((file) => file.path === r.path))
        fail('NOT_FOUND', 'File missing')
      const title = artifact.view?.title || r.artifactId
      if (artifact.view?.kind === 'sections')
        return {
          kind: 'sections',
          title,
          sections: page(
            artifact.id === 'synth' ? synthesisSections : sections,
            r,
          ),
        }
      if (artifact.view?.kind === 'table')
        return {
          kind: 'table',
          title,
          columns: artifact.view.columns,
          rows: page(
            (artifact.id === 'utilization' ? utilization : modules).map(
              (values) => ({
                id: values.module,
                revision: r.revision,
                values,
              }),
            ),
            artifact.id === 'utilization' ? { ...r, limit: 10 } : r,
          ),
        }
      if (artifact.view?.kind === 'files')
        return { kind: 'files', files: page(files, r), title }
      return { kind: 'document', file: need(files[0]), title }
    },
    listManualEdits: async () => page([]),
    confirmManualEdit: async () => fail('NOT_FOUND', 'No pending edits'),
  }
}
