import type { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import { ApiError } from '../../api/error'
import type { HeldModelRequest } from '../../api/settings'

type Exchange = {
  prompt: string
  text: string
  feedback?: unknown
  questionId?: string
}

export interface ModelCheckpoint {
  invocationId: string
  stepRunId: string
  requestId: string
  connectionId: string
  modelId: string
  retries: number
  held?: HeldModelRequest
  history?: Exchange[]
  prompt?: string
  text?: string
  next?: string
}

export class ModelStore {
  constructor(private readonly db: Database) {}

  atomic<T>(fn: () => T): T {
    return this.db.transaction(fn).immediate()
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
  ): void {
    this.atomic(() => {
      const current = this.get(invocationId)
      if (current?.text === undefined || current.prompt === undefined)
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
        history = [],
      } = current
      this.put({
        invocationId,
        stepRunId,
        connectionId,
        modelId,
        requestId: randomUUID(),
        retries: 0,
        history: [
          ...history,
          feedback === undefined
            ? { prompt, text }
            : { prompt: '', text, feedback, questionId },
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
