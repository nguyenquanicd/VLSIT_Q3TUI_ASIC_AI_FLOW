import {
  createContext,
  type PropsWithChildren,
  useContext,
  useLayoutEffect,
  useMemo,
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
  displayedSnapshot: DisplayedSnapshot
  publishSnapshot: PublishSnapshot
}>({
  reserve: () => undefined,
  displayedSnapshot: () => undefined,
  publishSnapshot: () => {},
})

export function AssistantSubmissionScope({
  client,
  connected,
  children,
}: PropsWithChildren<{ client: ProjectClient; connected: boolean }>) {
  const sessionId = client.project.session.id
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
      } else if (
        event.type === 'session.ended' &&
        event.sessionId === authority.sessionId
      ) {
        authority.generation++
        ended = true
        authority.live = false
      }
    })
    return () => {
      authority.live = false
      authority.generation++
      stop()
    }
  }, [authority, client])
  const scope = useMemo(() => {
    const matches = (owner: ProjectClient) =>
      owner === authority.client &&
      owner.project.session.id === authority.sessionId
    return {
      reserve(owner: ProjectClient) {
        const generation = authority.generation
        const current = () =>
          matches(owner) &&
          authority.live &&
          generation === authority.generation &&
          owner.info.access === 'manager' &&
          owner.connectionState === 'connected'
        return current() ? current : undefined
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
  }, [authority])
  return <Scope value={scope}>{children}</Scope>
}

export const useAssistantSubmissionScope = () => useContext(Scope)
