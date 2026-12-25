import type {
  AssistantSession,
  AssistantSessionSummary,
  AssistantTurn,
} from '../../src/api/assistant'
import type { ProjectClient } from '../../src/api/client'

export async function resumeConversation(
  { assistant }: ProjectClient,
  draft: string,
) {
  const current = await assistant.getSession()
  const sessions: AssistantSessionSummary[] = (await assistant.listSessions())
    .items
  const next = sessions.find((session) => session.id !== current.id)
  if (!next) return
  const selected: AssistantSession = await assistant.switchSession(next.id)
  await assistant.saveDraft(draft, current.id)
  return { selected, draft: await assistant.getDraft() }
}

// Compile-only examples. The server clears the submitted conversation draft on acceptance.
export async function submitDraft({ assistant }: ProjectClient) {
  const { id: sessionId } = await assistant.getSession()
  const message = await assistant.getDraft()
  try {
    return await assistant.send({
      sessionId,
      message,
      context: { workbench: 'home' },
    })
  } catch (error) {
    return { error, draft: await assistant.getDraft() }
  }
}

export async function followUp(
  { assistant }: ProjectClient,
  turn: AssistantTurn,
) {
  await assistant.send({
    sessionId: turn.sessionId,
    message: 'Summarize this log afterwards.',
    context: { workbench: 'task_manager', toolCallId: 'call-2' },
    delivery: 'queue',
  })
  await assistant.newSession()
  return assistant.listMessages(turn.sessionId)
}

export function nextAction(
  { assistant, connections }: ProjectClient,
  turn: AssistantTurn,
) {
  const { state } = turn
  switch (state.status) {
    case 'running':
      return () => assistant.stop(turn.turnId)
    case 'held':
      if (state.request.action === 'retry')
        return () => connections.retryRequest(state.request.requestId)
      return state.request.action
    case 'confirmation':
      return {
        title: state.title,
        detail: state.detail,
        reason: state.reason,
        destructive: state.destructive,
        preview: state.hasDiff
          ? () => assistant.getConfirmationDiff(state.confirmationId)
          : undefined,
        allow: () => assistant.confirm(state.confirmationId, 'once'),
        always: state.rule
          ? () => assistant.confirm(state.confirmationId, 'always')
          : undefined,
        reject: (message?: string) =>
          assistant.confirm(state.confirmationId, 'reject', message),
      }
    case 'clarification':
      return state.question
    case 'rejected':
      return state.reason
    default:
      return state.status
  }
}

export async function inspect(
  { assistant }: ProjectClient,
  operationId: string,
) {
  const output = await assistant.getOperationOutput(operationId, { offset: 0 })
  const diff = await assistant.getOperationDiff(operationId)
  for (const rule of await assistant.listPermissionRules())
    await assistant.removePermissionRule(rule.id)
  return { output, diff }
}

export function observe(
  client: ProjectClient,
  sessionId: string,
  display: (text: string) => void,
) {
  return client.subscribe((event) => {
    if (event.type === 'assistant.operation' && event.sessionId === sessionId)
      display(`${event.operation.label}: ${event.operation.status}`)
    if (event.type === 'assistant.delta' && event.sessionId === sessionId)
      display(event.text)
    if (event.type === 'assistant.decision')
      display(`${event.actor}: ${event.decision} ${event.target.id}`)
  })
}
