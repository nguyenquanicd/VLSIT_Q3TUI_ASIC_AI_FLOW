import type {
  DefinitionSource,
  FlowKey,
  RequestOptions,
  Revision,
  SourceLocation,
} from './common'

export type DefinitionKind = 'flow' | 'stage' | 'step'

export interface DefinitionKey {
  kind: DefinitionKind
  source: DefinitionSource
  id: string
}

export interface WritableDefinitionKey extends DefinitionKey {
  source: Exclude<DefinitionSource, { kind: 'site' }>
}

export interface DefinitionSummary {
  key: DefinitionKey
  displayName: string
  description?: string
  version?: string
  readOnly: boolean
}

export interface FlowSummary extends DefinitionSummary {
  key: DefinitionKey & { kind: 'flow' }
}

export interface DefinitionDocument extends DefinitionSummary {
  /** Original name when a managed site link uses a different alias. */
  siteName?: string
  path: string
  revision: Revision
  /** Complete Markdown including YAML frontmatter. */
  content: string
}

/** A file beside an existing definition, not a separate workflow definition. */
export interface CompanionRef {
  key: DefinitionKey
  /** Slash-separated path relative to the definition directory. */
  path: string
}

export interface CompanionDocument extends CompanionRef {
  content: string
  revision: Revision
  readOnly: boolean
}

export interface CompanionWrite extends CompanionRef {
  key: WritableDefinitionKey
  /** Null creates a new file exclusively. */
  revision: Revision | null
  content: string
}

export interface DefinitionDraft {
  key: DefinitionKey
  content: string
}

export interface CreateDefinitionRequest extends DefinitionDraft {
  key: WritableDefinitionKey
}

export interface SaveDefinitionRequest extends CreateDefinitionRequest {
  revision: Revision
}

export type DuplicateDefinitionRequest = {
  [K in DefinitionKind]: {
    source: DefinitionKey & { kind: K }
    destination: WritableDefinitionKey & { kind: K }
  }
}[DefinitionKind]

export interface Diagnostic {
  severity: 'error' | 'warning' | 'info'
  code: string
  message: string
  location?: SourceLocation
  /** Exact definition and content revision used for the reported location. */
  origin?: { key: DefinitionKey; revision: Revision }
}

export interface ValidationResult {
  valid: boolean
  diagnostics: Diagnostic[]
}

export interface PreviewFlowRequest {
  flow: FlowKey
  drafts?: DefinitionDraft[]
}

export type AuthoredNext =
  | string
  | Array<
      | { when: string; step: string; reason?: string }
      | { otherwise: string; reason?: string }
    >

export interface StageDeclaration {
  steps: {
    id: string
    step: string
    when?: string
    with?: Parameters
    gate?: string
    next?: AuthoredNext
  }[]
}
export type StepDeclaration = Pick<
  ResolvedStep,
  'tasks' | 'taskFlow' | 'internetAccess'
>
export interface DefinitionPreview<T> {
  diagnostics: Diagnostic[]
  resolved: T | null
}

export interface FlowPreview {
  diagnostics: Diagnostic[]
  resolved: ResolvedFlow | null
}

export type StageInstanceId = string
export type StepInstanceId = `${StageInstanceId}.${string}`
export type ArtifactId = string
export type Gate = 'manual' | 'auto' | 'unattended'
export type ParameterValue =
  | string
  | number
  | boolean
  | null
  | ParameterValue[]
  | { [key: string]: ParameterValue }
export type Parameters = Record<string, ParameterValue>

export interface ResolvedFlow {
  key: FlowKey
  displayName: string
  stages: ResolvedStage[]
  dependencies: StepDependency[]
  artifacts: ResolvedArtifact[]
}

export interface ResolvedStage {
  id: StageInstanceId
  definition: DefinitionKey & { kind: 'stage' }
  displayName: string
  parameters: Parameters
  steps: ResolvedStep[]
}

export type BranchTarget = StepInstanceId | '$end' | '$fail'

/** Ordered choices. A missing condition is the final default or a direct jump. */
export interface StepBranch {
  target: BranchTarget
  when?: string
  reason?: string
  /** Returning control, not a forward dependency. */
  returning?: boolean
}

export interface ResolvedStep {
  id: StepInstanceId
  definition: DefinitionKey & { kind: 'step' }
  /** Resolved STEP.md path at the time the flow was resolved. */
  path: string
  description?: string
  displayName: string
  parameters: Parameters
  inputs: {
    id: ArtifactId
    required: boolean
    invalidateOnChange: boolean
    feedbackFrom?: StepInstanceId
  }[]
  next?: StepBranch[]
  outputs: ArtifactId[]
  modifies: ArtifactId[]
  gate: Gate
  model: string | null
  /** STEP web access declaration, not runtime consent. Absent in older captures. */
  internetAccess?: boolean
  tasks: ResolvedTask[]
  taskFlow: TaskFlow
  checks: PassCheck[]
}

