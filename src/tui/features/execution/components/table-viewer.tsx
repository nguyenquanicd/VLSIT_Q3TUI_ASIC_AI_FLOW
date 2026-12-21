import { stringWidth } from 'bun'
import { useEffect, useMemo } from 'react'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@tui/components/ui/table'
import { cod } from '@tui/lib/ui/nerd-fonts/sets/cod'
import { tableDefaults } from '@tui/lib/ui/styles'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import type { OutputView } from '../../../../api/artifacts'
import type { ViewerReview } from '../hooks/use-output-review'
import { useViewerWindow } from '../hooks/use-viewer-window'
import { stepStatus } from '../lib/step-status'

type Rows = Extract<OutputView, { kind: 'table' }>['rows']['items']
// TCN TableRow has one content line and a bottom border.
const rowHeight = 2
function display(value: Rows[number]['values'][string] | undefined) {
  return typeof value === 'string'
    ? value.replace(/[\r\n\t]/g, ' ')
    : (JSON.stringify(value) ?? '')
}
export function TableViewer({
  columns,
  rows,
  review,
  scrollTo,
}: {
  review: ViewerReview
  scrollTo: (top: number) => void
  columns: string[]
  rows: Rows
}) {
  const theme = useTheme()
  const { root, header, start, count } = useViewerWindow(rowHeight)
  const marked = review.items.size > 0
  const index = review.selected
    ? rows.findIndex((r) => r.id === review.selected?.id)
    : -1
  useEffect(() => {
    if (index >= 0) scrollTo(index * rowHeight)
  }, [index, scrollTo])
  const widths = useMemo(
    () => [
      ...(marked ? [5] : []),
      ...columns.map((column) => {
        let width = stringWidth(column)
        for (const row of rows)
          width = Math.max(width, stringWidth(display(row.values[column])))
        return width + tableDefaults.cell.paddingX * 2
      }),
    ],
    [columns, rows, marked],
  )
  const width = widths.reduce((sum, w) => sum + w, 0)
  return (
    <box
      ref={root}
      onSizeChange={() => {
        if (index >= 0) scrollTo(index * rowHeight)
      }}
      width={width}
      height={(rows.length + 1) * rowHeight}
      flexShrink={0}
    >
      <box position="absolute" top={(start + 1) * rowHeight} width={width}>
        <Table columnWidths={widths}>
          <TableBody>
            {rows.slice(start, start + count).map((row) => {
              const item = review.items.get(row.id)
              const selected = review.selected?.id === row.id
              return (
                <box key={row.id} height={rowHeight} flexShrink={0}>
                  {selected && (
                    <box
                      position="absolute"
                      zIndex={-1}
                      width="100%"
                      height={1}
                      backgroundColor={theme.secondary}
                    />
                  )}
                  <TableRow
                    focusRing={false}
                    label={row.id}
                    onSelect={() => review.select(row)}
                  >
                    {marked && (
                      <TableCell>
                        <text
                          selectable={false}
                          fg={
                            item?.confirmedAt
                              ? stepStatus.completed.color
                              : stepStatus.waiting.color
                          }
                        >
                          {item
                            ? item.confirmedAt
                              ? cod.check
                              : cod.circle
                            : ' '}
                          {item?.tickets.length ? ` ${cod.comment}` : ''}
                        </text>
                      </TableCell>
                    )}
                    {columns.map((column, i) => (
                      <TableCell
                        key={column}
                        width={widths[i + (marked ? 1 : 0)]}
                      >
                        <text
                          selectable={false}
                          wrapMode="none"
                          fg={theme.foreground}
                        >
                          {display(row.values[column])}
                        </text>
                      </TableCell>
                    ))}
                  </TableRow>
                </box>
              )
            })}
          </TableBody>
        </Table>
      </box>
      <box
        position="absolute"
        ref={header}
        width={width}
        backgroundColor={theme.background}
      >
        <Table columnWidths={widths}>
          <TableHeader>
            <TableRow>
              {marked && <TableHead> </TableHead>}
              {columns.map((column, i) => (
                <TableHead key={column} width={widths[i + (marked ? 1 : 0)]}>
                  {column}
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
        </Table>
      </box>
    </box>
  )
}
