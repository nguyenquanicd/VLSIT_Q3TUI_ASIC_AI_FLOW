import { useTerminalDimensions } from '@opentui/react'
import { useEffect, useLayoutEffect, useMemo, useState } from 'react'
import { useRouter } from 'tcn-router/navigation'
import { Button } from '@tui/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogTitle,
} from '@tui/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@tui/components/ui/dropdown-menu'
import { useAssistantSubmissionScope } from '@tui/features/assistant/hooks/assistant-submission-scope'
import { sameFlow } from '@tui/features/execution/utils/flow-tree'
import { useProject } from '@tui/features/project/lib/client'
import { useCheckToolsLaunch } from '@tui/features/tools/components/check-tools-dialog'
import { useOverlayFocus } from '@tui/hooks/use-focus-info'
import { cod } from '@tui/lib/ui/nerd-fonts/sets/cod'
import type { ProjectSnapshot } from '../../../../api/sync'
import type { FlowSummary } from '../../../../api/workflow'
import { workflowFocus } from '../lib/focus-info'

function name(flow: FlowSummary) {
  return flow.displayName || flow.key.id
}

function fit(value: string, width: number) {
  if (Bun.stringWidth(value) <= width) return value
  let result = ''
  for (const char of value) {
    if (Bun.stringWidth(result + char) >= width) break
    result += char
  }
  return `${result}…`
}

type Switch = { flow: FlowSummary; executionId: string; running: string }

export function FlowSelector({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (value: boolean) => void
}) {
  const router = useRouter()
  const client = useProject()
  const sessionId = client.project.session.id
  const owner = useMemo(() => ({ client, sessionId }), [client, sessionId])
  const { publishSnapshot } = useAssistantSubmissionScope()
  const { launch: checkTools, setSelectable } = useCheckToolsLaunch()
  const { width } = useTerminalDimensions()
  const [view, setView] = useState<{
    owner: typeof owner
    snapshot?: ProjectSnapshot
  }>()
  const snapshot = view?.owner === owner ? view.snapshot : undefined
  useLayoutEffect(() => {
    publishSnapshot(client, snapshot)
  }, [client, snapshot, publishSnapshot])
  const [flows, setFlows] = useState<FlowSummary[]>()
  const [listError, setListError] = useState('')
  const [pending, setPending] = useState<Switch>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  useOverlayFocus(open || pending || error ? workflowFocus.selector : null)

  useLayoutEffect(() => {
    const { client, sessionId } = owner
    let generation = 0
    async function load() {
      const request = ++generation
      try {
        const next = await client.getSnapshot()
        if (request === generation)
          setView({
            owner,
            snapshot: next.session.id === sessionId ? next : undefined,
          })
      } catch {
        if (request === generation) setView({ owner })
      }
    }
    const unsubscribe = client.subscribe((event) => {
      if (
        event.type === 'project.changed' ||
        event.type === 'connection.changed'
      )
        void load()
    })
    void load()
    return () => {
      generation++
      unsubscribe()
    }
  }, [owner])

  useEffect(() => {
    if (!open) return
    let active = true
    setFlows(undefined)
    setListError('')
    client.workflow.listFlows().then(
      (rows) => {
        if (active) setFlows(rows)
      },
      () => {
        if (active) setListError('Unable to list flows')
      },
    )
    return () => {
      active = false
    }
  }, [client, open])

  const selected = snapshot?.selectedFlow?.flow
  const writable = snapshot?.access === 'manager'
  const selectable = writable && !!selected && !busy
  useEffect(() => {
    setSelectable(selectable)
    return () => setSelectable(false)
  }, [selectable, setSelectable])
  async function select(flow: FlowSummary, confirmed?: Switch) {
    if (busy || !writable) return
    setBusy(true)
    try {
      const latest = await client.getSnapshot()
      if (latest.access !== 'manager') throw Error('This project is read-only.')
      const current = latest.execution?.execution
      const { source, id } = flow.key
      if (
        current &&
        ['running', 'waiting', 'blocked'].includes(current.status) &&
        !sameFlow(current.flow, flow.key)
      ) {
        if (confirmed?.executionId !== current.id) {
          setPending({
            flow,
            executionId: current.id,
            running: current.flow.id,
          })
          return
        }
        await client.execution.pause(current.id)
      }
      await client.workflow.selectFlow({ source, id })
      const next = await client.getSnapshot()
      setView((previous) =>
        previous?.owner !== owner ||
        next.session.id !== sessionId ||
        (previous.snapshot && previous.snapshot.revision > next.revision)
          ? previous
          : { owner, snapshot: next },
      )
      if (
        sameFlow(next.selectedFlow?.flow.key, flow.key) &&
        next.selectedFlow &&
        !next.selectedFlow.validation.valid
      )
        setError(
          next.selectedFlow.validation.diagnostics[0]?.message ??
            'The selected flow is invalid.',
        )
      setPending(undefined)
    } catch (e) {
      setPending(undefined)
      setError(e instanceof Error ? e.message : 'Unable to switch flows.')
    } finally {
      setBusy(false)
    }
  }
  function close() {
    if (busy) return
    setPending(undefined)
    setError('')
  }
  const label = selected
    ? fit(name(selected), Math.max(6, Math.min(28, width - 86)))
    : 'Flow'
  return (
    <>
      <DropdownMenu open={open} onOpenChange={onOpenChange}>
        <DropdownMenuTrigger label="Flow">{`${cod.type_hierarchy} ${label}`}</DropdownMenuTrigger>
        <DropdownMenuContent>
          {!flows && (
            <DropdownMenuItem disabled>
              {listError || 'Loading flows…'}
            </DropdownMenuItem>
          )}
          {flows?.length === 0 && (
            <DropdownMenuItem disabled>No flows found.</DropdownMenuItem>
          )}
          {flows && !writable && (
            <DropdownMenuItem disabled>
              {snapshot ? 'Read-only' : 'Project unavailable'}
            </DropdownMenuItem>
          )}
          {flows?.map((flow) => {
            const { source, id } = flow.key
            const origin = source.kind === 'site' ? source.siteId : source.kind
            const current = sameFlow(selected?.key, flow.key)
            return (
              <DropdownMenuItem
                key={JSON.stringify(flow.key)}
                disabled={!writable || busy}
                onSelect={() => void select(flow)}
              >
                {`${current ? cod.check : ' '} ${fit(name(flow), 32)} · ${origin}/${id}`}
              </DropdownMenuItem>
            )
          })}
          {flows && (
            <DropdownMenuItem
              disabled={!checkTools || !selectable}
              onSelect={checkTools}
            >
              Check tools
            </DropdownMenuItem>
          )}
          <DropdownMenuItem onSelect={() => router.push('/flow-manager')}>
            Manage Flows…
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {(pending || error) && (
        <Dialog
          open
          onOpenChange={(value) => {
            if (!value) close()
          }}
        >
          <DialogContent width={Math.min(58, width - 4)} paddingY={1} gap={1}>
            <DialogTitle>
              {pending ? 'Switch flows?' : 'Flow selection'}
            </DialogTitle>
            <text>
              {pending
                ? `Pause ${pending.running} and switch to ${name(pending.flow)}?`
                : error}
            </text>
            <DialogFooter>
              <Button variant="ghost" disabled={busy} onPress={close}>
                {pending ? 'Cancel' : 'Close'}
              </Button>
              {pending && (
                <Button
                  disabled={busy || !writable}
                  onPress={() => void select(pending.flow, pending)}
                >
                  Pause and switch
                </Button>
              )}
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </>
  )
}
