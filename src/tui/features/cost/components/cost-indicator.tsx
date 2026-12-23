import { useTerminalDimensions } from '@opentui/react'
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@tui/components/ui/tooltip'
import { cod } from '@tui/lib/ui/nerd-fonts/sets/cod'
import { md } from '@tui/lib/ui/nerd-fonts/sets/md'
import type { UsageTotals } from '../../../../api/usage'
import { money, totalsText, useCost } from '../hooks/use-cost'
import { CostDialog } from './cost-dialog'

const emptyTotal = '$0.00'
const compactSymbols = new Map([
  ['USD', '$'],
  ['EUR', '€'],
  ['GBP', '£'],
])

function compactTotal(totals: UsageTotals, cells: number) {
  const [first, ...rest] = totals.byCurrency.toSorted((a, b) =>
    a.currency.localeCompare(b.currency),
  )
  if (!first) return totals.unknownCalls ? '?' : emptyTotal
  const unknown = totals.unknownCalls ? '?' : ''
  const estimate =
    first.estimated || first.includesSubscriptionEstimate ? '~' : ''
  const amount = money(first, true)
  const full = `${estimate}${amount}${rest.length ? ` +${rest.length}` : ''}${unknown}`
  if (Bun.stringWidth(full) <= cells) return full

  if (!rest.length) {
    const symbol = compactSymbols.get(first.currency)
    if (symbol) {
      const short = `${estimate}${symbol}${amount.slice(first.currency.length + 1)}${unknown}`
      if (Bun.stringWidth(short) <= cells) return short
    }
  }
  const anyEstimate = totals.byCurrency.some(
    (row) => row.estimated || row.includesSubscriptionEstimate,
  )
    ? '~'
    : ''
  const count = `${anyEstimate}${totals.byCurrency.length}ccy${unknown}`
  return Bun.stringWidth(count) <= cells ? count : `${anyEstimate}FX${unknown}`
}

export function CostIndicator({
  open,
  onOpen,
  onClose,
}: {
  open: boolean
  onOpen: () => void
  onClose: () => void
}) {
  const { result, retry } = useCost('summary')
  const { width } = useTerminalDimensions()
  const wide = width >= 83
  // Reserve the title controls and the Cost glyphs before splitting space.
  // The narrow menubar saves eight cells; keep two of them as layout clearance.
  const fixedCells = 66 + (wide ? 3 : 0) - (width < 80 ? 6 : 0)
  const cells = Math.min(16, Math.max(5, Math.floor((width - fixedCells) / 2)))
  const pending = (result.status === 'error' ? '—' : '…').padStart(
    emptyTotal.length,
  )
  const data = result.status === 'ready' ? result.data : undefined
  const session = data ? compactTotal(data.session, cells) : pending
  const project = data ? compactTotal(data.project, cells) : pending
  const description = data
    ? `Session ${totalsText(data.session)}\nProject ${totalsText(data.project)}`
    : result.status === 'error'
      ? 'Cost totals unavailable'
      : 'Loading cost totals…'
  const summary = wide
    ? `${md.clock_outline} ${session}  ${cod.folder} ${project}`
    : `${md.clock_outline}${session} ${cod.folder}${project}`
  return (
    <>
      <Tooltip>
        <TooltipTrigger label="Cost" onPress={onOpen}>
          {summary}
        </TooltipTrigger>
        <TooltipContent width="auto" maxWidth={Math.max(1, width - 2)}>
          {description}
        </TooltipContent>
      </Tooltip>
      {open && (
        <CostDialog
          summary={data}
          summaryFailed={result.status === 'error'}
          retrySummary={retry}
          onClose={onClose}
        />
      )}
    </>
  )
}
