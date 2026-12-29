import type { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import { ApiError } from '../../api/error'

const maxResultBytes = 256 * 1024
const errorCodes = [
  'blocked',
  'cancelled',
  'timeout',
  'unavailable',
  'invalid_response',
  'rate_limited',
  'redirect_limit',
] as const

export type StepWebErrorCode = (typeof errorCodes)[number]
export type StepWebFeedback =
  { kind: 'result'; text: string } | { kind: 'error'; code: StepWebErrorCode }

export interface StepWebBinding {
  invocationId: string
  requestId: string
  stepRunId: string
  callId: string
  kind: 'search' | 'fetch'
  argumentDigest: string
  scopeDigest: string
}

export type StepWebAttempt =
  { provider: 'tavily' | 'tinyfish' } | { hop: 0 | 1 | 2 | 3 }

type Intermediate = 'rate_limited' | 'redirect'
type Settlement = Intermediate | StepWebFeedback
type Route = 'fetch' | 'tavily' | 'tinyfish'
type Key = [string, string]
type IntentRow = Omit<StepWebBinding, 'invocationId' | 'requestId'> & {
  result: string | null
  errorCode: StepWebErrorCode | null
}
type AttemptRow = {
  ordinal: number
  route: Route
  token: string
  outcome: Intermediate | 'succeeded' | 'failed' | null
}

export type StepWebState =
  | { status: 'ready'; attempts: 0 }
  | { status: 'pending'; attempts: number }
  | { status: 'settled'; attempts: number; outcome: Intermediate }
  | { status: 'terminal'; attempts: number; feedback: StepWebFeedback }

function invalid(): never {
  throw new ApiError('VALIDATION_ERROR', 'Invalid STEP web journal input.')
}

function conflict(): never {
  throw new ApiError('CONFLICT', 'STEP web journal state does not match.')
}

function identifier(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= 256 &&
    !/[^A-Za-z0-9_.:-]/.test(value)
  )
}

function digest(value: unknown) {
  return (
    typeof value === 'string' && value.length === 64 && !/[^0-9a-f]/.test(value)
  )
}

function exactKeys(value: unknown, ...keys: string[]) {
  return (
    !!value &&
    typeof value === 'object' &&
    Reflect.ownKeys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  )
}

function bindingKey(binding: StepWebBinding): Key {
  if (
    !exactKeys(
      binding,
      'invocationId',
      'requestId',
      'stepRunId',
      'callId',
      'kind',
      'argumentDigest',
      'scopeDigest',
    ) ||
    !identifier(binding.invocationId) ||
    !identifier(binding.requestId) ||
    !identifier(binding.stepRunId) ||
    !identifier(binding.callId) ||
    (binding.kind !== 'search' && binding.kind !== 'fetch') ||
    !digest(binding.argumentDigest) ||
    !digest(binding.scopeDigest)
  )
    invalid()
  return [binding.invocationId, binding.requestId]
}

function checkFeedback(feedback: StepWebFeedback) {
  if (
    feedback?.kind === 'result' &&
    exactKeys(feedback, 'kind', 'text') &&
    typeof feedback.text === 'string' &&
    feedback.text.length <= maxResultBytes &&
    Buffer.byteLength(feedback.text) <= maxResultBytes &&
    !feedback.text.includes('\0') &&
    feedback.text.trim()
  )
    return
  if (
    feedback?.kind === 'error' &&
    exactKeys(feedback, 'kind', 'code') &&
    errorCodes.includes(feedback.code)
  )
    return
  invalid()
}

/** Internal record of effects, not authorization for sending or replaying. */
export class StepWebStore {
  constructor(private readonly db: Database) {}

  /** An effect must never depend on a reservation inside a savepoint. */
  assertOutsideTransaction(): void {
    if (this.db.inTransaction) conflict()
  }

  private intent(key: Key, binding: StepWebBinding): IntentRow {
    const row = this.db
      .query<IntentRow, Key>(
        `SELECT step_run_id AS stepRunId, call_id AS callId, kind,
          argument_digest AS argumentDigest, scope_digest AS scopeDigest,
          result, error_code AS errorCode
        FROM step_web_intents WHERE invocation_id = ? AND request_id = ?`,
      )
      .get(...key)
    if (
      !row ||
      row.stepRunId !== binding.stepRunId ||
      row.callId !== binding.callId ||
      row.kind !== binding.kind ||
      row.argumentDigest !== binding.argumentDigest ||
      row.scopeDigest !== binding.scopeDigest
    )
      conflict()
    return row
  }

  private latest(key: Key) {
    return this.db
      .query<AttemptRow, Key>(
        `SELECT ordinal, route, token, outcome FROM step_web_attempts
        WHERE invocation_id = ? AND request_id = ? ORDER BY ordinal DESC LIMIT 1`,
      )
      .get(...key)
  }

  private terminal(key: Key, feedback: StepWebFeedback) {
    this.db.run(
      `UPDATE step_web_intents SET result = ?, error_code = ?
      WHERE invocation_id = ? AND request_id = ?`,
      [
        feedback.kind === 'result' ? feedback.text : null,
        feedback.kind === 'error' ? feedback.code : null,
        ...key,
      ],
    )
  }

  requestIds(invocationId: string): string[] {
    return this.db
      .query<{ requestId: string }, [string]>(
        'SELECT request_id AS requestId FROM step_web_intents WHERE invocation_id = ?',
      )
      .all(invocationId)
      .map(({ requestId }) => requestId)
  }

