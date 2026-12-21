import { useEffect, useState } from 'react'
import type { ProjectClient } from '../../../../api/client'
import type { Problem } from '../../../../api/problems'
export function useProblems(client: ProjectClient) {
  const [items, setItems] = useState<Problem[]>([])
  const [error, setError] = useState('')
  useEffect(() => {
    let generation = 0
    let controller: AbortController | undefined
    async function refresh() {
      const current = ++generation
      controller?.abort()
      if (client.connectionState !== 'connected') {
        setError('Problems unavailable while disconnected.')
        return
      }
      controller = new AbortController()
      const { signal } = controller
      try {
        const all: Problem[] = []
        let cursor: string | undefined
        do {
          const page = await client.problems.list({ cursor }, { signal })
          all.push(...page.items)
          cursor = page.nextCursor
        } while (cursor && current === generation)
        if (current === generation) {
          setItems(all)
          setError('')
        }
      } catch {
        if (current === generation) setError('Unable to load problems.')
      }
    }
    const unsubscribe = client.subscribe((event) => {
      if (
        event.type === 'problems.updated' ||
        event.type === 'problems.cleared' ||
        (event.type === 'project.changed' &&
          event.areas.some((area) =>
            [
              'project',
              'workflow',
              'settings',
              'tools',
              'connections',
              'execution',
              'assistant',
            ].includes(area),
          )) ||
        event.type === 'connection.changed'
      )
        void refresh()
    })
    void refresh()
    return () => {
      generation++
      controller?.abort()
      unsubscribe()
    }
  }, [client])
  return { items, error }
}
