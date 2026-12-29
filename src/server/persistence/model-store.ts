import type { Database } from 'bun:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import type { FlowKey } from '../../api/common'
import { ApiError } from '../../api/error'
import type { HeldModelRequest } from '../../api/settings'
import type { StepInstanceId } from '../../api/workflow'

type NativeRead = { callId: string; path: string }

type Exchange = {
  prompt: string
  text: string
  nativeRead?: NativeRead
  feedback?: unknown
  questionId?: string
  receipt?: ScopeReceipt
}

type ScopeReceipt = {
  version: 1
  scope: string
  lineage: string
}

function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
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
    receipt.lineage === digest(replay)
  )
}

export interface ModelCheckpoint {
  invocationId: string
  stepRunId: string
  requestId: string
  connectionId: string
  modelId: string
  retries: number
  held?: HeldModelRequest
  turnWindow?: { completed: number; invalidBranches: number }
  turnLimit?: 'completed_turns' | 'invalid_branches'
  history?: Exchange[]
  prompt?: string
  text?: string
  nativeRead?: NativeRead
  next?: string
}

export class ModelStore {
  constructor(private readonly db: Database) {}

  atomic<T>(fn: () => T): T {
    return this.db.transaction(fn).immediate()
  }

  stepSession(flow: FlowKey, stepId: StepInstanceId): string {
    const key = JSON.stringify([
      flow.source.kind,
      flow.source.kind === 'site' ? flow.source.siteId : null,
      flow.id,
    ])
    const find = () =>
      this.db
        .query<{ id: string }, [string, string]>(
          'SELECT id FROM step_sessions WHERE flow_key = ? AND step_id = ?',
        )
        .get(key, stepId)?.id
    return (
      find() ??
      this.atomic(() => {
        const existing = find()
        if (existing) return existing
        const id = randomUUID()
        this.db.run(
          'INSERT INTO step_sessions (flow_key, step_id, id) VALUES (?, ?, ?)',
          [key, stepId, id],
        )
        return id
      })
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
      call,
    })
  }

  private advance(
    invocationId: string,
    feedback?: unknown,
    questionId?: string,
    kind?: 'invalid_branch',
    native?: { requestId: string; call: NativeRead },
  ): void {
    this.atomic(() => {
      const current = this.get(invocationId)
      if (
        current?.text === undefined ||
        current.prompt === undefined ||
        (native
          ? current.requestId !== native.requestId ||
            current.text !== '' ||
            current.nativeRead?.callId !== native.call.callId ||
            current.nativeRead?.path !== native.call.path
          : current.nativeRead !== undefined)
      )
        throw new ApiError(
          'BLOCKED',
          'A follow-up needs a completed model response.',
        )
      const {
        stepRunId,
        connectionId,
        modelId,
        prompt,
        text,
        nativeRead,
        turnWindow,
        history = [],
      } = current
      this.put({
        invocationId,
        stepRunId,
        connectionId,
        modelId,
        requestId: randomUUID(),
        retries: 0,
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
