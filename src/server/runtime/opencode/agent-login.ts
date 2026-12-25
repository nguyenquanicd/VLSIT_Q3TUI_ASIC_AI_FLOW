import type { Plugin } from '@opencode/plugin'
import { ModelFailure } from '../models/types'

/**
 * A connection's login database. It holds no session, so opening a host on it
 * resumes nothing. Resolving refreshes an expired login under the shared lock.
 */
export function loginStore(database: string) {
  async function open() {
    const { OpenCode } = await import('@opencode/sdk')
    let context: Plugin.Context | undefined
    const host = await OpenCode.create({
      database: { path: database },
      models: { fetch: false, snapshot: true },
      config: { project: false, claude: false },
      log: { emit: () => {} },
      // It sends no model request, whatever it finds. Refreshing does not
      // pass through here.
      fetch: async () => new Response(null, { status: 403 }),
      plugins: [
        {
          id: 'q3studio-login',
          async setup(ctx) {
            context = ctx
          },
        },
      ],
    })
    try {
      // Plugins start with the first request that needs them.
      for (let i = 0; !context && i < 100; i++) {
        await host.model.list()
        await Bun.sleep(50)
      }
      if (!context) throw new ModelFailure('invalid')
    } catch (error) {
      await host.close()
      throw error
    }
    return { integration: context.integration, close: () => host.close() }
  }
  let opened: ReturnType<typeof open> | undefined

  return {
    /** The active credential. Its ID identifies a login that names no account. */
    async resolve(integrationID: string) {
      opened ??= open().catch((error) => {
        opened = undefined
        throw error
      })
      const { integration } = await opened
      const connection = await integration.connection.active(integrationID)
      const value =
        connection && (await integration.connection.resolve(connection))
      if (!connection || !value) throw new ModelFailure('auth')
      return {
        ...value,
        id: 'id' in connection ? String(connection.id) : '',
      }
    },
    async close() {
      await (await opened?.catch(() => undefined))?.close()
    },
  }
}

export type LoginStore = ReturnType<typeof loginStore>
