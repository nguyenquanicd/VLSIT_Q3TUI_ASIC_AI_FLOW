import { useEffect, useState } from 'react'
import { useProject } from '@tui/features/project/lib/client'

/** Whether the effective Settings let the Assistant act without asking. */
export function useFullPermissions() {
  const client = useProject()
  const [full, setFull] = useState(false)
  useEffect(() => {
    let request: AbortController | undefined
    async function load() {
      request?.abort()
      request = new AbortController()
      const { signal } = request
      try {
        const view = await client.settings.get('session', { signal })
        if (signal.aborted) return
        const field = view.fields.find(
          ({ path }) => path[0] === 'assistant' && path[1] === 'permissions',
        )
        setFull(field?.effective?.value === 'full')
      } catch {
        // Keep the last known value. The next change or connection reads again.
      }
    }
    const stop = client.subscribe((event) => {
      if (
        (event.type === 'connection.changed' && event.state === 'connected') ||
        (event.type === 'project.changed' && event.areas.includes('settings'))
      )
        void load()
    })
    void load()
    return () => {
      request?.abort()
      stop()
    }
  }, [client])
  return full
}
