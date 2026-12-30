import type { StepRun, TaskInvocation } from '../../../api/execution'
import type { ModelOptions } from '../../../api/settings'
import type { Money, UsageCall } from '../../../api/usage'
import type {
  ResolvedInvocation,
  ResolvedStep,
  ResolvedTask,
} from '../../../api/workflow'
import type { ExecutionRecord } from '../../persistence/execution-store'
import type { NativeWeb } from '../../persistence/model-store'
import type { ProjectState } from '../../persistence/project-state'
import type { StepWebTransportDependencies } from './step-web-effects'

export interface ModelInput {
  connectionId: string
  modelId: string
  /** Internal per-request reasoning choice; omission uses the SDK default. */
  variant?: string
  prompt: string
  /** Internal STEP dispatch discriminator, never derived from prompt content. */
  promptKind?: 'ordinary-step' | 'repair-step' | 'ticket-step'
  /** Internal opt-in to a structured artifact read for this request. */
  nativeRead?: boolean
  /** Internal opt-in to unexecuted STEP web proposals, independent of reads. */
  nativeWeb?: boolean
  signal: AbortSignal
  onText: (text: string) => void
}
export interface ModelReply {
  text: string
  /** An unexecuted SDK tool call. Q3 owns authorization and execution. */
  nativeRead?: { callId: string; path: string }
  nativeWeb?: NativeWeb
  tokens: UsageCall['tokens']
  charge?: Money
  rates?: NonNullable<ModelOptions['pricing']>
  subscription?: boolean
}
export type ModelSend = (input: ModelInput) => Promise<ModelReply>

export class ModelFailure extends Error {
  constructor(
    readonly kind:
      | 'retry'
      | 'quota'
      | 'auth'
      | 'invalid'
      | 'protocol'
      | 'interrupted'
      | 'unsupported_tools',
    readonly retryAt?: string,
    readonly usage?: Partial<ModelReply>,
  ) {
    super(`Model request failed (${kind}).`)
  }
}

export interface ModelContext {
  root: string
  state: ProjectState
  record: ExecutionRecord
  run: StepRun
  step: ResolvedStep
  task: Extract<ResolvedTask, { type: 'llm' }>
  declaration: ResolvedInvocation
  invocation: TaskInvocation
  signal: AbortSignal
  /** Trusted internal injection only. There is no default web transport. */
  stepWeb?: StepWebTransportDependencies
}
