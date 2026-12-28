import type {
  AssistantConfirmationDiff,
  AssistantOperationKind,
} from '../../api/assistant'
import type { DetailRef } from '../../api/common'
import type { ModelFailure, ModelReply } from '../runtime/models/types'

/** One permission evaluation requested by a tool before it acts. */
export type PermissionRequest = {
  sessionId: string
  /** SDK action, such as read, edit, shell, webfetch or external_directory. */
  action: string
  resources: readonly string[]
  /** Exact shell command of the tool call. */
  command?: string
  /** Input of the tool call that needs this permission. */
  input?: unknown
  /** The private temporary directory reported by the runtime. */
  scratch?: string
}

export type PermissionDecision =
  | { effect: 'allow' }
  | { effect: 'deny'; reason: string }
  | {
      effect: 'ask'
      reason: string
      /** What Always allow saves. Absent when it can only be allowed once. */
      rule?: string
      destructive?: boolean
    }

/** Decided by the server. The policy reads saved rules itself. */
export type PermissionPolicy = (
  request: PermissionRequest,
) => PermissionDecision | Promise<PermissionDecision>

/** A confirmation required by a Q3 operation rather than by a permission. */
export type ConfirmRequest = {
  title: string
  reason: string
  detail: string
  destructive: boolean
  diff?: () => Promise<AssistantConfirmationDiff>
}

export type Confirmation =
  | { allowed: true; authorization: DetailRef }
  | { allowed: false; message?: string }

export type ToolContext = {
  signal: AbortSignal
  sessionId: string
  turnId: string
  /** Wait for the user. Stop rejects with the abort reason. */
  confirm(request: ConfirmRequest): Promise<Confirmation>
  /** End the turn with a question for the user. */
  clarify(question: string): void
}

export type ToolOutcome = {
  content: string
  /** Set when the operation did not take effect. The turn continues. */
  failed?: string
  /** Set when the user declined it. */
  cancelled?: boolean
  diff?: AssistantConfirmationDiff
}

/** A server-executed tool offered to the agent. */
export type AgentTool = {
  name: string
  description: string
  /** JSON schema of the input object. */
  input: Record<string, unknown>
  /** Defaults to operation. */
  kind?: AssistantOperationKind
  /** Label and sanitized target shown for a call. */
  describe?(input: unknown): { label: string; detail?: string }
  run(input: unknown, context: ToolContext): Promise<ToolOutcome>
}

export type ToolSpec = Pick<AgentTool, 'name' | 'description' | 'input'>

/** Compaction is a paid call of its own and is metered separately. */
export type CallKind = 'primary' | 'compaction'

export type CallUsage = Pick<
  ModelReply,
  'tokens' | 'charge' | 'rates' | 'subscription'
>

export type ToolStart = { id: string; name: string; input: unknown }

export type ToolEnd = {
  id: string
  status: 'completed' | 'failed'
  output?: string
  reason?: string
  diff?: AssistantConfirmationDiff
}

export type PermissionAsk = {
  requestId: string
  callId?: string
  action: string
  resources: readonly string[]
  diff?: AssistantConfirmationDiff
}

export type PermissionReply =
  { reply: 'once' } | { reply: 'reject'; message?: string }

/** Server callbacks of a running turn. */
export type AgentHost = {
  /** The persistent SDK session holding this conversation. */
  session(agentSessionId: string): void
  /**
   * The absolute temporary directory private to this turn's runtime, given by
   * the server side of the runtime, never by the model.
   */
  scratch(directory: string): void
  /** The submitted prompt is now part of that session. */
  delivered(): void
  /** The available model no longer supports the explicit level; using Default. */
  reasoningReset?(): void
  /** Resolves when a model call may be dispatched. */
  beforeCall(kind: CallKind): Promise<void>
  usage(kind: CallKind, usage: CallUsage): void
  text(delta: string): void
  toolStart(call: ToolStart): void
  toolEnd(call: ToolEnd): void
  evaluate(
    request: Omit<PermissionRequest, 'sessionId'>,
    callId?: string,
  ): Promise<{ effect: 'allow' | 'deny' | 'ask'; message?: string }>
  permission(ask: PermissionAsk): Promise<PermissionReply>
  execute(
    name: string,
    callId: string,
    input: unknown,
    signal: AbortSignal,
  ): Promise<{ content: string; failed?: string }>
}

export type AgentTurn = {
  connectionId: string
  modelId: string
  /** Explicit catalog variant for this chat turn; omitted for provider default. */
  variant?: string
  /** Resume this SDK session. A missing one is replaced and seeded. */
  agentSessionId?: string
  prompt: string
  /** Seed for a new SDK session. */
  history: string
  /** Turns a resumed SDK session has not seen. */
  missed: string
  instructions: string
  tools: ToolSpec[]
  signal: AbortSignal
}

export type AgentHandle = {
  /** False when the run can no longer take the message. */
  steer(text: string): Promise<boolean>
  /** Rejects with AgentFailure, or with the abort reason after Stop. */
  done: Promise<void>
}

export type Agent = {
  start(turn: AgentTurn, host: AgentHost): AgentHandle
}

export class AgentFailure extends Error {
  constructor(
    readonly kind: ModelFailure['kind'],
    readonly options: {
      retryAt?: string
      /** Set when the failure has its own explanation, such as a crash. */
      reason?: string
    } = {},
  ) {
    super(options.reason ?? kind)
  }
}
