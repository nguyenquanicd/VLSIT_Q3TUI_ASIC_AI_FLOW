import {
  type Agent,
  AgentFailure,
  type AgentHost,
  type AgentTurn,
} from '../../src/server/assistant/agent'
import { continuation } from '../../src/server/assistant/agent-format'
import {
  ModelFailure,
  type ModelInput,
  type ModelSend,
} from '../../src/server/runtime/models/types'

/** A reply that makes the replying agent call one server tool. */
export const q3 = (tool: string, input: unknown = {}) =>
  `TOOL ${JSON.stringify({ tool, input })}`

const parsed = (value: string) => {
  try {
    return JSON.parse(value)
  } catch {
    return value
  }
}

/** The binding and message of one submitted prompt. */
function submitted(prompt: string) {
  const match =
    /<workbench_context>\n(.*)\n<\/workbench_context>\n\n([\s\S]*)$/.exec(
      prompt,
    )
  return {
    binding: parsed(match?.[1] ?? 'null'),
    message: match?.[2] ?? prompt,
  }
}

/**
 * An agent driven by a model reply function. Each call sees the user message,
 * its binding, the tool results of the turn and steered messages.
 */
export function replyingAgent(reply: ModelSend): Agent {
  const sessions = new Map<string, { role: string; text: string }[]>()
  /** The unfinished request of a session, resumed after a failed call. */
  const unfinished = new Map<
    string,
    ReturnType<typeof submitted> & { observations: unknown[] }
  >()
  let count = 0
  return {
    start(turn, host) {
      const id = turn.agentSessionId ?? `sdk-${++count}`
      const messages = sessions.get(id) ?? []
      sessions.set(id, messages)
      const steers: string[] = []
      let open = true
      async function run() {
        host.session(id)
        host.delivered()
        const request = (turn.prompt === continuation &&
          unfinished.get(id)) || {
          ...submitted(turn.prompt),
          observations: [] as unknown[],
        }
        unfinished.set(id, request)
        const { binding, message, observations } = request
        for (let calls = 0; ; ) {
          await host.beforeCall('primary')
          turn.signal.throwIfAborted()
          const guidance = steers.map(submitted)
          const prompt = JSON.stringify({
            messages,
            binding,
            user: message,
            observations,
            guidance,
          })
          let streamed = ''
          const response = await reply({
            prompt,
            signal: turn.signal,
            connectionId: turn.connectionId,
            modelId: turn.modelId,
            onText(chunk: string) {
              if (chunk.startsWith('TOOL ')) return
              streamed += chunk
              host.text(chunk)
            },
          } as ModelInput).catch((error) => {
            if (!(error instanceof ModelFailure)) throw error
            throw new AgentFailure(error.kind, { retryAt: error.retryAt })
          })
          turn.signal.throwIfAborted()
          host.usage('primary', response)
          const { text } = response
          if (steers.length !== guidance.length) continue
          if (!text.startsWith('TOOL ')) {
            host.text(text.slice(streamed.length))
            messages.push({ role: 'user', text: message })
            messages.push({ role: 'assistant', text })
            return
          }
          const { tool, input } = JSON.parse(text.slice(5))
          const callId = `${id}-${++count}-${++calls}`
          host.toolStart({ id: callId, name: tool, input })
          const result = await host.execute(tool, callId, input, turn.signal)
          host.toolEnd({
            id: callId,
            status: 'completed',
            output: result.content,
          })
          observations.push({ request: text, result: parsed(result.content) })
          if (tool === 'q3_ask_user') return
        }
      }
      return {
        async steer(text) {
          if (!open) return false
          steers.push(text)
          return true
        },
        done: run().finally(() => {
          open = false
        }),
      }
    },
  }
}

export type Script = (run: {
  turn: AgentTurn
  host: AgentHost
  /** Messages steered into this run so far. */
  steers: string[]
  /** One metered model call. */
  step(text?: string): Promise<void>
  /** A working tool that asks the server for permission before running. */
  tool(
    name: string,
    input: unknown,
    options?: {
      action?: string
      resources?: string[]
      output?: string
      diff?: { path: string; patch: string }
    },
  ): Promise<{ allowed: boolean; message?: string }>
  /** A server tool. */
  call(name: string, input: unknown): Promise<string>
}) => Promise<void>

/** An agent without a provider. Each started run takes the next script. */
export function scriptedAgent(scripts: Script[] = []) {
  const turns: AgentTurn[] = []
  let calls = 0
  const agent: Agent = {
    start(turn, host) {
      turns.push(turn)
      const script = scripts.shift()
      const steers: string[] = []
      let open = true
      async function run() {
        host.session(turn.agentSessionId ?? `sdk-${turns.length}`)
        host.delivered()
        await script?.({
          turn,
          host,
          steers,
          async step(text) {
            await host.beforeCall('primary')
            turn.signal.throwIfAborted()
            if (text) host.text(text)
            host.usage('primary', {
              tokens: { input: 2, output: 1 },
              charge: { amount: 1, currency: 'USD' },
            })
          },
          async tool(name, input, options = {}) {
            const id = `call-${++calls}`
            const { action = name, output, diff } = options
            const command = (input as { command?: string }).command
            const resources = options.resources ?? [command ?? '*']
            host.toolStart({ id, name, input })
            const verdict = await host.evaluate(
              { action, resources, ...(command && { command }) },
              id,
            )
            let allowed = verdict.effect === 'allow'
            let message = verdict.message
            if (verdict.effect === 'ask') {
              const reply = await host.permission({
                requestId: id,
                callId: id,
                action,
                resources,
                ...(diff && { diff }),
              })
              allowed = reply.reply === 'once'
              message = reply.reply === 'reject' ? reply.message : undefined
            }
            turn.signal.throwIfAborted()
            host.toolEnd(
              allowed
                ? {
                    id,
                    status: 'completed',
                    ...(output !== undefined && { output }),
                    ...(diff && { diff }),
                  }
                : { id, status: 'failed', reason: message ?? 'Denied.' },
            )
            return { allowed, message }
          },
          async call(name, input) {
            const id = `call-${++calls}`
            host.toolStart({ id, name, input })
            const result = await host.execute(name, id, input, turn.signal)
            host.toolEnd({ id, status: 'completed', output: result.content })
            return result.content
          },
        })
      }
      return {
        async steer(text) {
          if (!open) return false
          steers.push(text)
          return true
        },
        done: run().finally(() => {
          open = false
        }),
      }
    },
  }
  return { agent, turns, scripts }
}
