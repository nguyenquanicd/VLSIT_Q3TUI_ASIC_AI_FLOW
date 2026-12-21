import type {
  DetailRef,
  ExecutionId,
  FlowKey,
  Page,
  PageRequest,
  RequestOptions,
  Revision,
} from './common'
import type { FieldPath, SettingsLayer } from './settings'
import type { DefinitionKey, Diagnostic, StepInstanceId } from './workflow'

export type ProblemId = string

export interface ProblemCounts {
  errors: number
  warnings: number
}

export interface ProblemScope {
  flow?: FlowKey
  executionId?: ExecutionId
  stepIds?: StepInstanceId[]
}

/** Project and environment diagnostics only. Runs and requests report their own failures. */
export type ProblemTarget =
  | { kind: 'definition'; definition: DefinitionKey }
  | { kind: 'setting'; layer: SettingsLayer; path: FieldPath }
  | { kind: 'tool'; tool: string }
  | {
      kind: 'source'
      source: string
      revision: Revision
      stepIds: StepInstanceId[]
    }
  | { kind: 'connection'; connectionId: string }

export interface Problem extends Diagnostic {
  id: ProblemId
  scope: ProblemScope
  affected: string
  target: ProblemTarget
  detail?: DetailRef
}

export interface ProblemDetails extends Problem {
  actions: (
    | 'open_definition'
    | 'open_settings'
    | 'check_tools'
    | 'trust'
    | 'deny'
    | 'reconnect'
    | 'select_model'
  )[]
}

export type ProblemEvent = { counts: ProblemCounts } & (
  | { type: 'problems.updated'; problem: Problem }
  | { type: 'problems.cleared'; id: ProblemId }
)

export interface ProblemApi {
  list(
    filter?: PageRequest & {
      flow?: FlowKey
      executionId?: ExecutionId
      severity?: Diagnostic['severity']
    },
    options?: RequestOptions,
  ): Promise<Page<Problem>>
  get(id: ProblemId, options?: RequestOptions): Promise<ProblemDetails>
}
