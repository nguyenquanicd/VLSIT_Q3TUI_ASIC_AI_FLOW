/** Public contract for a STEP's addons.ts. No server or client imports. */
export type Json =
  | string
  | number
  | boolean
  | null
  | readonly Json[]
  | { readonly [key: string]: Json }
type Fields = Readonly<Record<string, Json>>
type Awaitable<T> = T | Promise<T>

export interface Diagnostic {
  severity: 'error' | 'warning' | 'info'
  message: string
  file?: string
  /** One-based line in the reported file. */
  line?: number
}

export interface ParserContext {
  readonly callId: string
  readonly lines: AsyncIterable<string>
  readonly signal: AbortSignal
  diagnostic(value: Diagnostic): void
}
export type LogParser = (context: ParserContext) => Awaitable<void>

export interface ArtifactReader {
  files(id: string): Promise<readonly string[]>
  /** Omit path only for a single-file artifact. */
  text(id: string, path?: string): Promise<string>
  json(id: string, path?: string): Promise<Json>
}

export interface ToolResult {
  type: 'tool'
  invocationId: string
  callId: string
  exitCode: number
  /** Null means no parser evidence. Zero means the parser found none. */
  errors: number | null
  warnings: number | null
  diagnostics: readonly Diagnostic[] | null
}

export type TaskResult =
  | ToolResult
  | {
      type: 'llm'
      invocationId: string
      response: Json
    }

export interface CheckContext {
  readonly artifacts: ArtifactReader
  readonly inputs: Fields
  readonly signal: AbortSignal
  /** Latest applicable tool result by invocation name. */
  tool(name: string): Promise<ToolResult | null>
}

export type CheckResult = { passed: true } | { passed: false; reason: string }
export type Check = (context: CheckContext) => Awaitable<CheckResult>

export interface TicketRequest {
  recipient: string
  content: string
  blocking?: boolean
}
export interface TicketReply {
  ticketId: string
  questionId: string
  answer?: string
}
export interface Tickets {
  ask(request: TicketRequest): Promise<TicketReply>
  create(
    request: TicketRequest & { title: string; artifacts?: readonly string[] },
  ): Promise<TicketReply>
  proposeRepair(request: {
    artifact: string
    recipient: string
    reason: string
    change: string
  }): Promise<void>
}

export interface Checkpoint {
  load(): Promise<Json | undefined>
  save(state: Json): Promise<void>
}

export interface RunnerContext {
  readonly executionId: string
  readonly stepId: string
  readonly stepRunId: string
  readonly workId: string
  readonly revision: string
  readonly assignment:
    | { kind: 'invocation' }
    | { kind: 'ticket'; ticketId: string; request: string }
  readonly inputs: Fields
  readonly settings: Fields
  readonly signal: AbortSignal
  readonly artifacts: ArtifactReader & {
    write(id: string, path: string, content: string): Promise<void>
    remove(id: string, path: string): Promise<void>
  }
  readonly ticket: Tickets
  readonly checkpoint: Checkpoint
  /** Invoke a declared task. Use "as" to name a call for a tool check. */
  task(
    id: string,
    options?: { as?: string; with?: Fields },
  ): Promise<TaskResult>
  log(message: string, level?: Diagnostic['severity']): void
}
export type Runner = (context: RunnerContext) => Awaitable<void>
export interface Addon {
  parsers?: Readonly<Record<string, LogParser>>
  checks?: Readonly<Record<string, Check>>
  runner?: Runner
}

/** Keep registration names and contextual parameter types for the author. */
export function defineAddon<const T extends Addon>(addon: T): T {
  if (!addon || typeof addon !== 'object' || Array.isArray(addon))
    throw new TypeError('Expected an addon object.')
  for (const key of Object.keys(addon))
    if (key !== 'runner' && key !== 'parsers' && key !== 'checks')
      throw new TypeError(`Unknown addon field: ${key}`)
  if (addon.runner !== undefined && typeof addon.runner !== 'function')
    throw new TypeError('Expected a runner function.')
  for (const key of ['parsers', 'checks'] as const) {
    const entries = addon[key]
    if (entries === undefined) continue
    if (!entries || typeof entries !== 'object' || Array.isArray(entries))
      throw new TypeError(`Expected named ${key}.`)
    for (const [name, handler] of Object.entries(entries))
      if (!name || name.trim() !== name || typeof handler !== 'function')
        throw new TypeError(`Invalid registration in ${key}: "${name}"`)
  }
  return addon
}
