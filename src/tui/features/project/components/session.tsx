import { useRenderer } from '@opentui/react'
import { useLayoutEffect, useRef, useState } from 'react'
import { Button } from '@tui/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@tui/components/ui/dialog'
import {
  Toast,
  ToastAction,
  ToastDescription,
  ToastTitle,
  ToastViewport,
} from '@tui/components/ui/toast'
import { useOverlayFocus } from '@tui/hooks/use-focus-info'
import type { ProjectClient } from '../../../../api/client'
import type { EndSessionRequest } from '../../../../api/project'
import type { Phase } from '../hooks/use-connection'
import { useProject } from '../lib/client'
import { projectFocus } from '../lib/focus-info'

const titles = {
  disconnected: 'Disconnected',
  reconnecting: 'Reconnecting to project…',
  syncing: 'Refreshing project…',
  failed: 'Could not refresh project',
  ended: 'Project session ended',
}

export function ConnectionNotice({
  phase,
  retry,
}: {
  phase: Phase
  retry: () => void
}) {
  const client = useProject()
  const renderer = useRenderer()
  useOverlayFocus(phase === 'connected' ? null : projectFocus.connection)
  if (phase === 'connected')
    return client.info.access === 'read_only' ? (
      <ToastViewport>
        <Toast key={client.info.id}>
          <ToastTitle>Read-only project</ToastTitle>
          <ToastDescription>
            Another client manages this project. You can browse and inspect it.
          </ToastDescription>
          <ToastAction>Dismiss</ToastAction>
        </Toast>
      </ToastViewport>
    ) : null
  return (
    <Dialog open>
      <DialogContent width={46} gap={1} paddingY={1} showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>{titles[phase]}</DialogTitle>
          <DialogDescription>
            {phase === 'ended'
              ? 'Closing Q3 Studio…'
              : 'Project actions are unavailable.'}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          {phase === 'failed' && <Button onPress={retry}>Retry</Button>}
          <Button variant="ghost" onPress={() => renderer.destroy()}>
            Quit
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

interface EndSessionScope {
  client: ProjectClient
  sessionId: EndSessionRequest['sessionId']
  busy: boolean
  target?: EndSessionRequest
}

interface EndSessionView {
  scope: EndSessionScope
  target?: EndSessionRequest
  error?: string
  busy?: boolean
}

export function useEndSession() {
  const client = useProject()
  const live = useRef<EndSessionScope | undefined>(undefined)
  const [view, setView] = useState<EndSessionView>()
  useLayoutEffect(() => {
    // The same client view can survive an ordinary reconnect, but its
    // confirmation and pending operations must not survive that boundary.
    function renew(connected: boolean) {
      const scope =
        connected && client.info.access === 'manager'
          ? { client, sessionId: client.project.session.id, busy: false }
          : undefined
      live.current = scope
      setView(scope ? { scope } : undefined)
    }
    renew(client.connectionState === 'connected')
    const stop = client.subscribe((event) => {
      if (event.type === 'connection.changed')
        renew(event.state === 'connected')
      else if (event.type === 'session.ended') renew(false)
    })
    return () => {
      live.current = undefined
      stop()
    }
  }, [client])
  function owns(scope: EndSessionScope) {
    return (
      live.current === scope &&
      scope.client === client &&
      scope.sessionId === client.project.session.id &&
      client.info.access === 'manager' &&
      client.connectionState === 'connected'
    )
  }
  const currentView = view && owns(view.scope) ? view : undefined
  const scope = currentView?.scope
  const target = currentView?.target
  const error = currentView?.error
  const busy = currentView?.busy
  async function run(request?: EndSessionRequest) {
    if (!scope || !owns(scope) || scope.busy || request !== scope.target) return
    scope.busy = true
    setView({ scope, target: request, busy: true })
    let result: EndSessionView = { scope }
    try {
      if (request) await client.project.endSession(request)
      else {
        const current = await client.getSnapshot()
        if (!owns(scope)) return
        const execution = current.execution?.execution
        const { sessionId } = scope
        if (current.access !== 'manager' || current.session.id !== sessionId)
          throw Error('Project access changed.')
        if (
          execution &&
          ['running', 'waiting', 'blocked'].includes(execution.status)
        )
          result.target = { sessionId, pauseExecutionId: execution.id }
        else await client.project.endSession({ sessionId })
      }
    } catch (cause) {
      result = {
        scope,
        error:
          cause instanceof Error ? cause.message : 'Could not end the session.',
      }
    } finally {
      if (owns(scope)) {
        scope.busy = false
        scope.target = result.target
        setView(result)
      }
    }
  }
  function close() {
    if (!scope || !owns(scope) || scope.busy) return
    scope.target = undefined
    setView({ scope })
  }
  useOverlayFocus(target || error ? projectFocus.end : null)
  return {
    end: scope && !busy ? () => void run() : undefined,
    dialog: (target || error) && (
      <Dialog
        open
        onOpenChange={(open) => {
          if (!open) close()
        }}
      >
        <DialogContent width={52} gap={1} paddingY={1}>
          <DialogHeader>
            <DialogTitle>End Session</DialogTitle>
            <DialogDescription>
              {error ||
                `Pause execution ${target?.pauseExecutionId} and close this session for all clients?`}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" disabled={busy} onPress={close}>
              {error ? 'Close' : 'Cancel'}
            </Button>
            {target && (
              <Button disabled={busy} onPress={() => void run(target)}>
                Pause and Exit
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    ),
  }
}
