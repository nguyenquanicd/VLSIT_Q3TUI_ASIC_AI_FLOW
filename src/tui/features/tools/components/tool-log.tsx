import {
  type BoxRenderable,
  type Renderable,
  ScrollBoxRenderable,
} from '@opentui/core'
import { type RefObject, useLayoutEffect, useRef } from 'react'
import { Button } from '@tui/components/ui/button'
import {
  ScrollArea,
  type ScrollAreaHandle,
} from '@tui/components/ui/scroll-area'
import { cod } from '@tui/lib/ui/nerd-fonts/sets/cod'
import { fa } from '@tui/lib/ui/nerd-fonts/sets/fa'
import { useToolLog } from '../hooks/use-tool-log'

export function ToolLog({
  callId,
  scrollRef,
  bindPage,
}: {
  callId: string
  scrollRef: RefObject<ScrollAreaHandle | null>
  bindPage?: (node: Renderable, callId: string) => (() => void) | undefined
}) {
  const {
    pages,
    following,
    loading,
    failed,
    pageFailed,
    retry,
    older,
    newer,
    latest,
  } = useToolLog(callId)
  const nodes = useRef(new Map<string, BoxRenderable>())
  const first = pages[0]
  const last = pages.at(-1)
  useLayoutEffect(() => {
    if (following && last) scrollRef.current?.scrollTo(Number.MAX_SAFE_INTEGER)
  }, [following, last, scrollRef])

  const anchor = useRef<{
    scroll: ScrollBoxRenderable
    release: () => void
  } | null>(null)
  useLayoutEffect(() => {
    if (loading || !anchor.current) return
    const { scroll, release } = anchor.current
    anchor.current = null
    if (!scroll.isDestroyed) scroll.afterLayout(release)
  })
  function load(read: () => Promise<void>, key: string) {
    const node = nodes.current.get(key)
    let parent = node?.parent
    while (parent && !(parent instanceof ScrollBoxRenderable))
      parent = parent.parent
    scrollRef.current?.focus()
    if (node && parent)
      anchor.current = { scroll: parent, release: parent.anchor(node) }
    void read()
  }
  return (
    <>
      {(failed || pageFailed) && (
        <box flexDirection="row" gap={1}>
          <text>Log unavailable</text>
          {failed && (
            <Button focusRing={false} variant="ghost" onPress={retry}>
              Retry log
            </Button>
          )}
        </box>
      )}
      <ScrollArea ref={scrollRef} label="Log" flexGrow={1} focusRing={false}>
        <box
          flexShrink={0}
          onSizeChange={() => {
            if (following) scrollRef.current?.scrollTo(Number.MAX_SAFE_INTEGER)
          }}
        >
          {!last && !failed && <text>Loading...</text>}
          {older && first && (
            <box flexDirection="row" justifyContent="center" marginBottom={1}>
              <Button
                disabled={loading}
                icon={cod.arrow_up}
                focusRing={false}
                variant="ghost"
                onPress={() => load(older, first.next)}
              >
                Load more
              </Button>
            </box>
          )}
          {pages.map((page) => {
            const text = page.text.replace(/\n$/, '')
            return (
              <box
                key={page.next}
                flexShrink={0}
                ref={(node) => {
                  if (node) nodes.current.set(page.next, node)
                  else nodes.current.delete(page.next)
                }}
              >
                {text ? (
                  <text
                    selectable
                    ref={(node) =>
                      node ? bindPage?.(node, callId) : undefined
                    }
                  >
                    {text}
                  </text>
                ) : (
                  <text>No log output yet.</text>
                )}
              </box>
            )
          })}
          {newer && last && (
            <>
              <box flexDirection="row" justifyContent="center" marginTop={1}>
                <Button
                  disabled={loading}
                  icon={cod.arrow_down}
                  focusRing={false}
                  variant="ghost"
                  onPress={() => load(newer, last.next)}
                >
                  Load more
                </Button>
              </box>
              <box flexDirection="row" justifyContent="center">
                <Button
                  disabled={loading}
                  icon={fa.angle_double_down}
                  focusRing={false}
                  variant="ghost"
                  onPress={() => {
                    scrollRef.current?.focus()
                    latest()
                  }}
                >
                  Go to latest
                </Button>
              </box>
            </>
          )}
        </box>
      </ScrollArea>
    </>
  )
}