  /** Read only. A missing, ambiguous or nonterminal receipt is not history. */
  terminalFeedback(binding: StepWebBinding): StepWebFeedback | undefined {
    const key = bindingKey(binding)
    const row = this.intent(key, binding)
    const last = this.latest(key)
    if (row.result !== null) {
      const feedback = { kind: 'result', text: row.result } as const
      if (row.errorCode !== null || last?.outcome !== 'succeeded') conflict()
      checkFeedback(feedback)
      return feedback
    }
    if (row.errorCode !== null) {
      const feedback = { kind: 'error', code: row.errorCode } as const
      if (last?.outcome === null || last?.outcome === 'succeeded') conflict()
      checkFeedback(feedback)
      return feedback
    }
  }

  bind(binding: StepWebBinding): StepWebState {
    const key = bindingKey(binding)
    return this.db
      .transaction((): StepWebState => {
        this.db.run(
          `INSERT INTO step_web_intents (invocation_id, request_id, step_run_id,
            call_id, kind, argument_digest, scope_digest) VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (invocation_id, request_id) DO NOTHING`,
          [
            ...key,
            binding.stepRunId,
            binding.callId,
            binding.kind,
            binding.argumentDigest,
            binding.scopeDigest,
          ],
        )
        return this.existing(binding)
      })
      .immediate()
  }

  /** Read the exact existing intent; never create or replace an intent. */
  existing(binding: StepWebBinding): StepWebState {
    return this.db.transaction((): StepWebState => {
      const key = bindingKey(binding)
      const row = this.intent(key, binding)
      const last = this.latest(key)
      const attempts = last?.ordinal ?? 0
      if (row.result !== null)
        return {
          status: 'terminal',
          attempts,
          feedback: { kind: 'result', text: row.result },
        }
      if (row.errorCode !== null)
        return {
          status: 'terminal',
          attempts,
          feedback: { kind: 'error', code: row.errorCode },
        }
      if (!last) return { status: 'ready', attempts: 0 }
      if (last.outcome === null) return { status: 'pending', attempts }
      if (last.outcome === 'rate_limited' || last.outcome === 'redirect')
        return { status: 'settled', attempts, outcome: last.outcome }
      return conflict()
    })()
  }

  /** Only the reservation winner receives its settlement token. */
  reserve(
    binding: StepWebBinding,
    attempt: StepWebAttempt,
    expectedOrdinal?: number,
  ): string {
    const key = bindingKey(binding)
    let route: Route
    if (binding.kind === 'search') {
      if (
        !exactKeys(attempt, 'provider') ||
        !('provider' in attempt) ||
        (attempt.provider !== 'tavily' && attempt.provider !== 'tinyfish')
      )
        invalid()
      route = attempt.provider
    } else {
      if (
        !exactKeys(attempt, 'hop') ||
        !('hop' in attempt) ||
        ![0, 1, 2, 3].includes(attempt.hop)
      )
        invalid()
      route = 'fetch'
    }
    return this.db
      .transaction(() => {
        const row = this.intent(key, binding)
        const last = this.latest(key)
        const count = last?.ordinal ?? 0
        if (
          row.result !== null ||
          row.errorCode !== null ||
          (expectedOrdinal !== undefined && expectedOrdinal !== count + 1)
        )
          conflict()
        if (route === 'fetch') {
          if (
            !('hop' in attempt) ||
            attempt.hop !== count ||
            (last && last.outcome !== 'redirect')
          )
            conflict()
        } else if (
          last &&
          (last.outcome !== 'rate_limited' ||
            last.route === route ||
            count >= 2)
        )
          conflict()
        const token = randomUUID()
        this.db.run(
          `INSERT INTO step_web_attempts (invocation_id, request_id, ordinal, route, token)
          VALUES (?, ?, ?, ?, ?)`,
          [...key, count + 1, route, token],
        )
        return token
      })
      .immediate()
  }

  settle(binding: StepWebBinding, token: string, settlement: Settlement): void {
    const key = bindingKey(binding)
    if (!identifier(token)) invalid()
    if (settlement !== 'redirect' && settlement !== 'rate_limited')
      checkFeedback(settlement)
    this.db
      .transaction(() => {
        const row = this.intent(key, binding)
        const last = this.latest(key)
        if (
          !last ||
          last.token !== token ||
          last.outcome !== null ||
          row.result !== null ||
          row.errorCode !== null
        )
          conflict()
        if (
          (settlement === 'redirect' && last.route !== 'fetch') ||
          (settlement === 'rate_limited' && last.route === 'fetch')
        )
          invalid()
        const outcome =
          typeof settlement === 'string'
            ? settlement
            : settlement.kind === 'result'
              ? 'succeeded'
              : 'failed'
        this.db.run(
          'UPDATE step_web_attempts SET outcome = ? WHERE token = ?',
          [outcome, token],
        )
        if (typeof settlement !== 'string') this.terminal(key, settlement)
      })
      .immediate()
  }

  /** Close without a send, or stop after a known intermediate outcome. */
  finish(binding: StepWebBinding, attempts: number, code: StepWebErrorCode) {
    const key = bindingKey(binding)
    if (
      !Number.isInteger(attempts) ||
      attempts < 0 ||
      attempts > 4 ||
      !errorCodes.includes(code)
    )
      invalid()
    this.db
      .transaction(() => {
        const row = this.intent(key, binding)
        const last = this.latest(key)
        if (
          row.result !== null ||
          row.errorCode !== null ||
          (last?.ordinal ?? 0) !== attempts ||
          last?.outcome === null
        )
          conflict()
        this.terminal(key, { kind: 'error', code })
      })
      .immediate()
  }
}
