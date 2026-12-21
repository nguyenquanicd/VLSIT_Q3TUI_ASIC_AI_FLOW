import { useEffect, useMemo, useRef, useState } from 'react'
import { Button } from '@tui/components/ui/button'
import { ScrollArea } from '@tui/components/ui/scroll-area'
import { Separator } from '@tui/components/ui/separator'
import { useFocusInfo } from '@tui/hooks/use-focus-info'
import { useShortcuts } from '@tui/hooks/use-shortcut'
import { Pressable, type PressableHandle } from '@tui/lib/ui/pressable'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import { useBoxSize } from '@tui/lib/ui/use-box-size'
import type { useToolCalls } from '../hooks/use-tool-calls'
import { toolFocus } from '../lib/focus-info'
import { callKeys } from '../lib/keymap'
import { cell, columns, type Sort, sortCalls } from '../utils/tool-call'

export function ToolCallTable({
  state,
}: {
  state: ReturnType<typeof useToolCalls>
}) {
  const { calls, history, id, open, loading, error, reload, loadMore } = state
  const size = useBoxSize()
  const theme = useTheme()
  const { setFocusInfo } = useFocusInfo()
  const [sort, setSort] = useState<Sort>()
  const [cursor, setCursor] = useState<string>()
  const rows = useMemo(() => sortCalls(calls, sort), [calls, sort])
  const handles = useRef(new Map<string, PressableHandle>())
  const { restoreRow, busy } = state
  const restoreId = rows.find((row) => row.id === restoreRow.current)?.id
  useEffect(() => {
    if (busy || !restoreId || restoreRow.current !== restoreId) return
    restoreRow.current = undefined
    handles.current.get(restoreId)?.focus()
  }, [busy, restoreId, restoreRow])
  const current =
    rows.find((c) => c.id === cursor) ??
    rows.find((c) => c.id === id) ??
    rows[0]
  const index = current ? rows.indexOf(current) : -1
  function focus(n: number) {
    const row = rows[n]
    if (row) handles.current.get(row.id)?.focus()
  }
  useShortcuts(
    [
      { shortcut: callKeys.up, run: () => focus(index - 1) },
      { shortcut: callKeys.down, run: () => focus(index + 1) },
      { shortcut: callKeys.first, run: () => focus(0) },
      { shortcut: callKeys.last, run: () => focus(rows.length - 1) },
    ],
    () => !!current && !!handles.current.get(current.id)?.getNode()?.focused,
  )
  const minimum = columns.reduce((sum, [, , width]) => sum + width + 1, 0)
  const extra = Math.max(0, size.width - minimum)
  const share = Math.floor(extra / 4)
  const widths = columns.map(
    ([key, , width]) =>
      width +
      (key === 'status'
        ? extra - 3 * share
        : ['stepId', 'worktree', 'tool'].includes(key)
          ? share
          : 0),
  )
  const narrow = size.width < minimum
  return (
    <box
      ref={size.ref}
      onSizeChange={size.onSizeChange}
      height="100%"
      renderBefore={size.renderBefore}
      minHeight={0}
    >
      {error && (
        <box flexDirection="row" gap={1}>
          <text fg={theme.destructive}>{error}</text>
          <Button variant="ghost" onPress={reload}>
            Reload
          </Button>
        </box>
      )}
      {!rows.length ? (
        !error && (
          <text fg={theme.mutedForeground}>
            {loading
              ? 'Loading calls...'
              : history
                ? 'No ended calls.'
                : 'No active calls.'}
          </text>
        )
      ) : (
        <ScrollArea
          orientation="horizontal"
          focusRing={false}
          focusable={false}
          label="Tool columns"
        >
          <box
            width={Math.max(minimum, size.width)}
            height={Math.max(
              1,
              size.height - (narrow ? 1 : 0) - (error ? 1 : 0),
            )}
            flexShrink={0}
          >
            <box flexDirection="row" gap={1} height={1} flexShrink={0}>
              {columns.map(([key, label], i) => (
                <Pressable
                  key={key}
                  width={widths[i]}
                  paddingX={0}
                  focusRing={false}
                  label={`Sort by ${label}`}
                  onPress={() => {
                    if (sort?.key !== key)
                      setSort({
                        key,
                        descending: ![
                          'tool',
                          'stepId',
                          'worktree',
                          'status',
                        ].includes(key),
                      })
                    else setSort({ key, descending: !sort.descending })
                  }}
                >
                  <text
                    selectable={false}
                    fg={sort?.key === key ? theme.primary : theme.foreground}
                  >
                    {key === 'lastLogAt' && sort?.key === key ? 'Log' : label}
                    {sort?.key === key ? (sort.descending ? '↓' : '↑') : ''}
                  </text>
                </Pressable>
              ))}
            </box>
            <Separator />
            <ScrollArea label="Tool calls" focusable={false}>
              <box flexShrink={0}>
                {rows.map((call) => (
                  <Pressable
                    key={call.id}
                    label="Tool calls"
                    ref={(node) => {
                      if (node) handles.current.set(call.id, node)
                      else handles.current.delete(call.id)
                    }}
                    paddingX={0}
                    gap={1}
                    width="100%"
                    focusRing={false}
                    selected={call.id === id}
                    disabled={state.busy}
                    tabStop={call === current}
                    onFocus={() => {
                      setCursor(call.id)
                      setFocusInfo(toolFocus.calls)
                    }}
                    onPress={() => open(call.id)}
                  >
                    {columns.map(([key], i) => (
                      <text
                        key={key}
                        width={widths[i]}
                        flexShrink={0}
                        truncate
                        wrapMode="none"
                        selectable={false}
                        fg={
                          call.id === id ? theme.primaryForeground : undefined
                        }
                      >
                        {cell(call, key)}
                      </text>
                    ))}
                  </Pressable>
                ))}
                {loadMore && (
                  <box alignItems="center">
                    <Button
                      variant="ghost"
                      disabled={loading}
                      onPress={loadMore}
                    >
                      {loading ? 'Loading...' : 'Load more'}
                    </Button>
                  </box>
                )}
              </box>
            </ScrollArea>
          </box>
        </ScrollArea>
      )}
    </box>
  )
}
