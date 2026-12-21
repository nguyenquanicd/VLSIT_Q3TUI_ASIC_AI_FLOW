import type {
  AssistantEvent,
  AssistantMessage,
  AssistantSession,
} from '../assistant'
import type { FlowKey, PageRequest } from '../common'
import { ApiError, type ApiErrorCode } from '../error'
import type {
  Activity,
  DefinitionUpdate,
  ExecutionPreview,
  ExecutionState,
  StepRun,
  TaskInvocation,
} from '../execution'
import type { ProblemDetails, ProblemEvent } from '../problems'
import type { SessionEndedEvent } from '../project'
import type { ReviewItem, StepResult } from '../review'
import type {
  ConnectionConfig,
  ConnectionInfo,
  FieldPath,
  SettingField,
  SettingsLayer,
} from '../settings'
import type {
  ChangedArea,
  ClientEvent,
  ConnectionState,
  ProjectUpdate,
} from '../sync'
import type { Message, Question, Ticket } from '../tickets'
import type { ToolCallDetails } from '../tools'
import type { ExecutionBudget, UsageCall } from '../usage'
import { settingsFixture } from './fixtures/settings'
import { flow, now, uart } from './fixtures/uart'

export type Scenario =
  | 'empty'
  | 'active'
  | 'flow-tree'
  | 'review-read-only'
  | 'review-blocked'
  | 'review-error'
  | 'read-only'
  | 'waiting'
  | 'failed'
  | 'stale'
  | 'disconnected'
export function fail(code: ApiErrorCode, message: string): never {
  throw new ApiError(code, message)
}
export function need<T>(value: T | null | undefined): T {
  return value ?? fail('NOT_FOUND', 'Fixture not found')
}
export function page<T>(rows: T[], p: PageRequest = {}) {
  const start = Number(p.cursor ?? 0),
    end = start + (p.limit ?? 50)
  return {
    items: rows.slice(start, end),
    nextCursor: end < rows.length ? String(end) : undefined,
  }
}
export function same(a: FlowKey, b: FlowKey) {
  return (
    a.id === b.id &&
    a.source.kind === b.source.kind &&
    (a.source.kind !== 'site' ||
      (b.source.kind === 'site' && a.source.siteId === b.source.siteId))
  )
}
type Notice =
  | AssistantEvent
  | ProblemEvent
  | SessionEndedEvent
  | { type: 'project.changed'; areas: ChangedArea[] }
  | { type: 'tools.log_available'; toolCallId: string }
export class State {
  revision = 0
  serial = 0
  reject: ApiErrorCode | null = null
  id = (prefix: string) => `${prefix}-${++this.serial}`
  session = { id: 'session-1', startedAt: now }
  ending = false
  connection: ConnectionState = 'connected'
  listeners = new Set<(event: ClientEvent) => void>()
  manager: string | null = null
  fixture: ReturnType<typeof uart>
  selected: FlowKey | null = flow
  executions: ExecutionState[] = []
  recorded = new Map<string, ReturnType<typeof uart>['resolved']>()
  previews = new Map<string, ExecutionPreview>()
  update: DefinitionUpdate | null = null
  runs: StepRun[] = []
  tasks: TaskInvocation[] = []
  activities: Activity[] = []
  calls: ToolCallDetails[] = []
  logs = new Map<string, string[]>()
  results: StepResult[] = []
  items: ReviewItem[] = []
  issues: ProblemDetails[] = []
  tickets: Ticket[] = []
  questions: Question[] = []
  messages: Message[] = []
  conversations: AssistantSession[] = [
    { id: 'chat-1', createdAt: now, modelOverride: null },
  ]
  chat: AssistantMessage[] = []
  activeConversation = 'chat-1'
  drafts = new Map<string, string>()
  activity = new Map<string, string>()
  layers: Record<SettingsLayer, SettingField[]>
  settingsRevision = 's1'
  configs: Record<string, ConnectionConfig>
  connections: ConnectionInfo[]
  settingsPeers: () => Iterable<State> = () => [this]
  capturedSettings = new Map<string, { path: FieldPath; value: unknown }>()
  usage: UsageCall[] = []
  budgets = new Map<string, ExecutionBudget>()
  constructor(
    public root: string,
    public scenario: Scenario,
  ) {
    const settings = settingsFixture(
      this.flowDemo,
      scenario === 'empty' || scenario === 'disconnected',
    )
    this.layers = settings.layers
    this.configs = settings.configs
    this.connections = settings.connections
    this.fixture = uart(root, this.flowDemo)
    if (scenario === 'empty' || scenario === 'disconnected') {
      this.selected = null
      this.fixture.definitions = []
    }
    if (scenario === 'disconnected') this.connection = 'disconnected'
  }
  get flowDemo() {
    return this.scenario === 'flow-tree' || this.scenario.startsWith('review-')
  }
  get current() {
    return this.executions[0]
  }
  get conversation() {
    return need(
      this.conversations.find((c) => c.id === this.activeConversation),
    )
  }
  get counts() {
    return {
      errors: this.issues.filter((p) => p.severity === 'error').length,
      warnings: this.issues.filter((p) => p.severity === 'warning').length,
    }
  }
  pending: ProjectUpdate[] | null = null
  emit(event: Notice) {
    const update: ProjectUpdate = { ...event, revision: ++this.revision }
    if (event.type === 'session.ended') {
      this.pending = null
      // Each attached client retains its own terminal notice while offline.
      this.publish(update)
      return
    }
    if (this.connection !== 'connected') return
    if (this.pending) this.pending.push(update)
    else this.publish(update)
  }
  publish(event: ClientEvent) {
    for (const listener of [...this.listeners]) listener(structuredClone(event))
  }
  change(...areas: ChangedArea[]) {
    this.emit({ type: 'project.changed', areas })
  }
  clear(id: string) {
    this.issues = this.issues.filter((p) => p.id !== id)
    this.emit({ type: 'problems.cleared', id, counts: this.counts })
  }
  get activeTools() {
    return this.calls.filter((c) => !c.endedAt || c.actions.includes('retry'))
  }
  append(id: string, line: string) {
    need(this.logs.get(id)).push(line)
    this.emit({ type: 'tools.log_available', toolCallId: id })
  }
}
