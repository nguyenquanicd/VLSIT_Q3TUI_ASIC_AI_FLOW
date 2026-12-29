import type { Database } from 'bun:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { isAssistantModelRef, isReasoningVariant } from '../../api/assistant'
import type { FlowKey } from '../../api/common'
import { ApiError } from '../../api/error'
import type { HeldModelRequest } from '../../api/settings'
import type { StepInstanceId } from '../../api/workflow'
import type { StepWebBinding } from './step-web-store'

type NativeRead = { callId: string; path: string }
export type NativeWeb =
  | { callId: string; kind: 'search'; query: string }
  | { callId: string; kind: 'fetch'; url: string }

type Exchange = {
  prompt: string
  text: string
  nativeRead?: NativeRead
  nativeWeb?: NativeWeb
  webBinding?: StepWebBinding
  feedback?: unknown
  questionId?: string
  receipt?: ScopeReceipt
}

type ScopeReceipt = {
  version: 1
  scope: string
  lineage: string
  findings?: string
}

export type FindingOrigin = {
  step_session_id: string
  step: StepInstanceId
  flow_execution_id: string
  step_run_id: string
  invocation_id: string
  task_id: string
  run_entry: string
  worktree_id: string
  origin_head_revision: string
  completed_at: string
}

type Finding = FindingOrigin & { response: string }
export const maxFindingBytes = 4096

function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

export function findingsDigest(value: unknown) {
  return value === undefined ? undefined : digest(value)
}

// Capture direct scope and ordered dependencies before followUp scrubs the
// outbound prompt. The receipt carries neither content nor provider identity.
export function scopeReceipt(prompt: string): ScopeReceipt | undefined {
  try {
    const input = JSON.parse(prompt)
    if (
      !input ||
      typeof input.step_session_id !== 'string' ||
      !input.workspace ||
      !input.access ||
      !input.assignment ||
      !Array.isArray(input.evidence) ||
      (input.history !== undefined && !Array.isArray(input.history))
    )
      return
    return {
      version: 1,
      scope: digest([
        input.step_session_id,
        input.kind,
        input.step,
        input.work_id,
        input.flow_execution_id,
        input.workspace,
        input.access,
        input.assignment,
        input.continuation,
        input.evidence,
      ]),
      lineage: digest(input.history ?? []),
      ...(input.historical_findings !== undefined && {
        findings: findingsDigest(input.historical_findings),
      }),
    }
  } catch {
    return
  }
}

export function matchesScopeReceipt(
  receipt: ScopeReceipt | undefined,
  prompt: string,
  replay: unknown[],
) {
  const active = scopeReceipt(prompt)
  return (
    !!active &&
    receipt?.version === active.version &&
    receipt.scope === active.scope &&
    receipt.lineage === digest(replay) &&
    receipt.findings === active.findings
  )
}

export interface ModelCheckpoint {
  invocationId: string
  stepRunId: string
  requestId: string
  connectionId: string
  modelId: string
  variant?: string
  /** The captured default, saved before the first overridden attempt. */
  defaultSelection?: { connectionId: string; modelId: string }
  retries: number
  held?: HeldModelRequest
  turnWindow?: { completed: number; invalidBranches: number }
  turnLimit?: 'completed_turns' | 'invalid_branches'
  repairFindingsDigest?: string
  history?: Exchange[]
  prompt?: string
  text?: string
  nativeRead?: NativeRead
  nativeWeb?: NativeWeb
  webBinding?: StepWebBinding
  next?: string
  responseBinding?: string
  completedFinding?: { value: Finding; binding: string; webEligible?: true }
}

// Bind a newly received reply to its exact prompt, scoped dependencies and
// source checkpoint. A pre-existing reply without this mark is not a source.
export function responseBinding(checkpoint: ModelCheckpoint) {
  const { prompt, text, nativeRead, invocationId, stepRunId, requestId } =
    checkpoint
  if (
    !prompt ||
    typeof text !== 'string' ||
    nativeRead !== undefined ||
    checkpoint.nativeWeb !== undefined ||
    checkpoint.webBinding !== undefined
  )
    return
  const receipt = scopeReceipt(prompt)
  if (!receipt) return
  return digest([
    'ordinary-step-response-v1',
    invocationId,
    stepRunId,
    requestId,
    receipt,
    prompt,
    text,
    checkpoint.history ?? [],
  ])
}

