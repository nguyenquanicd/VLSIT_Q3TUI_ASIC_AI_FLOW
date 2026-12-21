import { useEffect, useRef, useState } from 'react'
import { ScrollArea } from '@tui/components/ui/scroll-area'
import { useProject } from '@tui/features/project/lib/client'
import { useFocusInfo } from '@tui/hooks/use-focus-info'
import { useShortcuts } from '@tui/hooks/use-shortcut'
import { commonKeymap } from '@tui/lib/keymap'
import { cod } from '@tui/lib/ui/nerd-fonts/sets/cod'
import { Pressable, type PressableHandle } from '@tui/lib/ui/pressable'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import type {
  ProblemDetails as Details,
  Problem,
} from '../../../../api/problems'
import { problemKeys as keys, problemFocus } from '../lib/focus-info'
import { ProblemDetails } from './problem-details'

export function ProblemList({
  items,
  error,
  onOpen,
}: {
  onOpen?: (item: Problem) => boolean
  items: readonly Problem[]
  error: string
}) {
  const theme = useTheme()
  const client = useProject()
  const { setFocusInfo } = useFocusInfo()
  const handles = useRef(new Map<string, PressableHandle>())
  const [cursor, setCursor] = useState<string>()
  const [detail, setDetail] = useState<Details>()
  const [failure, setFailure] = useState('')
  const active = items.find((p) => p.id === cursor) ?? items[0]
  const index = active ? items.indexOf(active) : -1
  const generation = useRef(0)
  const detailId = detail?.id
  useEffect(() => {
    const stop = client.subscribe((event) => {
      if (event.type !== 'connection.changed') return
      const request = ++generation.current
      if (event.state !== 'connected' || !detailId) return
      void client.problems.get(detailId).then(
        (latest) => {
          if (request !== generation.current) return
          // Keep the reviewed target so a changed revision still requires reopening.
          setDetail((previous) =>
            previous?.id === detailId
              ? { ...previous, actions: latest.actions }
              : previous,
          )
        },
        () => {
          if (request !== generation.current) return
          setDetail(undefined)
          setFailure('Problem unavailable.')
        },
      )
    })
    return () => {
      generation.current++
      stop()
    }
  }, [client, detailId])
  function focus(item?: Problem) {
    if (item) handles.current.get(item.id)?.focus()
  }
  async function open(item: Problem) {
    const request = ++generation.current
    if (onOpen?.(item)) return
    setFailure('')
    try {
      const current = await client.problems.get(item.id)
      if (request !== generation.current) return
      setDetail(current)
    } catch {
      if (request === generation.current) setFailure('Problem unavailable.')
    }
  }
  useShortcuts(
    [
      { shortcut: keys.up, run: () => focus(items[index - 1]) },
      { shortcut: keys.down, run: () => focus(items[index + 1]) },
      { shortcut: keys.first, run: () => focus(items[0]) },
      { shortcut: keys.last, run: () => focus(items.at(-1)) },
      { shortcut: commonKeymap.open, run: () => active && void open(active) },
    ],
    () =>
      !detail &&
      !!active &&
      !!handles.current.get(active.id)?.getNode()?.focused,
  )
  const current = items.find((p) => p.id === detail?.id)
  useEffect(() => {
    if (!current && detail) setDetail(undefined)
  }, [current, detail])
  if (error) return <text fg={theme.destructive}>{error}</text>
  if (!items.length)
    return <text fg={theme.mutedForeground}>No problems to display.</text>
  return (
    <box height="100%" minHeight={0}>
      {failure && <text fg={theme.destructive}>{failure}</text>}
      <ScrollArea label="Problems" focusable={false} flexGrow={1}>
        <box flexShrink={0}>
          {items.map((item) => (
            <Pressable
              key={item.id}
              label="Problems"
              width="100%"
              paddingX={0}
              gap={1}
              tabStop={active === item}
              focusRing={false}
              ref={(handle) => {
                if (handle) handles.current.set(item.id, handle)
                else handles.current.delete(item.id)
              }}
              onFocus={() => {
                setCursor(item.id)
                setFocusInfo(problemFocus.list)
              }}
              onPress={() => void open(item)}
            >
              <text
                selectable={false}
                flexShrink={0}
                fg={
                  item.severity === 'error'
                    ? theme.destructive
                    : item.severity === 'warning'
                      ? '#FBBF24'
                      : theme.mutedForeground
                }
              >
                {cod[item.severity]}
              </text>
              <text
                selectable={false}
                minWidth={0}
                flexShrink={1}
                truncate
                wrapMode="none"
              >{`${item.affected} \u2014 ${item.message}`}</text>
            </Pressable>
          ))}
        </box>
      </ScrollArea>
      {detail && current && (
        <ProblemDetails
          problem={detail}
          current={current}
          onClose={() => setDetail(undefined)}
        />
      )}
    </box>
  )
}
