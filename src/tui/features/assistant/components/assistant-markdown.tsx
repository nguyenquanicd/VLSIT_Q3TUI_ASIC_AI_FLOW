import type { Links } from 'marked'
import { memo, useMemo } from 'react'
import { DiagramViewer } from '@tui/features/execution/components/diagram-viewer'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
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
  return (
    <box flexShrink={0} width="100%">
      {blocks.map((block, index) => {
        const key = `${block.kind}-${index}`
        switch (block.kind) {
          case 'diagram':
            return (
              <DiagramViewer
                key={key}
                diagram={block.diagram}
                offset={offset + index}
              />
            )
          case 'table':
            return <AssistantTable key={key} table={block.table} />
          case 'rule':
            return <AssistantRule key={key} prefix={block.prefix} />
          case 'text':
            return <text key={key} selectable content={block.content} />
          default:
            return null
        }
      })}
    </box>
  )
})
