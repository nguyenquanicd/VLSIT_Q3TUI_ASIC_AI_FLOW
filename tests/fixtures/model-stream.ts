import type {
  ModelReply,
  ModelSend,
} from '../../src/server/runtime/models/types'

export function modelStream() {
  const requests: { push(delta: string): void; finish(): void }[] = []
  const send: ModelSend = ({ onText, signal }) => {
    const reply = Promise.withResolvers<ModelReply>()
    let text = ''
    const abort = () => reply.reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    requests.push({
      push(delta) {
        text += delta
        onText(delta)
      },
      finish() {
        reply.resolve({ text, tokens: {} })
      },
    })
    return reply.promise.finally(() =>
      signal.removeEventListener('abort', abort),
    )
  }
  async function next() {
    for (let i = 0; i < 100; i++) {
      const request = requests.shift()
      if (request) return request
      await Bun.sleep(10)
    }
    throw Error('No model request received')
  }
  return { send, next }
}
