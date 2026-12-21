import { useTerminalDimensions } from '@opentui/react'
import { useState } from 'react'
import { Button } from '@tui/components/ui/button'
import { Dialog, DialogContent, DialogTitle } from '@tui/components/ui/dialog'
import { ScrollArea } from '@tui/components/ui/scroll-area'
import { useOverlayFocus } from '@tui/hooks/use-focus-info'
import { cod } from '@tui/lib/ui/nerd-fonts/sets/cod'
import { executionFocus } from '../lib/focus-info'
import type { Diagram } from '../utils/markdown'
import { Waveform } from './waveform'

export function DiagramViewer({
  diagram,
  offset,
}: {
  diagram: Diagram
  offset: number
}) {
  const [open, setOpen] = useState(false)
  const { width, height } = useTerminalDimensions()
  const isWave = diagram.kind === 'wave'
  useOverlayFocus(
    open ? (isWave ? executionFocus.diagram : executionFocus.mermaid) : null,
  )
  if (diagram.kind === 'failure')
    return (
      <box gap={1} flexShrink={0}>
        <text>
          <strong>{cod.warning} Unable to render diagram</strong>
        </text>
        <text>{diagram.diagnostic}</text>
        <text id={`markdown-block-${offset}`} selectable>
          {diagram.source}
        </text>
        {diagram.contribute && (
          <>
            <text>
              The diagram renderer is still under development. Contribute this
              example to help improve it.
            </text>
            <box alignItems="flex-start">
              <Button disabled variant="secondary" icon={cod.github}>
                Contribute example
              </Button>
            </box>
          </>
        )}
      </box>
    )
  const title = isWave ? 'Waveform' : 'Mermaid'
  const rows = isWave ? diagram.wave.lanes.length * 2 + 1 : diagram.height
  const content = isWave ? (
    <Waveform wave={diagram.wave} />
  ) : (
    <text
      width={diagram.width}
      height={diagram.height}
      flexShrink={0}
      wrapMode="none"
    >
      {diagram.art}
    </text>
  )

  return (
    <box flexShrink={0}>
      <box alignItems="flex-end">
        <Button
          variant="ghost"
          icon={cod.screen_full}
          label={`Expand ${title.toLowerCase()}`}
          onPress={() => setOpen(true)}
        />
      </box>
      <ScrollArea
        label={title}
        orientation="both"
        height={Math.min(16, rows + 1)}
        focusRing={false}
      >
        {content}
      </ScrollArea>
      {open && (
        <Dialog open onOpenChange={setOpen}>
          <DialogContent
            width={Math.max(1, width - 4)}
            height={Math.max(1, height - 2)}
          >
            <DialogTitle>{title}</DialogTitle>
            <ScrollArea
              label={`Expanded ${title.toLowerCase()}`}
              orientation="both"
              height={Math.max(1, height - 8)}
              width="100%"
              focusRing={false}
            >
              {content}
            </ScrollArea>
          </DialogContent>
        </Dialog>
      )}
    </box>
  )
}
