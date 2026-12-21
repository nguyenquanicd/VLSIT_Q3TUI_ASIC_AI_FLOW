import type { BoxRenderable } from '@opentui/core'
import { useRenderer } from '@opentui/react'
import { type Ref, useEffect, useState } from 'react'
import { Button } from '@tui/components/ui/button'
import { Textarea, type TextareaHandle } from '@tui/components/ui/textarea'
import { usePanels } from '@tui/features/shell/hooks/use-panels'
import { useFocusInfo } from '@tui/hooks/use-focus-info'
import { useShortcuts } from '@tui/hooks/use-shortcut'
import { Overlay } from '@tui/lib/ui/overlay/overlay'
import { ComponentStylesProvider } from '@tui/lib/ui/style-review'
import { tooltipDefaults } from '@tui/lib/ui/styles'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import { assistantFocus } from '../lib/focus-info'
import { assistantKeymap } from '../lib/keymap'

const promptStyles = {
  textarea: {
    parts: { 'textarea/Textarea': { paddingY: 1 } },
    notes: '',
    reviewed: false,
  },
}

const tips = {
  Queue: 'Send after the current turn',
  Steer: 'Guide the current turn',
}
type Props = {
  home: boolean
  running: boolean
  onStop: () => void
  height?: 4 | 6
  promptRef: Ref<TextareaHandle>
  value: string
  onChange: (value: string) => void
  onSend: (delivery?: 'steer' | 'queue') => void
  readOnly: boolean
  error: string
}
export function AssistantPrompt({
  height = 4,
  home,
  running,
  onStop,
  promptRef,
  value,
  onChange,
  onSend,
  readOnly,
  error,
}: Props) {
  const { statusTipOpen, prompt } = usePanels()
  const renderer = useRenderer()
  const theme = useTheme()
  const { hints, setFocusInfo } = useFocusInfo()
  const [hover, setHover] = useState<{
    label: keyof typeof tips
    node: BoxRenderable
  }>()
  const [tip, setTip] = useState<typeof hover>()
  useEffect(() => {
    setTip(undefined)
    if (!running || !hover) return
    const timer = setTimeout(() => setTip(hover), 350)
    return () => clearTimeout(timer)
  }, [running, hover])
  useEffect(() => {
    const info = assistantFocus.prompt(home, running)
    if (
      renderer.currentFocusedEditor?.id === 'assistant-prompt' &&
      (hints[0] === assistantKeymap.send ||
        hints[0] === assistantKeymap.steer) &&
      hints[0] !== info.hints[0]
    )
      setFocusInfo(info)
  }, [home, running, renderer, hints, setFocusInfo])
  useShortcuts(
    [
      {
        shortcut: running ? assistantKeymap.steer : assistantKeymap.send,
        run: () => onSend(),
      },
      ...(running
        ? [{ shortcut: assistantKeymap.queue, run: () => onSend('queue') }]
        : []),
      {
        shortcut: assistantKeymap.newline,
        run: () => renderer.currentFocusedEditor?.insertText('\n'),
      },
    ],
    () => !readOnly && renderer.currentFocusedEditor?.id === 'assistant-prompt',
  )
  return (
    <box
      width="100%"
      flexShrink={0}
      flexDirection="column"
      marginTop={1}
      gap={1}
    >
      <ComponentStylesProvider profiles={home ? promptStyles : {}}>
        <Textarea
          ref={promptRef}
          id="assistant-prompt"
          label="Assistant"
          focusRing={!statusTipOpen}
          autoFocus
          height={height}
          invalid={Boolean(error)}
          placeholder="Ask Assistant…"
          readOnly={readOnly}
          value={value}
          onValueChange={onChange}
        />
      </ComponentStylesProvider>
      <box flexDirection="row" gap={1} flexShrink={0}>
        {running && (
          <Button
            variant="destructive"
            focusRing={false}
            disabled={readOnly}
            onPress={() => {
              prompt.current?.focus()
              onStop()
            }}
          >
            Stop
          </Button>
        )}
        <box flexGrow={1} />
        {running ? (
          (['Queue', 'Steer'] as const).map((label) => {
            let node: BoxRenderable | null = null
            const show = () => {
              if (node) setHover({ label, node })
            }
            const hide = () =>
              setHover((prev) => (prev?.label === label ? undefined : prev))
            return (
              // biome-ignore lint/a11y/noStaticElementInteractions: Button handles activation.
              // biome-ignore lint/a11y/useKeyWithMouseEvents: Keyboard focus shows the same tooltip.
              <box
                key={label}
                ref={(el) => {
                  node = el
                }}
                onMouseOver={show}
                onMouseOut={hide}
              >
                <Button
                  variant={label === 'Queue' ? 'secondary' : 'default'}
                  focusRing={false}
                  disabled={readOnly || !value.trim()}
                  onFocus={show}
                  onBlur={hide}
                  onPress={() => {
                    hide()
                    prompt.current?.focus()
                    onSend(label === 'Queue' ? 'queue' : 'steer')
                  }}
                >
                  {label}
                </Button>
              </box>
            )
          })
        ) : (
          <Button
            focusRing={false}
            disabled={readOnly || !value.trim()}
            onPress={() => {
              prompt.current?.focus()
              onSend()
            }}
          >
            Send
          </Button>
        )}
      </box>
      {running && tip && !tip.node.isDestroyed && (
        <Overlay
          {...tooltipDefaults}
          anchorPoint={{ x: tip.node.screenX, y: tip.node.screenY }}
          interactive={false}
          side="top"
          onClose={() => setTip(undefined)}
        >
          <text fg={theme.popoverForeground}>{tips[tip.label]}</text>
        </Overlay>
      )}
      {error && <text fg={theme.destructive}>{error}</text>}
    </box>
  )
}