function boundedResponse(response: unknown): response is string {
  return (
    typeof response === 'string' &&
    Buffer.byteLength(response) <= maxFindingBytes &&
    !!response.trim()
  )
}

function boundFinding(
  checkpoint: ModelCheckpoint,
  value: Finding,
  webEligible: boolean,
) {
  const proof = responseBinding(checkpoint)
  if (!proof || checkpoint.responseBinding !== proof) return
  return digest([
    'ordinary-step-finding-v1',
    proof,
    checkpoint.next,
    value,
    ...(webEligible ? ['web-eligible'] : []),
  ])
}

export function completedFinding(
  checkpoint: ModelCheckpoint,
  origin: FindingOrigin,
) {
  const saved = checkpoint.completedFinding
  const response = saved?.value?.response
  if (!boundedResponse(response)) return
  // Rebuild the projection from verified source identifiers. Never project
  // extra fields (or trust identifiers) from a stored finding.
  const value = { ...origin, response }
  const binding = boundFinding(checkpoint, value, saved?.webEligible === true)
  if (binding && binding === saved?.binding) return value
}

export type StepModelSelection = { model: string; variant: string | null }
export type StepWebDecision = 'allow' | 'offline'

function stepFlowKey(flow: FlowKey) {
  return JSON.stringify([
    flow.source.kind,
    flow.source.kind === 'site' ? flow.source.siteId : null,
    flow.id,
  ])
}

export class ModelStore {
  constructor(private readonly db: Database) {}

  atomic<T>(fn: () => T): T {
    return this.db.transaction(fn).immediate()
  }

  stepSelection(executionId: string, stepId: StepInstanceId) {
    return this.db
      .query<StepModelSelection, [string, string]>(
        'SELECT model, variant FROM step_model_selections WHERE execution_id = ? AND step_id = ?',
      )
      .get(executionId, stepId)
  }

  setStepSelection(
    executionId: string,
    stepId: StepInstanceId,
    selection: StepModelSelection | null,
  ): void {
    const parts = typeof stepId === 'string' ? stepId.split('.') : []
    if (
      typeof executionId !== 'string' ||
      !executionId.trim() ||
      parts.length !== 2 ||
      parts.some((part) => !part.trim()) ||
      (selection !== null &&
        (!selection ||
          Object.keys(selection).length !== 2 ||
          !isAssistantModelRef(selection.model) ||
          (selection.variant !== null &&
            !isReasoningVariant(selection.variant))))
    )
      throw new ApiError('VALIDATION_ERROR', 'Invalid STEP model selection.')
    if (selection === null) {
      this.db.run(
        'DELETE FROM step_model_selections WHERE execution_id = ? AND step_id = ?',
        [executionId, stepId],
      )
      return
    }
    this.db.run(
      `INSERT INTO step_model_selections (execution_id, step_id, model, variant)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (execution_id, step_id) DO UPDATE
         SET model = excluded.model, variant = excluded.variant`,
      [executionId, stepId, selection.model, selection.variant],
    )
  }

  findStepSession(flow: FlowKey, stepId: StepInstanceId) {
    return this.db
      .query<{ id: string }, [string, string]>(
        'SELECT id FROM step_sessions WHERE flow_key = ? AND step_id = ?',
      )
      .get(stepFlowKey(flow), stepId)?.id
  }

  stepSession(flow: FlowKey, stepId: StepInstanceId): string {
    const find = () => this.findStepSession(flow, stepId)
    return (
      find() ??
      this.atomic(() => {
        const existing = find()
        if (existing) return existing
        const id = randomUUID()
        this.db.run(
          'INSERT INTO step_sessions (flow_key, step_id, id) VALUES (?, ?, ?)',
          [stepFlowKey(flow), stepId, id],
        )
        return id
      })
    )
  }

