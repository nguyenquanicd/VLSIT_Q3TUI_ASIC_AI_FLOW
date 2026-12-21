import { useRenderer } from '@opentui/react'
import { useLayoutEffect, useMemo, useState } from 'react'
import type { ProjectClient } from '../../../../api/client'
import type { ClientAccess } from '../../../../api/project'
import type {
  ClientEvent,
  ConnectionState,
  ProjectSnapshot,
} from '../../../../api/sync'

export type Phase = ConnectionState | 'syncing' | 'failed' | 'ended'

// Share overlapping summary reads without caching a previous command's result.
function connection(
  source: ProjectClient,
  report: (phase: Phase) => void,
  setAccess: (access: ClientAccess) => void,
) {
  const listeners = new Set<(event: ClientEvent) => void>()
  let epoch = 0
  let position: number | undefined
  let changed = 0
  let pending: Promise<ProjectSnapshot> | undefined
  let ended = false
  let syncing = false
  function publish(event: ClientEvent) {
    for (const listener of listeners) listener(event)
  }
  async function read(current: number) {
    for (;;) {
      const before = changed
      const snapshot = await source.getSnapshot()
      if (current !== epoch) throw Error('Project connection changed.')
      if (before !== changed && snapshot.revision < changed) continue
      // A later snapshot cannot account for missing detail notifications.
      position ??= snapshot.revision
      setAccess(snapshot.access)
      return snapshot
    }
  }
  function snapshot() {
    const current = epoch
    pending ??= read(current).finally(() => {
      if (current === epoch) pending = undefined
    })
    return pending
  }
  function view(access: ClientAccess): ProjectClient {
    return {
      ...source,
      get info() {
        return { ...source.info, access }
      },
      get connectionState() {
        return source.connectionState
      },
      getSnapshot: (options) =>
        options?.signal ? source.getSnapshot(options) : snapshot(),
      subscribe(listener) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    }
  }
  function reset() {
    epoch++
    pending = undefined
    position = undefined
    changed = 0
    syncing = false
  }
  async function restore() {
    if (syncing || ended) return
    syncing = true
    const current = epoch
    report('syncing')
    try {
      const fresh = await snapshot()
      if (current !== epoch) return
      // A connection event resumes open log cursors. Area invalidation also
      // refreshes subscribers that only watch their own project changes.
      pending = Promise.resolve(fresh)
      publish({ type: 'connection.changed', state: 'connected' })
      publish({
        type: 'project.changed',
        revision: fresh.revision,
        areas: [
          'project',
          'workflow',
          'execution',
          'tickets',
          'review',
          'artifacts',
          'tools',
          'settings',
          'connections',
          'usage',
          'assistant',
        ],
      })
      pending = undefined
      report('connected')
    } catch {
      if (current === epoch) report('failed')
    } finally {
      if (current === epoch) syncing = false
    }
  }
  function receive(event: ClientEvent) {
    if (ended) return
    if (event.type === 'session.ended') {
      if (event.sessionId !== source.project.session.id) return
      ended = true
      reset()
      report('ended')
    } else if (event.type === 'connection.changed') {
      reset()
      if (event.state === 'connected') return void restore()
      report(event.state)
    } else {
      const gap = event.revision > (position ?? 0) + 1
      position = Math.max(position ?? 0, event.revision)
      if (gap || event.type === 'project.changed')
        changed = Math.max(changed, event.revision)
      if (gap) void restore()
    }
    publish(event)
  }
  function start() {
    report(ended ? 'ended' : source.connectionState)
    const stop = source.subscribe(receive)
    return () => {
      stop()
      reset()
    }
  }
  return { view, start, restore }
}

export function useConnection(source: ProjectClient) {
  const renderer = useRenderer()
  const [phase, report] = useState<Phase>(source.connectionState)
  const [access, setAccess] = useState(source.info.access)
  const link = useMemo(() => connection(source, report, setAccess), [source])
  // Renew the context on a role change so controls without event subscriptions
  // also refresh their permissions. Ordinary reconnects retain log cursors.
  const client = useMemo(() => link.view(access), [link, access])
  useLayoutEffect(() => link.start(), [link])
  useLayoutEffect(() => {
    if (phase !== 'ended') return
    const timer = setTimeout(() => renderer.destroy(), 1500)
    return () => clearTimeout(timer)
  }, [phase, renderer])
  return { client, phase, retry: link.restore }
}
