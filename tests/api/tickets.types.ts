import type { ProjectClient } from '../../src/api/client'
import type { FlowKey, TicketId } from '../../src/api/common'
import type { AnswerTarget, Question } from '../../src/api/tickets'

// Compile-only examples of the shared feed, ticket composer and answer scope.
export async function openThread(client: ProjectClient, flow: FlowKey) {
  const feed = await client.tickets.listMessages({ flow })
  const message = feed.items[0]
  if (!message) return
  const { ticketId } = message
  const thread = await client.tickets.listMessages({ ticketId })
  const participants = await client.tickets.listParticipants(ticketId)
  return { thread, participants }
}

export function answerTarget(question: Question): AnswerTarget {
  return {
    questionId: question.id,
    workId: question.context.workId,
    revision: question.context.revision,
  }
}

export function shareDecision(
  client: ProjectClient,
  dv: Question,
  lint: Question,
) {
  return client.tickets.submitAnswer({
    questions: [answerTarget(dv), answerTarget(lint)],
    content: 'Use asynchronous active-low reset.',
  })
}

export async function invalidRequests(
  client: ProjectClient,
  flow: FlowKey,
  ticketId: TicketId,
) {
  const tickets = client.tickets
  // @ts-expect-error A message query selects one feed or one thread.
  await tickets.listMessages({ flow, ticketId })
  const mention = {
    participant: { type: 'step', stepId: 'dv.simulation' },
  } as const
  const message = { content: 'Explain the evidence.', mentions: [mention] }
  // @ts-expect-error A mention requires an existing ticket thread.
  await tickets.sendMessage(message)
  await tickets.sendMessage({
    ticketId,
    ...message,
    // @ts-expect-error The client cannot choose the sender.
    sender: { type: 'assistant' },
  })
  await tickets.submitAnswer({
    // @ts-expect-error A decision must target at least one question.
    questions: [],
    content: 'Use active-low reset.',
  })
}