export type StepDependency = {
  from: StepInstanceId
  to: StepInstanceId
} & (
  | { reason: 'stage_order' | 'run_after' }
  | { reason: 'artifact'; artifactId: ArtifactId }
)

export type ArtifactView = { title?: string } & (
  | { kind: 'document' | 'files' }
  | { kind: 'sections'; review?: boolean }
  | {
      kind: 'table'
      rows: string
      id: string
      columns: string[]
      review?: boolean
    }
)

export interface ResolvedArtifact {
  id: ArtifactId
  paths: string[]
  excludes: string[]
  schema?: string
  view?: ArtifactView
  source:
    | { kind: 'supplied'; writable: boolean }
    | { kind: 'output'; stepId: StepInstanceId; mode: 'create' | 'seed' }
  /** Dependency order, from the first writer to the last. */
  modifiers: StepInstanceId[]
  consumers: StepInstanceId[]
}

export type ResolvedTask = {
  id: string
  read: ArtifactId[]
  write: { artifactId: ArtifactId; from: 'direct' | 'response' }[]
  arguments: Parameters
} & (
  | { type: 'tool'; tool: string }
  | {
      type: 'llm'
      outputFormat: 'text' | 'markdown' | 'json'
      outputSchema?: string
      assets: string[]
      skills: string[]
    }
)

/** Static invocation labels are local to the step, distinct from runtime IDs. */
export interface ResolvedInvocation {
  id: string
  taskId: string
  arguments: Parameters
  /** Null ends the path. A list represents an LLM choice. */
  next: string | [string, ...string[]] | null
}

export type TaskFlow =
  | { runner: 'builtin'; invocations: ResolvedInvocation[] }
  | { runner: 'extension' }

interface Comparison {
  select: string
  measure: 'value' | 'length'
  operator: 'eq' | 'ne' | 'lt' | 'le' | 'gt' | 'ge'
  value: ParameterValue
}

export type PassCheck = { onFail: 'fail' | 'warn' } & (
  | { kind: 'exists'; artifact: ArtifactId }
  | ({ kind: 'json'; artifact: ArtifactId } & Comparison)
  | ({ kind: 'tool'; call: string } & Comparison)
  | { kind: 'extension'; check: string }
)

export type SiteScope = 'project' | 'user'
export interface Site {
  scope: SiteScope
  id: string
  source: string
  version: string
  commit: string
  status: 'installed' | 'missing' | 'invalid'
  links: { kind: DefinitionKind; name: string; alias: string }[]
  reason?: string
}
export type SiteChange = { scope: SiteScope; id: string } & (
  | { action: 'install'; source: string; version: string }
  | { action: 'update'; version: string; commit: string }
  | { action: 'restore' | 'uninstall'; commit: string }
)

export interface WorkflowApi {
  listSites(options?: RequestOptions): Promise<Site[]>
  changeSite(change: SiteChange): Promise<void>
  listFlows(options?: RequestOptions): Promise<FlowSummary[]>
  listDefinitions(
    kind: DefinitionKind,
    options?: RequestOptions,
  ): Promise<DefinitionSummary[]>
  selectFlow(key: FlowKey): Promise<void>
  resolveFlow(key: FlowKey, options?: RequestOptions): Promise<ResolvedFlow>
  getDefinitionTemplate(
    kind: DefinitionKind,
    options?: RequestOptions,
  ): Promise<string>
  getDefinition(
    key: DefinitionKey,
    options?: RequestOptions,
  ): Promise<DefinitionDocument>
  listCompanions(
    key: DefinitionKey,
    options?: RequestOptions,
  ): Promise<string[]>
  getCompanion(
    ref: CompanionRef,
    options?: RequestOptions,
  ): Promise<CompanionDocument>
  saveCompanion(request: CompanionWrite): Promise<CompanionDocument>
  deleteCompanion(request: {
    key: WritableDefinitionKey
    path: string
    revision: Revision
  }): Promise<void>
  createDefinition(
    request: CreateDefinitionRequest,
  ): Promise<DefinitionDocument>
  saveDefinition(request: SaveDefinitionRequest): Promise<DefinitionDocument>
  duplicateDefinition(
    request: DuplicateDefinitionRequest,
  ): Promise<DefinitionDocument>
  deleteDefinition(key: WritableDefinitionKey): Promise<void>
  validateDefinition(
    draft: DefinitionDraft,
    options?: RequestOptions,
  ): Promise<ValidationResult>
  previewStage(
    request: { stage: DefinitionKey; drafts?: DefinitionDraft[] },
    options?: RequestOptions,
  ): Promise<DefinitionPreview<StageDeclaration>>
  previewStep(
    request: { step: DefinitionKey; drafts?: DefinitionDraft[] },
    options?: RequestOptions,
  ): Promise<DefinitionPreview<StepDeclaration>>
  previewFlow(
    request: PreviewFlowRequest,
    options?: RequestOptions,
  ): Promise<FlowPreview>
  getDefinitionDependents(
    key: DefinitionKey,
    options?: RequestOptions,
  ): Promise<DefinitionSummary[]>
}
