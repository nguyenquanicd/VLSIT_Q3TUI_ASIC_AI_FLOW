import type { Renderable } from '@opentui/core'
import {
  type RefObject,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from '@tui/components/ui/resizable'
import {
  ScrollArea,
  type ScrollAreaHandle,
} from '@tui/components/ui/scroll-area'
import { useFocusInfo } from '@tui/hooks/use-focus-info'
import { useShortcuts } from '@tui/hooks/use-shortcut'
import { revealFocusedNode } from '@tui/lib/ui/focus/focus-scope'
import { cod } from '@tui/lib/ui/nerd-fonts/sets/cod'
import { Pressable, type PressableHandle } from '@tui/lib/ui/pressable'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import type { MarkdownSection } from '../../../../api/artifacts'
import type { ViewerReview } from '../hooks/use-output-review'
import { executionFocus } from '../lib/focus-info'
import { inspectKeys, treeKeys as keys } from '../lib/keymap'
import { stepStatus } from '../lib/step-status'
import { documentSections, markdownBlocks } from '../utils/markdown'
import { DiagramViewer } from './diagram-viewer'

export function MarkdownViewer({
  sections,
  source,
  review,
  inspectRef,
  width,
  bindSection,
}: {
  sections: MarkdownSection[]
  source: string
  review: ViewerReview
  width: number
  inspectRef: RefObject<ScrollAreaHandle | null>
  bindSection?: (node: Renderable, section: MarkdownSection) => void
}) {
  const theme = useTheme()
  const { setFocusInfo } = useFocusInfo()
  const [collapsed, setCollapsed] = useState(new Set<string>())
  const handles = useRef(new Map<string, PressableHandle>())
  const [cursor, setCursor] = useState<string>()
  const entries = useMemo(
    () => (sections.length ? sections : documentSections(source)),
    [sections, source],
  )
  const tree = useMemo(() => {
    const stack: MarkdownSection[] = []
    return entries.map((section) => {
      while (stack.length && (stack.at(-1)?.level ?? 0) >= section.level)
        stack.pop()
      const parents = stack.map((s) => s.id)
      if (section.level) stack.push(section)
      return { ...section, parents }
    })
  }, [entries])
  const nodes = useMemo(() => {
    if (!review.pendingOnly || !sections.length) return tree
    const keep = new Set<string>()
    for (const node of tree)
      if (review.items.get(node.id)?.confirmedAt === null) {
        keep.add(node.id)
        for (const parent of node.parents) keep.add(parent)
      }
    return tree.filter((node) => keep.has(node.id))
  }, [tree, review.pendingOnly, review.items, sections.length])
  const selected =
    nodes.find((n) => n.id === review.selected?.id) ??
    nodes.find(
      (n) =>
        n.content &&
        (!review.pendingOnly ||
          !sections.length ||
          review.items.get(n.id)?.confirmedAt === null),
    )
  const branches = new Set(nodes.flatMap((n) => n.parents))
  const rows = nodes.filter((n) => !n.parents.some((p) => collapsed.has(p)))
  const active =
    rows.find((n) => n.id === cursor) ??
    rows.find((n) => n === selected) ??
    rows[0]
  const index = active ? rows.indexOf(active) : -1
  const content = useMemo(
    () => markdownBlocks(selected?.content ?? '', theme),
    [selected, theme],
  )
  useEffect(() => {
    if (selected && sections.length && !review.selected) review.select(selected)
  }, [review, sections.length, selected])
  useLayoutEffect(() => {
    if (!selected) return
    inspectRef.current?.scrollTo(0)
    setCursor(selected.id)
    setCollapsed((old) => {
      if (!selected.parents.some((id) => old.has(id))) return old
      const next = new Set(old)
      for (const id of selected.parents) next.delete(id)
      return next
    })
  }, [selected, inspectRef])
  useLayoutEffect(() => {
    if (!selected || selected.parents.some((id) => collapsed.has(id))) return
    const node = handles.current.get(selected.id)?.getNode()
    if (node) revealFocusedNode(node)
  }, [selected, collapsed])
  function toggle(id: string) {
    setCollapsed((old) => {
      const next = new Set(old)
      if (!next.delete(id)) next.add(id)
      return next
    })
  }
  function focus(id?: string) {
    if (id) handles.current.get(id)?.focus()
  }
  useShortcuts(
    [
      { shortcut: keys.up, run: () => focus(rows[index - 1]?.id) },
      { shortcut: keys.down, run: () => focus(rows[index + 1]?.id) },
      { shortcut: keys.first, run: () => focus(rows[0]?.id) },
      { shortcut: keys.last, run: () => focus(rows.at(-1)?.id) },
      {
        shortcut: keys.left,
        run: () => {
          if (active && branches.has(active.id) && !collapsed.has(active.id))
            toggle(active.id)
          else focus(active?.parents.at(-1))
        },
      },
      {
        shortcut: keys.right,
        run: () => {
          if (!active || !branches.has(active.id)) return
          if (collapsed.has(active.id)) toggle(active.id)
          else focus(rows[index + 1]?.id)
        },
      },
      { shortcut: inspectKeys.read, run: () => inspectRef.current?.focus() },
    ],
    () => !!active && !!handles.current.get(active.id)?.getNode()?.focused,
  )
  const body = (
    <ScrollArea label="Outputs" ref={inspectRef} focusRing={false} flexGrow={1}>
      {selected ? (
        <box
          gap={1}
          flexShrink={0}
          ref={(node) => {
            if (node && selected.content) bindSection?.(node, selected)
          }}
        >
          {selected.title && (
            <text>
              <strong>{selected.title}</strong>
            </text>
          )}
          {content.map((block) =>
            'diagram' in block ? (
              <DiagramViewer
                key={`${selected.id}-${block.offset}`}
                diagram={block.diagram}
                offset={block.offset}
              />
            ) : (
              <text
                key={block.offset}
                id={
                  block.offset
                    ? `markdown-block-${block.offset}`
                    : sections.length
                      ? `section-${selected.id}`
                      : 'output-document'
                }
                selectable
                content={block.text}
              />
            ),
          )}
        </box>
      ) : (
        <text>
          {review.pendingOnly
            ? 'No pending items in this file.'
            : 'No section content.'}
        </text>
      )}
    </ScrollArea>
  )
  if (!entries.some((e) => e.level)) return body
  // Keep space for a heading, its disclosure arrow, review icon and ticket count.
  const tocSize = Math.min(50, Math.max(25, Math.ceil((27 / width) * 100)))
  return (
    <box flexGrow={1} flexBasis={0} minHeight={0} overflow="hidden">
      <ResizablePanelGroup height="100%" orientation="horizontal">
        <ResizablePanel defaultSize={tocSize} minSize={15} maxSize={65}>
          <box height="100%" paddingX={1}>
            <ScrollArea
              label="Contents"
              focusable={false}
              focusRing={false}
              flexGrow={1}
            >
              {rows.map((row) => {
                const item = review.items.get(row.id)
                const branch = branches.has(row.id)
                const chosen = selected === row
                const group =
                  !row.content || (review.pendingOnly && !!item?.confirmedAt)
                const title = row.title || 'Introduction'
                return (
                  <Pressable
                    key={row.id}
                    width="100%"
                    label="Contents"
                    paddingX={0}
                    tabStop={active === row}
                    focusRing={false}
                    selected={chosen}
                    ref={(handle) => {
                      if (handle) handles.current.set(row.id, handle)
                      else handles.current.delete(row.id)
                    }}
                    onFocus={() => {
                      setCursor(row.id)
                      if (!group) review.select(row)
                      setFocusInfo(executionFocus.contents)
                    }}
                    onPress={() => {
                      if (branch) toggle(row.id)
                      if (!group) review.select(row)
                    }}
                  >
                    <text
                      selectable={false}
                      flexShrink={0}
                      fg={theme.foreground}
                    >
                      {' '.repeat(row.parents.length)}
                      {branch
                        ? `${collapsed.has(row.id) ? cod.chevron_right : cod.chevron_down} `
                        : ''}
                    </text>
                    {item && (
                      <text
                        selectable={false}
                        flexShrink={0}
                        fg={
                          item.confirmedAt
                            ? stepStatus.completed.color
                            : stepStatus.waiting.color
                        }
                      >
                        {item.confirmedAt ? cod.check : cod.circle}{' '}
                      </text>
                    )}
                    <text
                      selectable={false}
                      flexGrow={1}
                      flexShrink={1}
                      minWidth={0}
                      fg={theme.foreground}
                      truncate
                      wrapMode="none"
                    >
                      {title}
                    </text>
                    {!!item?.tickets.length && (
                      <text
                        selectable={false}
                        flexShrink={0}
                      >{` ${cod.comment} ${item.tickets.length}`}</text>
                    )}
                  </Pressable>
                )
              })}
            </ScrollArea>
          </box>
        </ResizablePanel>
        <ResizableHandle withHandle focusRing={false} label="Resize Contents" />
        <ResizablePanel minSize={35}>
          <box height="100%" paddingX={1}>
            {body}
          </box>
        </ResizablePanel>
      </ResizablePanelGroup>
    </box>
  )
}
