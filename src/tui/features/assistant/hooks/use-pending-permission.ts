import { useRenderer } from '@opentui/react'
import { useEffect, useRef, useState } from 'react'
import type { AssistantTurn } from '../../../../api/assistant'
import type { ProjectClient } from '../../../../api/client'

/**
 * The permission request waiting in the current conversation, tracked outside
 * the panel so it stays noticeable while the panel is closed or scrolled away.
 */
export function usePendingPermission(client: ProjectClient) {
  const renderer = useRenderer()
  const [pending, setPending] = useState<string>()
  const [shown, setShown] = useState<string>()
  // Set by the user's selection and consumed by the request once it is laid out.
  const reveal = useRef(false)

  useEffect(() => {
    const lifetime = new AbortController()
    let sessionId: string | undefined
    let current: { turnId: string; confirmationId: string } | undefined
    // The full history read in flight, and the turn updates received during it.
    let reading: AbortController | undefined
    let during: AssistantTurn[] = []
    let checkAgain = false

    function apply({ turnId, state }: Pick<AssistantTurn, 'turnId' | 'state'>) {
      if (state.status === 'confirmation')
        current = { turnId, confirmationId: state.confirmationId }
      else if (current?.turnId === turnId) current = undefined
    }

    async function read() {
      reading?.abort()
      const controller = new AbortController()
      reading = controller
      during = []
      const { signal } = controller
      try {
        const session = await client.assistant.getSession({ signal })
        let found: typeof current
        let cursor: string | undefined
        do {
          const page = await client.assistant.listMessages(
            session.id,
            { cursor },
            { signal },
          )
          if (signal.aborted) return
          for (const { turnId, state } of page.items)
            if (state.status === 'confirmation')
              found = { turnId, confirmationId: state.confirmationId }
          cursor = page.nextCursor
        } while (cursor)
        sessionId = session.id
        current = found
        // Updates received during the read are newer than its pages.
        for (const turn of during)
          if (turn.sessionId === sessionId) apply(turn)
          else checkAgain = true
        setPending(current?.confirmationId)
      } catch {
        // Keep the last known request. The next change or connection reads again.
      } finally {
        if (reading === controller) {
          reading = undefined
          if (checkAgain) void checkSession()
        }
      }
    }

    // Reads the history only after a session switch, and never cancels a read.
    async function checkSession() {
      checkAgain = !!reading
      if (reading) return
      try {
        const session = await client.assistant.getSession({
          signal: lifetime.signal,
        })
        if (lifetime.signal.aborted || session.id === sessionId) return
        if (reading) checkAgain = true
        else void read()
      } catch {
        // The next change or connection reads again.
      }
    }

    const stop = client.subscribe((event) => {
      if (event.type === 'connection.changed' && event.state === 'connected')
        void read()
      else if (event.type === 'assistant.updated') {
        if (reading) during.push(event.turn)
        if (event.turn.sessionId === sessionId) {
          apply(event.turn)
          setPending(current?.confirmationId)
        } else if (!reading) void read()
      } else if (
        event.type === 'project.changed' &&
        event.areas.includes('assistant')
      )
        void checkSession()
    })
    void read()
    return () => {
      lifetime.abort()
      reading?.abort()
      stop()
    }
  }, [client])

  return {
    /** A request is waiting, whether or not it is on screen. */
    pending: !!pending,
    /** A request is waiting out of sight. */
    needed: !!pending && pending !== shown,
    setShown,
    reveal,
    requestReveal() {
      reveal.current = true
      renderer.requestRender()
    },
  }
}
