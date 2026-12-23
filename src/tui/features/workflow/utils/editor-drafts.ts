import type { ProjectClient } from '../../../../api/client'
import type {
  DefinitionDocument,
  DefinitionKey,
} from '../../../../api/workflow'

type Draft = {
  newFile?: DefinitionDocument
  key: DefinitionKey
  content: string
  cursor: number
  revision: string
}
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
