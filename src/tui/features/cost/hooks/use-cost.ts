import { useLayoutEffect, useState } from 'react'
import { useProject } from '@tui/features/project/lib/client'
import type { ProjectClient } from '../../../../api/client'
import type {
  Money,
  UsageBreakdown,
  UsageSummary,
  UsageTotals,
} from '../../../../api/usage'

type Scope = Parameters<ProjectClient['usage']['getBreakdown']>[0]
type CostRead = 'summary' | Scope
type Result<T> =
  { status: 'loading' } | { status: 'error' } | { status: 'ready'; data: T }

const loading = { status: 'loading' } as const

const decimal = new Intl.NumberFormat('en-US', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 20,
})
const brief = new Intl.NumberFormat('en-US', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 3,
})
const short = new Intl.NumberFormat('en-US', {
  notation: 'compact',
  maximumSignificantDigits: 3,
})

export function money({ amount, currency }: Money, compact = false) {
  const digits =
    amount !== 0 && Math.abs(amount) < (compact ? 0.001 : 1e-8)
      ? amount.toExponential(compact ? 1 : undefined)
      : compact && Math.abs(amount) >= 1000
        ? short.format(amount)
        : (compact ? brief : decimal).format(amount)
  return `${currency} ${digits}`
}

export function totalsText(totals: UsageTotals) {
  const lines = totals.byCurrency.map((row) => {
    const note = row.includesSubscriptionEstimate
      ? ' (includes subscription estimates at API rates)'
      : row.estimated
        ? ' (includes estimates)'
        : ''
    return `${money(row)}${note}`
  })
  if (totals.unknownCalls) {
    const count = totals.unknownCalls
    lines.push(
      `Incomplete: ${count} ${count === 1 ? 'call' : 'calls'} with unknown cost`,
    )
  }
  return lines.length ? lines.join('\n') : '$0.00'
}

export function useCost(read: 'summary'): {
  result: Result<UsageSummary>
  retry: () => void
}
export function useCost(read: Scope): {
  result: Result<UsageBreakdown[]>
  retry: () => void
}
export function useCost(read: CostRead) {
  const client = useProject()
  const sessionId = client.project.session.id
  const [retryCount, setRetryCount] = useState(0)
  const [view, setView] = useState<{
    client: ProjectClient
    sessionId: string
    read: CostRead
    result: Result<UsageSummary | UsageBreakdown[]>
  }>()
  // biome-ignore lint/correctness/useExhaustiveDependencies: Retry starts a fresh read.
  useLayoutEffect(() => {
    let pending: AbortController | undefined
    let connected = client.connectionState === 'connected'
    let trailing = false
    const show = (result: Result<UsageSummary | UsageBreakdown[]>) =>
      setView({ client, sessionId, read, result })
    async function load() {
      if (!connected) return
      // Frequent execution samples can also invalidate usage. Publish each
      // completed read and collapse overlapping samples into one more read.
      if (pending) {
        trailing = true
        return
      }
      const controller = new AbortController()
      pending = controller
      const { signal } = controller
      try {
        const data =
          read === 'summary'
            ? await client.usage.getSummary({ signal })
            : await client.usage.getBreakdown(read, { signal })
        if (!signal.aborted) show({ status: 'ready', data })
      } catch {
        if (!signal.aborted) show({ status: 'error' })
      } finally {
        if (pending === controller) {
          pending = undefined
          if (trailing) {
            trailing = false
            void load()
          }
        }
      }
    }
    function reset() {
      pending?.abort()
      pending = undefined
      trailing = false
    }
    function restart() {
      reset()
      show(loading)
      void load()
    }
    const stop = client.subscribe((event) => {
      if (event.type === 'connection.changed') {
        connected = event.state === 'connected'
        restart()
      } else if (
        event.type === 'session.ended' &&
        event.sessionId === sessionId
      ) {
        connected = false
        restart()
      } else if (
        connected &&
        event.type === 'project.changed' &&
        event.areas.includes('usage')
      ) {
        void load()
      }
    })
    restart()
    return () => {
      reset()
      stop()
    }
  }, [client, sessionId, read, retryCount])
  const result =
    view?.client === client &&
    view.sessionId === sessionId &&
    view.read === read
      ? view.result
      : loading
  return { result, retry: () => setRetryCount((count) => count + 1) }
}