  stepWebDecision(sessionId: string, executionId: string) {
    return this.db
      .query<{ decision: StepWebDecision }, [string, string]>(
        `SELECT decision FROM step_web_decisions
         WHERE step_session_id = ? AND (execution_id = ? OR decision = 'allow')
         ORDER BY (decision = 'offline') DESC LIMIT 1`,
      )
      .get(sessionId, executionId)?.decision
  }

  recordStepWebDecision(
    sessionId: string,
    executionId: string,
    decision: StepWebDecision,
  ): void {
    this.db.run(
      `INSERT INTO step_web_decisions (step_session_id, execution_id, decision)
       VALUES (?, ?, ?)`,
      [sessionId, executionId, decision],
    )
  }

  get(invocationId: string): ModelCheckpoint | undefined {
    const row = this.db
      .query<{ record: string }, [string]>(
        'SELECT record FROM model_checkpoints WHERE id = ?',
      )
      .get(invocationId)
    return row ? JSON.parse(row.record) : undefined
  }

  put(checkpoint: ModelCheckpoint): void {
    this.db.run(
      'INSERT INTO model_checkpoints(id,record) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET record=excluded.record',
      [checkpoint.invocationId, JSON.stringify(checkpoint)],
    )
  }

  *findingCandidates(sessionId: string, before: string) {
    const rows = this.db
      .query<{ id: string; record: string }, [string, string]>(
        `SELECT id, record FROM model_checkpoints
         WHERE json_extract(record, '$.completedFinding.value.step_session_id') = ?
           AND json_extract(record, '$.completedFinding.value.completed_at') <= ?
         ORDER BY json_extract(record, '$.completedFinding.value.completed_at') DESC, id DESC
         LIMIT 32`,
      )
      .all(sessionId, before)
    for (const { id, record } of rows) {
      const checkpoint: ModelCheckpoint = JSON.parse(record)
      if (checkpoint.invocationId === id) yield checkpoint
    }
  }

  rememberFinding(
    origin: FindingOrigin,
    text: string,
    response: string,
    webEligible = false,
  ): void {
    if (!boundedResponse(response)) return
    const checkpoint = this.get(origin.invocation_id)
    if (
      !checkpoint ||
      checkpoint.invocationId !== origin.invocation_id ||
      checkpoint.stepRunId !== origin.step_run_id ||
      checkpoint.text !== text ||
      checkpoint.completedFinding ||
      !checkpoint.prompt
    )
      return
    const value = { ...origin, response }
    const binding = boundFinding(checkpoint, value, webEligible)
    if (!binding) return
    const prompt = JSON.parse(checkpoint.prompt)
    if (
      prompt?.kind !== 'invocation' ||
      prompt.step_session_id !== origin.step_session_id ||
      prompt.step !== origin.step ||
      prompt.flow_execution_id !== origin.flow_execution_id ||
      prompt.work_id !== origin.worktree_id ||
      prompt.workspace?.worktree_id !== origin.worktree_id ||
      prompt.workspace?.head_revision !== origin.origin_head_revision ||
      prompt.assignment?.step_run_id !== origin.step_run_id ||
      prompt.assignment?.invocation_id !== origin.invocation_id ||
      prompt.assignment?.task_id !== origin.task_id ||
      prompt.assignment?.run_entry !== origin.run_entry ||
      prompt.assignment?.ticket_id !== undefined ||
      prompt.continuation !== undefined
    )
      return
    checkpoint.completedFinding = {
      value,
      binding,
      ...(webEligible && { webEligible: true }),
    }
    this.put(checkpoint)
  }

  retry(requestId: string): string {
    return this.atomic(() => {
      const row = this.db
        .query<{ record: string }, [string]>(
          "SELECT record FROM model_checkpoints WHERE json_extract(record, '$.requestId') = ?",
        )
        .get(requestId)
      if (!row) throw new ApiError('NOT_FOUND', 'Unknown model request.')
      const checkpoint: ModelCheckpoint = JSON.parse(row.record)
      const action = checkpoint.held?.action
      if (!action || !['retry', 'reconnect', 'select_model'].includes(action))
        throw new ApiError(
          'BLOCKED',
          'The model request is not waiting for authorization.',
        )
      if (action === 'select_model') {
        checkpoint.connectionId = ''
        checkpoint.modelId = ''
        delete checkpoint.variant
        delete checkpoint.defaultSelection
      }
      if (action === 'retry' && checkpoint.turnLimit) {
        delete checkpoint.turnLimit
        delete checkpoint.turnWindow
        // The hold was not a provider attempt. Its authorization must not
        // also apply to a later provider hold on the continuation.
        checkpoint.requestId = randomUUID()
      }
      delete checkpoint.held
      this.put(checkpoint)
      return checkpoint.invocationId
    })
  }

