import {
  createContext,
  type PropsWithChildren,
  useContext,
  useLayoutEffect,
  useMemo,
  useState,
} from 'react'
import type { ProjectClient } from '../../../../api/client'
import type { ProjectSnapshot } from '../../../../api/sync'

type Reserve = (client: ProjectClient) => (() => boolean) | undefined
type DisplayedSnapshot = (client: ProjectClient) => ProjectSnapshot | undefined
type PublishSnapshot = (
  client: ProjectClient,
  snapshot?: ProjectSnapshot,
) => void
const Scope = createContext<{
  reserve: Reserve
  reservePreview: Reserve
  connected: boolean
  connectionRevision: number
  displayedSnapshot: DisplayedSnapshot
  publishSnapshot: PublishSnapshot
}>({
  reserve: () => undefined,
  reservePreview: () => undefined,
  connected: false,
  connectionRevision: 0,
  displayedSnapshot: () => undefined,
  publishSnapshot: () => {},
})

export function AssistantSubmissionScope({
  client,
  connected,
  children,
}: PropsWithChildren<{ client: ProjectClient; connected: boolean }>) {
  const sessionId = client.project.session.id
  const [connectionRevision, setConnectionRevision] = useState(0)
  const authority = useMemo(
    () => ({
      client,
      connected,
      sessionId,
      live: false,
      generation: 0,
      displayed: undefined as ProjectSnapshot | undefined,
    }),
    [client, connected, sessionId],
  )
  useLayoutEffect(() => {
    authority.live = authority.connected
    let ended = false
    const stop = client.subscribe((event) => {
      if (event.type === 'connection.changed') {
        authority.generation++
        authority.live =
          !ended && authority.connected && event.state === 'connected'
        setConnectionRevision((revision) => revision + 1)
      } else if (
        event.type === 'session.ended' &&
        event.sessionId === authority.sessionId
      ) {
        authority.generation++
        ended = true
        authority.live = false
        setConnectionRevision((revision) => revision + 1)
      }
    })
    return () => {
      authority.live = false
      authority.generation++
      stop()
    }
  }, [authority, client])
  const scope = useMemo(() => {
    const generation = authority.generation
    const matches = (owner: ProjectClient) =>
      owner === authority.client &&
      owner.project.session.id === authority.sessionId
    const reserveConnection = (owner: ProjectClient, manager: boolean) => {
      const access = owner.info.access
      const current = () =>
        matches(owner) &&
        authority.live &&
        generation === authority.generation &&
        (!manager || access === 'manager') &&
        owner.info.access === access &&
        owner.connectionState === 'connected'
      return current() ? current : undefined
    }
    return {
      connected: authority.connected,
      connectionRevision,
      reserve(owner: ProjectClient) {
        return reserveConnection(owner, true)
      },
      reservePreview(owner: ProjectClient) {
        return reserveConnection(owner, false)
      },
      displayedSnapshot(owner: ProjectClient) {
        return matches(owner) ? authority.displayed : undefined
      },
      publishSnapshot(owner: ProjectClient, snapshot?: ProjectSnapshot) {
        if (matches(owner))
          authority.displayed =
            snapshot?.session.id === authority.sessionId ? snapshot : undefined
      },
    }
  }, [authority, connectionRevision])
  return <Scope value={scope}>{children}</Scope>
}

export const useAssistantSubmissionScope = () => useContext(Scope)
