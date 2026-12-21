import { useRenderer } from '@opentui/react'
import { useEffect, useState } from 'react'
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

export function useEndSession() {
  const client = useProject()
  const [target, setTarget] = useState<EndSessionRequest>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const available =
    client.info.access === 'manager' && client.connectionState === 'connected'
  useEffect(
    () =>
      client.subscribe((event) => {
        if (
          event.type === 'connection.changed' ||
          event.type === 'session.ended'
        ) {
          setTarget(undefined)
          setError('')
        }
      }),
    [client],
  )
  async function run(request?: EndSessionRequest) {
    if (!available || busy) return
    setBusy(true)
    try {
      if (request) await client.project.endSession(request)
      else {
        const current = await client.getSnapshot()
        const execution = current.execution?.execution
        const sessionId = client.project.session.id
        if (current.access !== 'manager' || current.session.id !== sessionId)
          throw Error('Project access changed.')
        if (
          execution &&
          ['running', 'waiting', 'blocked'].includes(execution.status)
        )
          setTarget({ sessionId, pauseExecutionId: execution.id })
        else await client.project.endSession({ sessionId })
      }
    } catch (cause) {
      setTarget(undefined)
      setError(
        cause instanceof Error ? cause.message : 'Could not end the session.',
      )
    } finally {
      setBusy(false)
    }
  }
  function close() {
    if (busy) return
    setTarget(undefined)
    setError('')
  }
  useOverlayFocus(target || error ? projectFocus.end : null)
  return {
    end: available && !busy ? () => void run() : undefined,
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
