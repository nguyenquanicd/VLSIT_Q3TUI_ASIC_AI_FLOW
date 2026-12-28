import { RGBA, TextAttributes } from '@opentui/core'
import type { Links } from 'marked'
import { memo, useMemo } from 'react'
import { DiagramViewer } from '@tui/features/execution/components/diagram-viewer'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import { useBoxSize } from '@tui/lib/ui/use-box-size'
import { fitPosition, layoutMessageText } from '../lib/message-layout'
import { messageMarkdown } from '../lib/message-markdown'
import { AssistantRule, AssistantTable } from './assistant-table'

export const AssistantMarkdown = memo(function AssistantMarkdown({
  text,
  running,
  offset,
  references,
}: {
  text: string
  running: boolean
  offset: number
  references?: Readonly<Links>
}) {
  const theme = useTheme()
  const blocks = useMemo(
    () => messageMarkdown(text, theme, running, references),
    [text, theme, running, references],
  )
  const { ref, width, onSizeChange, renderBefore } = useBoxSize()
  const children = useMemo(() => {
    const prefixColor = RGBA.fromHex(
      theme.background === '#FFFFFF' ? theme.chart4 : theme.chart1,
    )
    return blocks.map((block, index) => {
      const key = `${block.kind}-${index}`
      const marginTop = block.spaceBefore ? 1 : 0
      if (block.kind === 'text')
        return (
          <text
            key={key}
            selectable
            marginTop={marginTop}
            content={layoutMessageText(
              block.content,
              block.position,
              width,
              prefixColor,
            )}
          />
        )
      if (block.kind === 'code') {
        const paddingX = width > 3 ? 1 : 0
        const contentWidth = width - 2 * paddingX
        const { first, rest } = fitPosition(block.position, contentWidth)
        return (
          <box
            key={key}
            marginTop={marginTop}
            paddingX={paddingX}
            backgroundColor={
              theme.card === theme.background ? theme.muted : theme.card
            }
          >
            <text
              fg={theme.mutedForeground}
              attributes={TextAttributes.BOLD}
              height={1}
              wrapMode="none"
              truncate
              selectable
            >
              {first + block.label}
            </text>
            {block.content.chunks.some((chunk) => chunk.text) && (
              <text
                selectable
                content={layoutMessageText(
                  block.content,
                  { first: rest, rest },
                  contentWidth,
                  prefixColor,
                  true,
                )}
              />
            )}
          </box>
        )
      }
      return (
        <box key={key} marginTop={marginTop} flexShrink={0} width="100%">
          {block.kind === 'table' ? (
            <AssistantTable table={block.table} />
          ) : block.kind === 'rule' ? (
            <AssistantRule prefix={block.prefix} />
          ) : (
            <DiagramViewer diagram={block.diagram} offset={offset + index} />
          )}
        </box>
      )
    })
  }, [blocks, offset, theme, width])
  if (!blocks.length) return null
  return (
    <box
      ref={ref}
      flexShrink={0}
      width="100%"
      onSizeChange={onSizeChange}
      renderBefore={renderBefore}
    >
      {children}
    </box>
  )
})
