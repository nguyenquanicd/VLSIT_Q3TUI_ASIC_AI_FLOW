import type { ScrollBoxRenderable } from '@opentui/core'
import { type Ref, useLayoutEffect, useRef, useState } from 'react'
import type { TextareaHandle } from '@tui/components/ui/textarea'
import { useFocusInfo } from '@tui/hooks/use-focus-info'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import type { AssistantContext } from '../../../../api/assistant'
import type { StepRun } from '../../../../api/execution'
import { useAssistantPrompt } from '../hooks/use-assistant-prompt'
import { assistantFocus } from '../lib/focus-info'
import { AssistantMessage } from './assistant-message'
import { AssistantPrompt } from './assistant-prompt'
import { AssistantToolbar } from './assistant-toolbar'

const batchSize = 40

export function AssistantPanel({
  promptRef,
  run,
  context,
}: {
  context?: AssistantContext
  promptRef: Ref<TextareaHandle>
  run?: StepRun
}) {
  const { setFocusInfo } = useFocusInfo()
  const theme = useTheme()
  const { messages, historyError, ...prompt } = useAssistantPrompt(
    undefined,
    run,
    context,
  )
  const scroll = useRef<ScrollBoxRenderable>(null)
  const session = messages[0]?.sessionId
  const [window, setWindow] = useState<{ session: string; start: number }>()
  const start =
    window && window.session === session
      ? window.start
      : Math.max(0, messages.length - batchSize)
  useLayoutEffect(() => {
    const box = scroll.current
    if (!session || !box) return
    if (window?.session !== session) {
      setWindow({ session, start })
      box.scrollTo(Infinity)
      return
    }
    if (!start) return
    const earlier = () => {
      if (
        box.scrollTop > box.viewport.height ||
        box.scrollTop + box.viewport.height >= box.scrollHeight
      )
        return
      const first = box.getChildren()[0]
      if (!first) return
      // Prepend earlier messages without moving the text under the cursor.
      const release = box.anchor(first)
      setWindow({ session, start: Math.max(0, start - batchSize) })
      box.afterLayout(release)
    }
    box.verticalScrollBar.on('change', earlier)
    return () => {
      box.verticalScrollBar.off('change', earlier)
    }
  }, [session, start, window])
  return (
    <box flexDirection="column" flexGrow={1} minHeight={0}>
      <AssistantToolbar {...prompt} />
      <scrollbox
        ref={scroll}
        flexGrow={1}
        minHeight={0}
        scrollX={false}
        stickyScroll
        stickyStart="bottom"
        focusable={false}
      >
        {historyError && <text fg={theme.destructive}>{historyError}</text>}
        {messages.slice(start).map((message) => (
          <AssistantMessage
            key={message.id}
            role={message.role}
            text={message.text}
            state={message.state}
            recovery={
              message.role === 'assistant' && message.state.status === 'held'
                ? {
                    disabled: prompt.readOnly,
                    run: prompt.recover,
                    focus: (label) =>
                      setFocusInfo(assistantFocus.recovery(label)),
                  }
                : undefined
            }
            operations={
              message.role === 'assistant' ? message.operations : undefined
            }
          />
        ))}
      </scrollbox>
      <AssistantPrompt promptRef={promptRef} {...prompt} />
    </box>
  )
}
