import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  ScrollArea,
  type ScrollAreaHandle,
} from '@tui/components/ui/scroll-area'
import { Separator } from '@tui/components/ui/separator'
import { useProject } from '@tui/features/project/lib/client'
import { useFocusInfo } from '@tui/hooks/use-focus-info'
import { useShortcuts } from '@tui/hooks/use-shortcut'
import { cod } from '@tui/lib/ui/nerd-fonts/sets/cod'
import { Overlay } from '@tui/lib/ui/overlay/overlay'
import { Pressable, type PressableHandle } from '@tui/lib/ui/pressable'
import { tooltipDefaults } from '@tui/lib/ui/styles'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import { useBoxSize } from '@tui/lib/ui/use-box-size'
import type { Activity } from '../../../../api/execution'
import { executionFocus } from '../lib/focus-info'
import { treeKeys as keys } from '../lib/keymap'
import { stepStatus } from '../lib/step-status'
import type { TreeData } from '../utils/flow-tree'

export function ActivityList({
  executionId,
  data,
  unavailable,
  onInspect,
}: {
  executionId: string
  data: TreeData
  unavailable: boolean
  onInspect: (activity: Activity, signal: AbortSignal) => Promise<void>
}) {
  const client = useProject()
  const theme = useTheme()
  const size = useBoxSize()
  const [hover, setHover] = useState<string>()
  const [tip, setTip] = useState<string>()
  useEffect(() => {
    setTip(undefined)
    if (!hover) return
    const timer = setTimeout(() => setTip(hover), 350)
    return () => clearTimeout(timer)
  }, [hover])
  const [items, setItems] = useState<Activity[]>([])
  const [loaded, setLoaded] = useState(false)
  const [error, setError] = useState(false)
  const [cursor, setCursor] = useState<string>()
  const handles = useRef(new Map<string, PressableHandle>())
  const scroll = useRef<ScrollAreaHandle>(null)
  const detail = useRef<AbortController>(null)
  const { setFocusInfo } = useFocusInfo()
  useLayoutEffect(() => () => detail.current?.abort(), [])
  useEffect(() => {
    let generation = 0
    async function refresh() {
      const request = ++generation
      const records: Activity[] = []
      let cursor: string | undefined
      try {
        do {
          const page = await client.execution.listActivities({
            executionId,
            cursor,
          })
          if (request !== generation) return
          records.push(...page.items)
          cursor = page.nextCursor
        } while (cursor)
        setItems(records)
        setLoaded(true)
        setError(false)
      } catch {
        if (request === generation) setError(true)
      }
    }
    const unsubscribe = client.subscribe((event) => {
      if (
        event.type === 'connection.changed' ||
        (event.type === 'project.changed' &&
          event.areas.some((area) =>
            ['execution', 'review', 'tools'].includes(area),
          ))
      )
        void refresh()
    })
    void refresh()
    return () => {
      generation++
      unsubscribe()
    }
  }, [client, executionId])
  const active = items.find((a) => a.id === cursor) ?? items.at(-1)
  const index = active ? items.indexOf(active) : -1
  function focus(item?: Activity) {
    if (item) handles.current.get(item.id)?.focus()
  }
  useShortcuts(
    [
      { shortcut: keys.up, run: () => focus(items[index - 1]) },
      { shortcut: keys.down, run: () => focus(items[index + 1]) },
      { shortcut: keys.first, run: () => focus(items[0]) },
      { shortcut: keys.last, run: () => focus(items.at(-1)) },
      { shortcut: keys.inspect, run: () => active && inspect(active) },
    ],
    () => !!active && !!handles.current.get(active.id)?.getNode()?.focused,
  )
  const rows = useMemo(() => {
    const runs = new Map(data.runs.map((run) => [run.id, run]))
    const names = new Map(
      data.flow.stages.flatMap((stage) =>
        stage.steps.map((step) => [step.id, step.displayName] as const),
      ),
    )
    return items.map((activity) => {
      const run = activity.stepRunId ? runs.get(activity.stepRunId) : undefined
      const id = activity.stepId ?? run?.stepId
      const path = run?.worktree
      return {
        activity,
        path,
        worktree: path?.split(/[\\/]/).filter(Boolean).at(-1) ?? '',
        step: id ? (names.get(id) ?? id) : '',
      }
    })
  }, [data, items])
  const hovered = tip ? rows.find((row) => row.activity.id === tip) : undefined
  const workWidth = Math.max(
    8,
    Math.min(
      18,
      Math.floor(size.width * 0.2),
      rows.reduce((w, r) => Math.max(w, Bun.stringWidth(r.worktree)), 8),
    ),
  )
  const stepWidth = Math.max(
    4,
    Math.min(
      24,
      Math.floor((size.width - workWidth - 15) * 0.48),
      rows.reduce((w, r) => Math.max(w, Bun.stringWidth(r.step)), 4),
    ),
  )
  const colors = {
    info: stepStatus.running.color,
    warning: stepStatus.waiting.color,
    error: stepStatus.failed.color,
  }
  function inspect(activity: Activity) {
    setHover(undefined)
    setTip(undefined)
    detail.current?.abort()
    detail.current = new AbortController()
    void onInspect(activity, detail.current.signal)
  }
  return (
    <box
      height="100%"
      minHeight={0}
      ref={size.ref}
      onSizeChange={size.onSizeChange}
    >
      {unavailable && (
        <text fg={theme.destructive}>Activity details unavailable.</text>
      )}
      {error && (
        <text fg={theme.destructive}>Unable to refresh activities.</text>
      )}
      {!items.length && !error ? (
        <text>{loaded ? 'No activities yet.' : 'Loading activities…'}</text>
      ) : (
        <>
          <box flexDirection="row" gap={1} height={1} flexShrink={0}>
            <text width={8}>Time</text>
            <box width={1} />
            <text width={workWidth}>Worktree</text>
            <text width={stepWidth}>Step</text>
            <text wrapMode="none" truncate flexShrink={1} minWidth={0}>
              Message
            </text>
          </box>
          {size.height >= 4 && <Separator />}
          <ScrollArea
            ref={scroll}
            label="Activities"
            focusable={false}
            flexGrow={1}
          >
            <box
              flexShrink={0}
              onSizeChange={() => {
                if (!cursor) scroll.current?.scrollTo(Number.MAX_SAFE_INTEGER)
              }}
            >
              {rows.map(({ activity: a, worktree, step }) => {
                return (
                  <Pressable
                    key={a.id}
                    ref={(handle) => {
                      if (handle) handles.current.set(a.id, handle)
                      else handles.current.delete(a.id)
                    }}
                    width="100%"
                    paddingX={0}
                    gap={1}
                    focusRing={false}
                    tabStop={active === a}
                    label="Activities"
                    onFocus={() => {
                      setCursor(a.id)
                      setFocusInfo(executionFocus.activities)
                    }}
                    onPress={() => inspect(a)}
                    onHoverChange={(over) => setHover(over ? a.id : undefined)}
                  >
                    <text
                      selectable={false}
                      width={8}
                      fg={theme.mutedForeground}
                      flexShrink={0}
                    >
                      {a.timestamp.slice(11, 19)}
                    </text>
                    <text
                      selectable={false}
                      width={1}
                      flexShrink={0}
                      fg={colors[a.level]}
                    >
                      {cod[a.level]}
                    </text>
                    <text
                      selectable={false}
                      width={workWidth}
                      flexShrink={0}
                      wrapMode="none"
                      truncate
                    >
                      {worktree}
                    </text>
                    <text
                      selectable={false}
                      width={stepWidth}
                      flexShrink={0}
                      wrapMode="none"
                      truncate
                    >
                      {step}
                    </text>
                    <text
                      selectable={false}
                      minWidth={0}
                      flexShrink={1}
                      wrapMode="none"
                      truncate
                      flexGrow={1}
                      fg={theme.foreground}
                    >
                      {a.message}
                    </text>
                  </Pressable>
                )
              })}
            </box>
          </ScrollArea>
        </>
      )}
      {hovered?.path && (
        <Overlay
          {...tooltipDefaults}
          anchor={{ current: handles.current.get(hovered.activity.id) ?? null }}
          interactive={false}
          side="top"
          onClose={() => setTip(undefined)}
        >
          <text fg={theme.popoverForeground}>{hovered.path}</text>
        </Overlay>
      )}
    </box>
  )
}
