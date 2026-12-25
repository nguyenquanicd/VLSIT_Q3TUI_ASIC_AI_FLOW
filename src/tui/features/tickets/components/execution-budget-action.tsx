import { useTerminalDimensions } from '@opentui/react'
import { useEffect, useRef, useState } from 'react'
import { Button } from '@tui/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogTitle,
} from '@tui/components/ui/dialog'
import { Input } from '@tui/components/ui/input'
import { useProject } from '@tui/features/project/lib/client'
import { useOverlayFocus } from '@tui/hooks/use-focus-info'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import type { Ticket } from '../../../../api/tickets'
import type { AssistantBudget, ExecutionBudget } from '../../../../api/usage'
import type { useGroupChat } from '../hooks/use-group-chat'
import { ticketFocus } from '../lib/focus-info'

type Hold = Extract<ExecutionBudget, { held: true }>
type ReadTicket = () => Ticket | undefined

function isSameHold(
  budget: ExecutionBudget | AssistantBudget | null,
  executionId: string,
  ticketId: string,
): budget is Hold {
  return (
    budget?.owner === 'execution' &&
    budget.held &&
    budget.executionId === executionId &&
    budget.ticketId === ticketId
  )
}

function BudgetAmounts({ budget }: { budget: Hold }) {
  const { amount, currency } = budget.limit
  return (
    <box flexShrink={0}>
      <text>{`Recorded spend: ${budget.spent} ${currency}`}</text>
      <text>{`Current limit: ${amount} ${currency}`}</text>
      {budget.incomplete && <text>Recorded spend is incomplete.</text>}
    </box>
  )
}

export function ExecutionBudgetAction({
  ticket,
  chat,
}: {
  ticket: Ticket
  chat: ReturnType<typeof useGroupChat>
}) {
  const client = useProject()
  const theme = useTheme()
  const [view, setView] = useState<Hold | 'unavailable'>()
  const [deferred, setDeferred] = useState(false)
  // Store the selected manager connection's guard, not just the ticket ID.
  const [binding, setBinding] = useState<{ read: ReadTicket }>()
  const { id, executionId } = ticket

  useEffect(() => {
    let active: AbortController | undefined
    const load = () => {
      active?.abort()
      active = new AbortController()
      const { signal } = active
      void client.usage
        .getBudget({ owner: 'execution', executionId }, { signal })
        .then(
          (budget) => {
            if (!signal.aborted)
              setView(
                isSameHold(budget, executionId, id) ? budget : 'unavailable',
              )
          },
          () => {
            if (!signal.aborted) setView('unavailable')
          },
        )
    }
    const unsubscribe = client.subscribe((event) => {
      if (
        event.type === 'connection.changed' ||
        (event.type === 'project.changed' && event.areas.includes('usage'))
      )
        load()
    })
    load()
    return () => {
      active?.abort()
      unsubscribe()
    }
  }, [client, executionId, id])

  function close() {
    setBinding(undefined)
  }
  const current = binding?.read()
  const open =
    current?.blocking &&
    current.action === 'increase_budget' &&
    current.status !== 'done' &&
    current.executionId === executionId
  useEffect(() => {
    if (binding && !open) setBinding(undefined)
  }, [binding, open])
  function defer() {
    close()
    setDeferred(true)
  }
  return (
    <box flexShrink={0}>
      {view && view !== 'unavailable' ? (
        <BudgetAmounts budget={view} />
      ) : view === 'unavailable' ? (
        <text fg={theme.destructive}>
          Current execution budget unavailable.
        </text>
      ) : (
        <text>Loading execution budget...</text>
      )}
      {chat.observer && <text>Read only</text>}
      {deferred && <text>Decision deferred. Execution remains held.</text>}
      {chat.resolutionReady && (
        <box flexDirection="row" gap={1} flexWrap="wrap">
          <Button variant="ghost" onPress={defer}>
            Decide Later
          </Button>
          <Button
            id="open-execution-budget"
            onPress={() => {
              const read = chat.reserveResolution(id)
              if (read) {
                setDeferred(false)
                setBinding({ read })
              }
            }}
          >
            Increase Budget
          </Button>
        </box>
      )}
      {binding && open && (
        <BudgetDialog
          executionId={executionId}
          ticketId={id}
          read={binding.read}
          close={close}
          defer={defer}
          changed={chat.reload}
        />
      )}
    </box>
  )
}

function BudgetDialog({
  executionId,
  ticketId,
  read,
  close,
  defer,
  changed,
}: {
  executionId: string
  ticketId: string
  read: ReadTicket
  close: () => void
  defer: () => void
  changed: () => void
}) {
  const client = useProject()
  const theme = useTheme()
  const { width } = useTerminalDimensions()
  const [budget, setBudget] = useState<Hold>()
  const [value, setValue] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const pending = useRef(false)
  useOverlayFocus(ticketFocus.budget)
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    void client.usage
      .getBudget({ owner: 'execution', executionId }, { signal })
      .then(
        (fresh) => {
          if (signal.aborted) return
          if (isSameHold(fresh, executionId, ticketId)) setBudget(fresh)
          else setError('The budget hold changed. Reopen the ticket.')
        },
        () => {
          if (!signal.aborted)
            setError('Unable to read the current budget. Reopen to try again.')
        },
      )
    return () => controller.abort()
  }, [client, executionId, ticketId])

  const amount = Number(value)
  const valid =
    !!budget &&
    /^(?:\d+(?:\.\d*)?|\.\d+)$/.test(value.trim()) &&
    Number.isFinite(amount) &&
    amount > budget.limit.amount
  async function submit() {
    if (!budget || !valid || error || pending.current) return
    const current = read()
    if (
      current?.id !== budget.ticketId ||
      current.executionId !== budget.executionId ||
      current.action !== 'increase_budget' ||
      !current.blocking ||
      current.status === 'done'
    )
      return
    pending.current = true
    setBusy(true)
    try {
      await client.usage.increaseBudget({
        executionId: budget.executionId,
        ticketId: budget.ticketId,
        revision: budget.revision,
        newLimit: amount,
      })
      if (read()) close()
      changed()
    } catch (cause) {
      if (read()) {
        const reason =
          cause instanceof Error ? cause.message : 'Unable to increase budget.'
        setError(`${reason} Reopen to confirm the current budget.`)
      }
    } finally {
      pending.current = false
      setBusy(false)
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !pending.current) defer()
      }}
    >
      <DialogContent
        width={Math.max(1, Math.min(64, width - 4))}
        paddingY={1}
        gap={1}
      >
        <DialogTitle>Increase Budget</DialogTitle>
        {budget ? (
          <>
            <BudgetAmounts budget={budget} />
            <text>{`New total limit (${budget.limit.currency})`}</text>
            <Input
              id="execution-budget-total"
              label="New total limit"
              value={value}
              onValueChange={setValue}
              readOnly={busy || !!error}
              invalid={!!value && !valid}
            />
          </>
        ) : (
          !error && <text>Loading execution budget...</text>
        )}
        {error ? (
          <text fg={theme.destructive}>{error}</text>
        ) : value && !valid ? (
          <text fg={theme.destructive}>Enter a higher total budget.</text>
        ) : null}
        <DialogFooter>
          <Button
            id="defer-execution-budget"
            autoFocus
            variant="ghost"
            disabled={busy}
            onPress={defer}
          >
            Decide Later
          </Button>
          <Button
            id="submit-execution-budget"
            disabled={!valid || busy || !!error}
            onPress={() => void submit()}
          >
            Increase Budget
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
