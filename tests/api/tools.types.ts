import type { ProjectClient } from '../../src/api/client'
import type { ToolCallId } from '../../src/api/common'

export async function checkSetup(client: ProjectClient) {
  for (const check of await client.tools.check()) {
    if (check.status !== 'untrusted') continue
    const { source, revision } = check
    return {
      trust: () => client.workspace.trustExternalSource(source, revision),
      deny: () => client.workspace.denyExternalSource(source, revision),
    }
  }
}

export async function inspectLogs(
  client: ProjectClient,
  a: ToolCallId,
  b: ToolCallId,
) {
  const { tools } = client
  const first = await tools.readLog(a)
  const second = await tools.readLog(b, { tail: 200 })
  if (first.previous !== null)
    await tools.readLog(a, { before: first.previous })
  return Promise.all([
    tools.readLog(a, { after: first.next }),
    tools.readLog(b, { after: second.next }),
  ])
}

export async function retryInterrupted(client: ProjectClient, id: ToolCallId) {
  const call = await client.tools.getCall(id)
  if (!call.actions.includes('retry')) return
  const attempt = await client.tools.retry(id)
  return {
    previous: attempt.retryOf,
    current: attempt.id,
    originalLog: await client.tools.readLog(id),
  }
}

export function invalidRequests(client: ProjectClient, id: ToolCallId) {
  // @ts-expect-error Trust requires the exact revision.
  client.workspace.trustExternalSource('addons.ts')
  // @ts-expect-error A log read has a single direction.
  client.tools.readLog(id, { before: 'start', after: 'end' })
}
