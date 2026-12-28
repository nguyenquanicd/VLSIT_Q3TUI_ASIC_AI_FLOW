import { useLayoutEffect, useRef, useState } from 'react'
import type {
  AssistantReasoning,
  AssistantSession,
} from '../../../../api/assistant'
import type { ProjectClient } from '../../../../api/client'

type Request = Parameters<ProjectClient['assistant']['setReasoning']>[0]
type Selection = {
  client: ProjectClient
  revision: number
  override: string | null | undefined
  value: AssistantReasoning
}

export function useReasoning(
  client: ProjectClient,
  session: AssistantSession | undefined,
  revision: number,
  change: (request: Request, current: () => boolean) => Promise<boolean>,
) {
  const id = session?.id
  const override = session?.modelOverride
  const latest = useRef<Selection>(null)
  const [loaded, setLoaded] = useState<Selection | null>(null)
  const [opened, setOpened] = useState<Selection | null>(null)
  const [status, setStatus] = useState<'checking' | 'ready' | 'failed'>(
    'checking',
  )

  useLayoutEffect(() => {
    if (!id) return
    let request: AbortController | undefined
    function invalidate(discard = false) {
      request?.abort()
      latest.current = null
      setStatus('checking')
      if (discard) setLoaded(null)
      setOpened(null)
    }
    function load(sessionId: string) {
      invalidate()
      const controller = new AbortController()
      request = controller
      const { signal } = controller
      void client.assistant.getReasoning(sessionId, { signal }).then(
        (value) => {
          if (
            signal.aborted ||
            value.sessionId !== sessionId ||
            (override && value.model !== override)
          )
            return
          const selection = { client, revision, override, value }
          latest.current = selection
          setLoaded(selection)
          setStatus('ready')
        },
        () => {
          // Keep the last visible selection on a transient error, but do not
          // allow writes from a catalog we could not revalidate.
          if (!signal.aborted) setStatus('failed')
        },
      )
    }
    const stop = client.subscribe((event) => {
      if (event.type === 'session.ended') invalidate(true)
      else if (event.type === 'connection.changed') {
        if (event.state === 'connected') load(id)
        else invalidate()
      } else if (
        client.connectionState === 'connected' &&
        event.type === 'project.changed' &&
        (event.areas.includes('settings') ||
          event.areas.includes('connections') ||
          event.areas.includes('assistant_selection'))
      ) {
        load(id)
      }
    })
    if (client.connectionState === 'connected') load(id)
    return () => {
      request?.abort()
      latest.current = null
      stop()
    }
  }, [client, id, override, revision])

  const value =
    loaded?.client === client &&
    loaded.value.sessionId === id &&
    loaded.override === override
      ? loaded.value
      : undefined
  const available =
    !!value?.model &&
    status !== 'failed' &&
    (value.variants.length > 0 || value.variant !== null)
  const open = !!value && opened === loaded
  return {
    value,
    open,
    available,
    onOpenChange(next: boolean) {
      setOpened(
        next && available && status === 'ready' && loaded?.revision === revision
          ? loaded
          : null,
      )
    },
    async select(variant: string | null, beforeDisable: () => void) {
      if (
        !open ||
        !opened ||
        !value?.model ||
        latest.current !== opened ||
        (variant !== null && !value.variants.includes(variant))
      )
        return
      setOpened(null)
      const current = () => latest.current === opened
      const saved = await change(
        { sessionId: value.sessionId, model: value.model, variant },
        current,
      )
      if (saved && current()) {
        if (variant === null && value.variants.length === 0) beforeDisable()
        const selection = {
          ...opened,
          value: { ...value, variant, notice: undefined },
        }
        latest.current = selection
        setLoaded(selection)
      }
    },
  }
}
