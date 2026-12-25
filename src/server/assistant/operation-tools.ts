/**
 * The Q3 operations offered to the Assistant agent. Trust decisions,
 * connections and credentials, budget increases, permission settings and
 * rules, and Assistant sessions are deliberately absent. So are review item
 * confirmation, feedback decisions and manual edit confirmation, which the
 * application records as the user's own action.
 */

import type { AgentTool } from './agent'
import {
  type Definition,
  type Dependencies,
  text,
  tool,
} from './operation-tools-base'
import { readDefinitions } from './operation-tools-reads'
import { writeDefinitions } from './operation-tools-writes'
import type { Call, Decisions } from './types'

function assistantDefinitions({ reference }: Dependencies): Definition[] {
  return [
    {
      name: 'q3_reference',
      label: 'Read workflow reference',
      description:
        'Get the flow, stage and step definition schemas, rules and examples. Read it before writing definitions. Continue a cut result with offset.',
      paged: true,
      run: async () => ({ value: reference() }),
    },
    {
      name: 'q3_ask_user',
      label: 'Ask the user',
      description:
        'Ask the user when the target or scope is ambiguous or a decision is theirs. Then stop and wait: the turn ends and the answer arrives as the next message.',
      kind: 'question',
      properties: { question: text('One clear question.') },
      required: ['question'],
      async run(input, { context }) {
        context.clarify(input.question as string)
        return {
          value:
            'Shown to the user. Stop now and wait; the answer arrives as the next message.',
        }
      },
    },
  ]
}

export function operationTools(
  call: Call,
  decisions: Decisions,
  reference: () => string,
): AgentTool[] {
  const dependencies = { call, decisions, reference }
  return [
    ...readDefinitions(),
    ...writeDefinitions(),
    ...assistantDefinitions(dependencies),
  ].map((definition) => tool(dependencies, definition))
}
