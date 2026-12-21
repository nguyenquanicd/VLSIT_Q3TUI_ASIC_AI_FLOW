import { isDeepStrictEqual } from 'node:util'
import { useTerminalDimensions } from '@opentui/react'
import { useEffect, useRef, useState } from 'react'
import { useRouter } from 'tcn-router/navigation'
import { Button } from '@tui/components/ui/button'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogTitle,
} from '@tui/components/ui/dialog'
import { ScrollArea } from '@tui/components/ui/scroll-area'
import { useProject } from '@tui/features/project/lib/client'
import { usePanels } from '@tui/features/shell/hooks/use-panels'
import { useOverlayFocus } from '@tui/hooks/use-focus-info'
import { ApiError } from '../../../../api/error'
import type {
  ProblemDetails as Details,
  Problem,
} from '../../../../api/problems'
import { problemDestination, rememberDestination } from '../lib/destination'
import { problemFocus } from '../lib/focus-info'

type Action = Details['actions'][number]
const labels: Record<Action, string> = {
  open_definition: 'Open definition',
  open_settings: 'Open settings',
  select_model: 'Select model',
  trust: 'Trust',
  deny: 'Deny',
  reconnect: 'Reconnect',
  check_tools: 'Check tools',
}

function sameProblem(a: Problem, b: Problem) {
  return (
    a.id === b.id &&
    a.code === b.code &&
    isDeepStrictEqual(a.target, b.target) &&
    isDeepStrictEqual(a.location, b.location) &&
    isDeepStrictEqual(a.detail, b.detail) &&
    isDeepStrictEqual(a.scope, b.scope)
  )
}

function describe({ target: t }: Problem) {
  switch (t.kind) {
    case 'source':
      return [
        t.source,
        `Revision ${t.revision}`,
        `Affected steps: ${t.stepIds.join(', ')}`,
      ]
    case 'definition':
      return [t.definition.kind, t.definition.id]
    case 'setting':
      return [t.layer, t.path.join('.')]
    case 'connection':
      return [t.connectionId]
    case 'tool':
      return [t.tool]
  }
}

export function ProblemDetails({
  problem,
  current,
  onClose,
}: {
  problem: Details
  current: Problem
  onClose: () => void
}) {
  const client = useProject()
  const router = useRouter()
  const panels = usePanels()
  const { width, height } = useTerminalDimensions()
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  useOverlayFocus(problemFocus.detail)
  const changed = !sameProblem(current, problem)
  const generation = useRef(0)
  useEffect(() => {
    const unsubscribe = client.subscribe((event) => {
      if (
        event.type === 'connection.changed' ||
        (event.type === 'problems.cleared' && event.id === problem.id) ||
        (event.type === 'problems.updated' && event.problem.id === problem.id)
      )
        generation.current++
    })
    return () => {
      generation.current++
      unsubscribe()
    }
  }, [client, problem.id])
  function permitted(action: Action) {
    return (
      client.connectionState === 'connected' &&
      (client.info.access === 'manager' ||
        action === 'open_definition' ||
        action === 'open_settings' ||
        action === 'select_model')
    )
  }
  const location = current.location
  const lines = [
    `${current.severity.toUpperCase()}  ${current.code}`,
    current.message,
    location &&
      [location.path, location.line, location.column].filter(Boolean).join(':'),
    ...describe(current),
    changed && 'Problem changed. Reopen to review the new details.',
    notice,
  ]
    .filter(Boolean)
    .join('\n')
  async function act(action: Action) {
    if (busy || changed || !permitted(action)) return
    const request = ++generation.current
    setBusy(true)
    try {
      const destination = await problemDestination(client, action, problem)
      const latest = await client.problems.get(problem.id)
      if (
        request !== generation.current ||
        !permitted(action) ||
        !latest.actions.includes(action) ||
        !sameProblem(latest, problem)
      ) {
        setNotice('Problem changed. Reopen to review the new details.')
        return
      }
      const t = latest.target
      if (destination) {
        const token = rememberDestination(client, destination)
        onClose()
        if (destination.kind === 'definition') {
          panels.setExplorerOpen(true)
          router.push(`/flow-manager?problem=${token}`)
        } else {
          panels.setSettingsAssistant(false)
          router.push(`/settings?problem=${token}`)
        }
        return
      }
      if (action === 'trust' && t.kind === 'source')
        await client.workspace.trustExternalSource(t.source, t.revision)
      else if (action === 'deny' && t.kind === 'source')
        await client.workspace.denyExternalSource(t.source, t.revision)
      else if (action === 'check_tools') {
        const checks = await client.tools.check()
        setNotice(
          checks.map((c) => `${c.tool}: ${c.status}`).join('\n') ||
            'No tools to check.',
        )
        return
      } else {
        setNotice('Action unavailable.')
        return
      }
      onClose()
    } catch (error) {
      setNotice(
        error instanceof ApiError
          ? error.message
          : 'Unable to complete the action.',
      )
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose()
      }}
    >
      <DialogContent
        width={Math.max(1, Math.min(width - 4, 70))}
        gap={1}
        paddingY={1}
      >
        <DialogTitle>{current.affected}</DialogTitle>
        <ScrollArea
          label="Problem details"
          height={Math.max(
            1,
            Math.min(height - 10, lines.split('\n').length + 3),
          )}
          focusRing={false}
        >
          <text selectable>{lines}</text>
        </ScrollArea>
        <DialogFooter>
          <DialogClose>Close</DialogClose>
          {!changed &&
            problem.actions.map(
              (action) =>
                permitted(action) && (
                  <Button
                    key={action}
                    disabled={busy}
                    variant="secondary"
                    onPress={() => void act(action)}
                  >
                    {labels[action]}
                  </Button>
                ),
            )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
