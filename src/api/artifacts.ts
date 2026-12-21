import type {
  FlowKey,
  Page,
  PageRequest,
  RequestOptions,
  Revision,
  StepRunId,
  Timestamp,
  WorkId,
} from './common'
import type { ResultFreshness } from './execution'
import type { ArtifactId, ParameterValue, StepInstanceId } from './workflow'

export interface ArtifactKey {
  flow: FlowKey
  artifactId: ArtifactId
}

export interface ArtifactRef extends ArtifactKey {
  revision: Revision
}

export type ArtifactContext =
  { kind: 'target' } | { kind: 'worktree'; workId: WorkId }

export interface ArtifactFile {
  path: string
  size: number
  binary: boolean
  /** Available only for an authorized, editable local copy. */
  editorPath?: string
}

export type ArtifactRevision = ArtifactRef & {
  createdAt: Timestamp
  files: ArtifactFile[]
  context: ArtifactContext
  freshness: ResultFreshness
} & (
    | { origin: 'supplied' | 'manual'; workId?: WorkId; usable: boolean }
    | { origin: 'step'; workId: WorkId; stepRunId: StepRunId; usable: boolean }
    | {
        origin: 'failed_attempt'
        workId: WorkId
        stepRunId: StepRunId
        usable: false
      }
  )

export interface FileContentRequest extends ArtifactRef, PageRequest {
  path: string
}

export interface FileContent {
  encoding: 'utf8' | 'base64'
  content: string
  nextCursor?: string
}

export interface FileDiff {
  path: string
  change: 'added' | 'modified' | 'deleted'
  /** Binary changes have no textual patch. */
  patch: string | null
}

export interface MarkdownSection {
  /** Stable marker ID for reviewed content, otherwise a navigation key. */
  id: string
  title: string
  /** Heading level 1-6, or 0 for introductory text. */
  level: number
  /** Changes with the title or direct body, independent of nesting. */
  revision: Revision
  /** Direct Markdown without the marker, heading or descendants. Empty for groups. */
  content: string
}

export type OutputView = { title: string } & (
  | { kind: 'document'; file: ArtifactFile }
  | { kind: 'files'; files: Page<ArtifactFile> }
  | {
      kind: 'sections'
      sections: Page<MarkdownSection>
    }
  | {
      kind: 'table'
      columns: string[]
      rows: Page<{
        id: string
        revision: Revision
        values: Record<string, ParameterValue>
      }>
    }
)

export interface ManualEdit {
  id: string
  /** Identifies the exact diff shown to the user. */
  revision: Revision
  source: ArtifactContext
  artifacts: ArtifactKey[]
  changes: FileDiff[]
  affectedSteps: StepInstanceId[]
}

export type ConfirmManualEditRequest = Pick<ManualEdit, 'id' | 'revision'> &
  (
    | { action: 'leave_pending' | 'use_committed' }
    | { action: 'commit' | 'import' | 'move'; paths: [string, ...string[]] }
  )

export interface ArtifactApi {
  getRevision(
    request: ArtifactRef & { context: ArtifactContext },
    options?: RequestOptions,
  ): Promise<ArtifactRevision>
  listRevisions(
    request: ArtifactKey & PageRequest & { context: ArtifactContext },
    options?: RequestOptions,
  ): Promise<Page<ArtifactRevision>>
  getFileContent(
    request: FileContentRequest,
    options?: RequestOptions,
  ): Promise<FileContent>
  getDiff(
    request: ArtifactKey & PageRequest & { from: Revision; to: Revision },
    options?: RequestOptions,
  ): Promise<Page<FileDiff>>
  getOutputView(
    request: ArtifactRef &
      PageRequest & { stepRunId: StepRunId; path?: string },
    options?: RequestOptions,
  ): Promise<OutputView>
  listManualEdits(
    request?: PageRequest,
    options?: RequestOptions,
  ): Promise<Page<ManualEdit>>
  confirmManualEdit(request: ConfirmManualEditRequest): Promise<ArtifactRef[]>
}