  choice(invocationId: string): string | undefined {
    return this.get(invocationId)?.next
  }

  history(invocationId: string): Exchange[] {
    return this.get(invocationId)?.history ?? []
  }

  followUp(
    invocationId: string,
    feedback?: unknown,
    questionId?: string,
    kind?: 'invalid_branch',
  ): void {
    this.advance(invocationId, feedback, questionId, kind)
  }

  followUpNative(
    invocationId: string,
    requestId: string,
    call: NativeRead,
    feedback: { result: string } | { error: string },
  ): void {
    this.advance(invocationId, feedback, undefined, undefined, {
      requestId,
      read: call,
    })
  }

  followUpWeb(
    binding: StepWebBinding,
    web: NativeWeb,
    feedback: { result: string } | { error: string },
  ): void {
    this.advance(binding.invocationId, feedback, undefined, undefined, {
      requestId: binding.requestId,
      web,
      binding,
    })
  }

  private advance(
    invocationId: string,
    feedback?: unknown,
    questionId?: string,
    kind?: 'invalid_branch',
    native?:
      | { requestId: string; read: NativeRead }
      | { requestId: string; web: NativeWeb; binding: StepWebBinding },
  ): void {
    this.atomic(() => {
      const current = this.get(invocationId)
      if (
        current?.text === undefined ||
        current.prompt === undefined ||
        (native &&
          (current.requestId !== native.requestId || current.text !== '')) ||
        (native && 'read' in native
          ? !isDeepStrictEqual(current.nativeRead, native.read)
          : current.nativeRead !== undefined) ||
        (native && 'web' in native
          ? !isDeepStrictEqual(current.nativeWeb, native.web) ||
            !isDeepStrictEqual(current.webBinding, native.binding)
          : current.nativeWeb !== undefined || current.webBinding !== undefined)
      )
        throw new ApiError(
          'BLOCKED',
          'A follow-up needs a completed model response.',
        )
      const {
        stepRunId,
        connectionId,
        modelId,
        variant,
        defaultSelection,
        prompt,
        text,
        nativeRead,
        nativeWeb,
        webBinding,
        turnWindow,
        repairFindingsDigest,
        history = [],
      } = current
      this.put({
        invocationId,
        stepRunId,
        connectionId,
        modelId,
        variant,
        defaultSelection,
        requestId: randomUUID(),
        retries: 0,
        ...(repairFindingsDigest !== undefined && { repairFindingsDigest }),
        // Legacy checkpoints start counting without interpreting old replies.
        turnWindow: {
          completed: (turnWindow?.completed ?? 0) + 1,
          invalidBranches:
            kind === 'invalid_branch'
              ? (turnWindow?.invalidBranches ?? 0) + 1
              : 0,
        },
        history: [
          ...history,
          feedback === undefined
            ? { prompt, text }
            : {
                prompt: '',
                text,
                nativeRead,
                nativeWeb,
                webBinding,
                feedback,
                questionId,
                receipt: scopeReceipt(prompt),
              },
        ],
      })
    })
  }

  choose(invocationId: string, next: string): void {
    this.atomic(() => {
      const checkpoint = this.get(invocationId)
      if (
        !checkpoint ||
        checkpoint.text === undefined ||
        checkpoint.nativeRead !== undefined ||
        checkpoint.nativeWeb !== undefined ||
        checkpoint.webBinding !== undefined ||
        !next.trim() ||
        (checkpoint.next !== undefined && checkpoint.next !== next)
      )
        throw new ApiError(
          'CONFLICT',
          'No completed model response available for this choice.',
        )
      checkpoint.next = next
      this.put(checkpoint)
    })
  }

  reset(invocationId: string): void {
    this.followUp(invocationId)
  }
}
