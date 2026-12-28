import { useEffect, useLayoutEffect, useReducer, useRef, useState } from 'react'
import type { ProjectClient } from '../../../../api/client'
import type { ConnectionInfo } from '../../../../api/settings'

export type ModelPickerTarget =
  | { kind: 'connections' }
  | { kind: 'all' }
  | { kind: 'connection'; connection: ConnectionInfo }

type Group = {
  connection: ConnectionInfo
  refs: string[]
  status: 'loading' | 'ready' | 'failed'
}

export function useModelCatalog(
  client: ProjectClient,
  target: ModelPickerTarget | undefined,
  activeConnection: string | undefined,
  onDiscovered: () => void,
) {
  const memory = useRef(new Map<string, string[]>())
  const active = useRef(activeConnection)
  const [revision, invalidate] = useReducer((n: number) => n + 1, 0)
  const [result, setResult] = useState<{
    client: ProjectClient
    target: ModelPickerTarget
    revision: number
    groups: Group[]
    error?: string
  }>()
  useLayoutEffect(() => {
    active.current = activeConnection
  }, [activeConnection])
  useEffect(() => {
    memory.current.clear()
    return client.subscribe((event) => {
      if (
        event.type === 'connection.changed' ||
        event.type === 'session.ended' ||
        (event.type === 'project.changed' && event.areas.includes('settings'))
      ) {
        memory.current = new Map()
        invalidate()
      } else if (
        event.type === 'project.changed' &&
        event.areas.includes('connections')
      ) {
        // Connection status may change as a result of discovery itself. Drop
        // transient hints for the next opening, without starting a reload loop.
        memory.current = new Map()
      }
    })
  }, [client])
  useEffect(() => {
    if (!target) return
    const controller = new AbortController()
    const { signal } = controller
    const cache = memory.current
    async function load(target: ModelPickerTarget) {
      try {
        const connections =
          target.kind === 'connection'
            ? [target.connection]
            : await client.connections.list({ signal })
        if (signal.aborted) return
        setResult({
          client,
          target,
          revision,
          groups: connections.map((connection) => ({
            connection,
            refs: cache.get(connection.id) ?? [],
            status: 'loading',
          })),
        })
        if (target.kind === 'connections') return
        for (const { id } of connections) {
          let fresh = false
          const update = (patch: Partial<Group>) => {
            if (signal.aborted) return
            setResult((current) =>
              current?.target === target &&
              current.client === client &&
              current.revision === revision
                ? {
                    ...current,
                    groups: current.groups.map((group) =>
                      group.connection.id === id
                        ? { ...group, ...patch }
                        : group,
                    ),
                  }
                : current,
            )
          }
          if (!cache.has(id))
            void client.assistant.cachedModels(id, { signal }).then(
              (refs) => {
                if (!signal.aborted && !fresh) update({ refs })
              },
              () => {},
            )
          void client.connections.listModels(id, { signal }).then(
            (refs) => {
              if (signal.aborted) return
              fresh = true
              cache.set(id, refs)
              update({ refs, status: 'ready' })
              if (id === active.current) onDiscovered()
            },
            () => update({ status: 'failed' }),
          )
        }
      } catch {
        if (!signal.aborted)
          setResult({
            client,
            target,
            revision,
            groups: [],
            error: 'Unable to load connections.',
          })
      }
    }
    void load(target)
    return () => controller.abort()
  }, [client, target, revision, onDiscovered])
  return result?.client === client &&
    result.target === target &&
    result.revision === revision
    ? result
    : undefined
}
