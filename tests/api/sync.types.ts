import type { AssistantEvent } from '../../src/api/assistant'
import type { ProjectClient } from '../../src/api/client'
import type { ToolCallId } from '../../src/api/common'
import type { ProjectSnapshot } from '../../src/api/sync'

// Example for the summary reader only. Detail listeners stay subscribed separately.
export async function loadSummary(
  client: Pick<ProjectClient, 'subscribe' | 'getSnapshot'>,
) {
  let latest = -1
  const unsubscribe = client.subscribe((event) => {
    if (
      event.type === 'project.changed' ||
      event.type === 'problems.updated' ||
      event.type === 'problems.cleared'
    )
      latest = Math.max(latest, event.revision)
  })
  try {
    let snapshot: ProjectSnapshot
    do {
      snapshot = await client.getSnapshot()
    } while (latest > snapshot.revision)
    return snapshot
  } finally {
    unsubscribe()
  }
}

// The caller selects the message by session and message ID before merging.
export function mergeText(
  current: string,
  delta: Extract<AssistantEvent, { type: 'assistant.delta' }>,
) {
  if (delta.offset > current.length) return null
  return current + delta.text.slice(current.length - delta.offset)
}

export async function resumeLogs(
  { tools }: ProjectClient,
  cursors: Map<ToolCallId, string>,
  append: (id: ToolCallId, text: string) => void,
) {
  for (const [id, after] of cursors) {
    const chunk = await tools.readLog(id, { after })
    append(id, chunk.text)
    cursors.set(id, chunk.next)
  }
}

export function openConversation(
  client: ProjectClient,
  snapshot: ProjectSnapshot,
) {
  return client.assistant.listMessages(snapshot.assistantSessionId)
}

export function checkSummary(snapshot: ProjectSnapshot) {
  // @ts-expect-error Conversation history is loaded separately.
  void snapshot.messages
  // @ts-expect-error Tool logs are read by call ID.
  void snapshot.tools[0]?.log
}
