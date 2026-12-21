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
const sessions = new WeakMap<ProjectClient, Map<string, Draft>>()
export function editorDrafts(client: ProjectClient) {
  let drafts = sessions.get(client)
  if (!drafts) {
    drafts = new Map()
    sessions.set(client, drafts)
  }
  return drafts
}

export function newDocuments(client: ProjectClient) {
  return Array.from(editorDrafts(client).values()).flatMap((d) =>
    d.newFile ? [d.newFile] : [],
  )
}
