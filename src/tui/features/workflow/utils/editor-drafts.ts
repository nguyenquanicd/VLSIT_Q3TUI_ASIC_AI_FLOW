import type { ProjectClient } from '../../../../api/client'
import type {
  DefinitionDocument,
  DefinitionKey,
} from '../../../../api/workflow'

type Draft = {
  newFile?: DefinitionDocument
  baseFile?: DefinitionDocument
  deleted?: boolean
  focused?: boolean
  baseContent?: string
  key: DefinitionKey
  content: string
  cursor: number
  revision: string
}
type PendingWrite = {
  content: string
  settled: Promise<void>
  result?: DefinitionDocument
}
const writes = new WeakMap<Map<string, Draft>, Map<string, PendingWrite>>()
const sessions = new WeakMap<
  ProjectClient | ProjectClient['project'],
  Map<string, Draft>
>()
export function editorDrafts(client: ProjectClient) {
  // Keep manager drafts across client view refreshes without exposing them in
  // the observer view or sharing them with another connection.
  const owner = client.info.access === 'read_only' ? client : client.project
  let drafts = sessions.get(owner)
  if (!drafts) {
    drafts = new Map()
    sessions.set(owner, drafts)
  }
  return drafts
}

export function definitionWrites(drafts: Map<string, Draft>) {
  let pending = writes.get(drafts)
  if (!pending) {
    pending = new Map()
    writes.set(drafts, pending)
  }
  return pending
}

export function checkDefinitionDrafts(client: ProjectClient) {
  if (sessions.get(client.project)?.size)
    throw Error(
      'Save or discard unsaved definitions in Flow Manager before switching projects.',
    )
}

export function newDocuments(client: ProjectClient) {
  return Array.from(editorDrafts(client).values()).flatMap((d) =>
    d.newFile ? [d.newFile] : [],
  )
}

export function attachNewDraft(
  drafts: ReturnType<typeof editorDrafts>,
  local: DefinitionDocument,
  disk: DefinitionDocument,
) {
  const draft = drafts.get(local.path)
  if (!draft?.newFile) return
  drafts.delete(local.path)
  // Keep the empty base revision: this draft has not seen any saved revision.
  drafts.set(disk.path, {
    ...draft,
    newFile: undefined,
    baseFile: disk,
    baseContent: local.content,
  })
}
