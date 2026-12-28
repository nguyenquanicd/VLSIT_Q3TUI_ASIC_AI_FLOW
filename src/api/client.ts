import type { ArtifactApi } from './artifacts'
import type { AssistantApi } from './assistant'
import type { RequestOptions } from './common'
import type { ExecutionApi } from './execution'
import type { ProblemApi } from './problems'
import type { ClientInfo, ProjectApi, ProjectInfo } from './project'
import type { ReviewApi } from './review'
import type { ConnectionApi, SettingsApi } from './settings'
import type { ClientEvent, ConnectionState, ProjectSnapshot } from './sync'
import type { TicketApi } from './tickets'
import type { ToolApi, WorkspaceApi } from './tools'
import type { UsageApi } from './usage'
import type { WorkflowApi } from './workflow'

/** Available before a project server connection exists. */
export interface ProjectLauncher {
  /** Foreground user's display preference, independent of project access. */
  editorWrap?: {
    get(): Promise<boolean>
    set(enabled: boolean): Promise<void>
  }
  /** Foreground terminal only. Never send a CLI command or path over IPC. */
  signInClaude?(connectionId: string, signal: AbortSignal): Promise<void>
  /** File → New: reject an existing project at this exact path without modifying it. */
  createProject(path: string): Promise<ProjectInfo>
  /** Target exactly this directory, even inside another project. */
  initializeProject(path: string): Promise<ProjectInfo>
  /** Search this directory and its ancestors without modifying them. */
  discoverProject(path: string): Promise<ProjectInfo>
  /** Discover the project and attach to its server, starting it if needed. */
  openProject(path: string): Promise<ProjectClient>
}

export interface ProjectClient {
  readonly info: ClientInfo
  readonly project: ProjectApi
  readonly workflow: WorkflowApi
  readonly execution: ExecutionApi
  readonly artifacts: ArtifactApi
  readonly review: ReviewApi
  readonly tickets: TicketApi
  readonly workspace: WorkspaceApi
  readonly tools: ToolApi
  readonly assistant: AssistantApi
  readonly settings: SettingsApi
  readonly connections: ConnectionApi
  readonly usage: UsageApi
  readonly problems: ProblemApi
  readonly connectionState: ConnectionState
  getSnapshot(options?: RequestOptions): Promise<ProjectSnapshot>
  subscribe(listener: (event: ClientEvent) => void): () => void
  /** Detach this client without ending the shared session or pausing work. */
  close(): Promise<void>
}
