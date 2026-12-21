import { createHostClipboard } from '@opentui/core'

export const clipboard = {
  async readText() {
    const host = createHostClipboard()
    try {
      const result = await host.read({
        preferredTypes: ['text/plain;charset=utf-8', 'text/plain'],
      })
      return result.status === 'read'
        ? new TextDecoder().decode(result.representation.bytes)
        : null
    } finally {
      await host.dispose()
    }
  },
  async writeText(text: string) {
    const host = createHostClipboard()
    try {
      return (await host.writeText(text)).status === 'written'
    } finally {
      await host.dispose()
    }
  },
}
