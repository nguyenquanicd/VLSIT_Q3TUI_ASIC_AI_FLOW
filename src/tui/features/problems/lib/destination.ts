import { useSearchParams } from 'tcn-router/navigation'
import { useProject } from '@tui/features/project/lib/client'
import type { ProjectClient } from '../../../../api/client'
import type { SourceLocation } from '../../../../api/common'
import { ApiError } from '../../../../api/error'
import type { ProblemDetails } from '../../../../api/problems'
import type { FieldPath, SettingsLayer } from '../../../../api/settings'
import type { DefinitionKey } from '../../../../api/workflow'

export type SettingDestination = {
  kind: 'setting'
  layer: SettingsLayer
  path: FieldPath
}
type Destination =
  | SettingDestination
  | {
      kind: 'definition'
      definition: DefinitionKey
      location?: SourceLocation
      revision: string
    }
// Only a client-local token goes in navigation history. Never serialize diagnostics or paths into URLs.
const pending = new WeakMap<
  ProjectClient,
  { token: string; destination: Destination }
>()

// A flow preview can report a problem in a referenced stage or step.
// Match a server-listed key and its document path, never open an arbitrary path.
async function sourceDocument(
  client: ProjectClient,
  definition: DefinitionKey,
  location?: SourceLocation,
) {
  const path = location?.path.replaceAll('\\', '/')
  const doc = await client.workflow.getDefinition(definition)
  if (
    !path ||
    path === doc.key.id ||
    path === doc.path.replaceAll('\\', '/') ||
    path === `${definition.kind.toUpperCase()}.md`
  )
    return doc
  const parts = path.split('/')
  const kind =
    parts.at(-1) === 'STEP.md'
      ? 'step'
      : parts.at(-1) === 'STAGE.md'
        ? 'stage'
        : undefined
  if (kind && definition.kind === 'flow') {
    for (const { key } of await client.workflow.listDefinitions(kind)) {
      if (key.id !== parts.at(-2)) continue
      const other = await client.workflow.getDefinition(key)
      if (other.path.replaceAll('\\', '/') === path) return other
    }
  }
  throw new ApiError('CONFLICT', 'The reported source location has changed.')
}

export async function problemDestination(
  client: ProjectClient,
  action: ProblemDetails['actions'][number],
  { target, location, detail }: ProblemDetails,
): Promise<Destination | undefined> {
  if (action === 'open_definition' && target.kind === 'definition') {
    const doc = await sourceDocument(client, target.definition, location)
    if (
      detail?.kind === 'definition' &&
      detail.revision !== undefined &&
      detail.revision !== doc.revision
    )
      throw new ApiError('CONFLICT', 'The reported definition has changed.')
    return {
      kind: 'definition',
      definition: doc.key,
      location,
      revision: doc.revision,
    }
  }
  if (action === 'select_model')
    return {
      kind: 'setting',
      layer: target.kind === 'setting' ? target.layer : 'user',
      path: ['llm', 'model'],
    }
  if (action === 'open_settings' && target.kind === 'setting') return target
  if (action === 'open_settings' && target.kind === 'tool') {
    const view = await client.settings.get('project')
    const source = view.fields.find(
      ({ path }) =>
        path[0] === 'tools' && path[1] === target.tool && path[2] === 'cmd',
    )?.effective?.source
    return {
      kind: 'setting',
      layer: source && source !== 'defaults' ? source : 'project',
      path: ['tools', target.tool, 'cmd'],
    }
  }
  if (
    (action === 'open_settings' || action === 'reconnect') &&
    target.kind === 'connection'
  )
    return {
      kind: 'setting',
      layer: 'user',
      path: ['llm', 'connections', target.connectionId],
    }
}

export function rememberDestination(
  client: ProjectClient,
  destination: Destination,
) {
  const token = crypto.randomUUID()
  pending.set(client, { token, destination })
  return token
}

export function useProblemDestination() {
  const token = useSearchParams().get('problem')
  const item = pending.get(useProject())
  return item?.token === token ? item.destination : undefined
}
