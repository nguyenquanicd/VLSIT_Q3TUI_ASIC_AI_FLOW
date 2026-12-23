import { useTerminalDimensions } from '@opentui/react'
import { useMemo, useState } from 'react'
import { Button } from '@tui/components/ui/button'
import {
  BarChart,
  ChartContainer,
  ChartTooltip,
} from '@tui/components/ui/chart'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogTitle,
} from '@tui/components/ui/dialog'
import { ScrollArea } from '@tui/components/ui/scroll-area'
import { useOverlayFocus } from '@tui/hooks/use-focus-info'
import type { UsageBreakdown, UsageSummary } from '../../../../api/usage'
import { totalsText, useCost } from '../hooks/use-cost'
import { costFocus } from '../lib/focus-info'

function label(group: UsageBreakdown) {
  if (group.owner === 'assistant') return 'Assistant'
  const { id, source } = group.flow
  return `${group.stepId} · ${id} (${source.kind === 'site' ? `site: ${source.siteId}` : source.kind})`
}

function groupKey(group: UsageBreakdown) {
  if (group.owner === 'assistant') return group.owner
  const { id, source } = group.flow
  return JSON.stringify([
    id,
    source.kind,
    source.kind === 'site' ? source.siteId : undefined,
    group.stepId,
  ])
}

function CostBreakdown({ groups }: { groups: UsageBreakdown[] }) {
  const charts = useMemo(() => {
    const currencies = new Set(
      groups.flatMap((group) =>
        group.totals.byCurrency.map((row) => row.currency),
      ),
    )
    return [...currencies].map((currency) => ({
      currency,
      data: groups.flatMap((group) => {
        const row = group.totals.byCurrency.find(
          (row) => row.currency === currency,
        )
        return row ? [{ group: label(group), amount: row.amount }] : []
      }),
    }))
  }, [groups])
  if (!groups.length) return <text>No recorded model calls.</text>
  return (
    <box gap={1} flexShrink={0}>
      <text>
        <strong>Usage by Assistant and step</strong>
      </text>
      {groups.map((group) => (
        <box key={groupKey(group)} flexShrink={0}>
          <text>
            <strong>{label(group)}</strong>
          </text>
          <text>{totalsText(group.totals)}</text>
          {group.models.map(({ connectionId, modelId, totals }) => (
            <box key={JSON.stringify([connectionId, modelId])} paddingLeft={2}>
              <text>{`${connectionId} / ${modelId}`}</text>
              <text>{totalsText(totals)}</text>
            </box>
          ))}
        </box>
      ))}
      {charts.map(({ currency, data }) => (
        <box key={currency} flexShrink={0}>
          <text>
            <strong>{`${currency} cost chart`}</strong>
          </text>
          <ChartContainer config={{ amount: { label: currency } }} height={4}>
            <BarChart
              data={data}
              indexKey="group"
              label={`${currency} cost chart`}
            />
            <ChartTooltip />
          </ChartContainer>
        </box>
      ))}
    </box>
  )
}

export function CostDialog({
  summary,
  summaryFailed,
  retrySummary,
  onClose,
}: {
  summary?: UsageSummary
  summaryFailed: boolean
  retrySummary: () => void
  onClose: () => void
}) {
  const { width, height } = useTerminalDimensions()
  const [scope, setScope] = useState<'session' | 'project'>('session')
  const { result, retry } = useCost(scope)
  useOverlayFocus(costFocus.dialog)
  function retryFailed() {
    if (summaryFailed) retrySummary()
    if (result.status === 'error') retry()
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <DialogContent
        width={Math.min(78, width - 2)}
        paddingY={1}
        gap={1}
        showCloseButton={false}
      >
        <DialogTitle>Cost</DialogTitle>
        <box flexDirection="row" gap={1}>
          <Button
            variant={scope === 'session' ? 'secondary' : 'ghost'}
            onPress={() => setScope('session')}
          >
            Session
          </Button>
          <Button
            variant={scope === 'project' ? 'secondary' : 'ghost'}
            onPress={() => setScope('project')}
          >
            Project
          </Button>
        </box>
        <ScrollArea
          height={Math.max(3, Math.min(24, height - 11))}
          label="Cost details"
          key={scope}
        >
          <box gap={1} flexShrink={0}>
            {summary ? (
              <box flexShrink={0}>
                <text>
                  <strong>Session total</strong>
                </text>
                <text>{totalsText(summary.session)}</text>
                <text>
                  <strong>Project total</strong>
                </text>
                <text>{totalsText(summary.project)}</text>
              </box>
            ) : (
              <text>
                {summaryFailed
                  ? 'Cost totals unavailable.'
                  : 'Loading cost totals…'}
              </text>
            )}
            {result.status === 'ready' ? (
              <CostBreakdown groups={result.data} />
            ) : (
              <text>
                {result.status === 'error'
                  ? 'Cost breakdown unavailable.'
                  : 'Loading cost breakdown…'}
              </text>
            )}
          </box>
        </ScrollArea>
        <DialogFooter>
          {(summaryFailed || result.status === 'error') && (
            <Button onPress={retryFailed}>Retry</Button>
          )}
          <DialogClose autoFocus>Close</DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
