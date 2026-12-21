import { useTerminalDimensions } from '@opentui/react'
import { useMemo, useState } from 'react'
import { Button } from '@tui/components/ui/button'
import { Dialog, DialogContent, DialogTitle } from '@tui/components/ui/dialog'
import { ScrollArea } from '@tui/components/ui/scroll-area'
import { Separator } from '@tui/components/ui/separator'
import { useOverlayFocus } from '@tui/hooks/use-focus-info'
import { cod } from '@tui/lib/ui/nerd-fonts/sets/cod'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import { workflowFocus } from '../lib/focus-info'
import type { DiagramData } from '../utils/dependency-diagram'
import { dependencyDiagram, type Target } from '../utils/dependency-diagram'
import { DependencyCanvas } from './dependency-canvas'
export function FlowDependencies({
  data,
  current,
  select,
  open,
}: {
  data: DiagramData
  current?: Target
  select: (target: Target) => void
  open: () => void
}) {
  const theme = useTheme()
  const { width, height } = useTerminalDimensions()
  const [expanded, setExpanded] = useState(false)
  const flow = 'stages' in data ? data : undefined
  const title = flow
    ? 'Dependencies'
    : 'steps' in data
      ? 'Sequence'
      : 'Task Flow'
  const expandedFocus = useMemo(
    () => workflowFocus.diagram(title, true),
    [title],
  )
  useOverlayFocus(expanded ? expandedFocus : null)
  const diagram = useMemo(() => dependencyDiagram(data), [data])
  const edge = current?.edge
  if (flow && !flow.stages.some((stage) => stage.steps.length))
    return <text>No active steps.</text>
  const props = diagram.targets
    ? {
        title,
        diagram,
        current,
        choose: select,
        details: () => {
          setExpanded(false)
          open()
        },
      }
    : null
  return (
    <box height="100%">
      <box
        height={1}
        flexShrink={0}
        flexDirection="row"
        justifyContent="space-between"
      >
        <text>{title}</text>
        <text
          fg={theme.mutedForeground}
          flexGrow={1}
          minWidth={0}
          truncate
          wrapMode="none"
        >
          {flow && !flow.dependencies.length
            ? ' No dependencies.'
            : 'taskFlow' in data && data.taskFlow.runner === 'extension'
              ? ' Addon determines order'
              : ''}
        </text>
        <Button
          disabled={!props}
          variant="ghost"
          icon={cod.screen_full}
          label="Expand diagram"
          onPress={() => setExpanded(true)}
        />
      </box>
      <Separator />
      {props ? (
        <DependencyCanvas {...props} />
      ) : (
        <ScrollArea height="100%" label="Mermaid source" orientation="both">
          <text fg={theme.destructive}>{diagram.error}</text>
          <text selectable>{diagram.source}</text>
        </ScrollArea>
      )}
      {expanded && props && (
        <Dialog open onOpenChange={setExpanded}>
          <DialogContent
            width={Math.max(1, width - 4)}
            height={Math.max(1, height - 2)}
          >
            <DialogTitle>{title}</DialogTitle>
            {edge && flow && (
              <text>
                {flow.dependencies
                  .filter((d) => d.from === edge.from && d.to === edge.to)
                  .map((d) =>
                    d.reason === 'artifact'
                      ? `Artifact: ${d.artifactId}`
                      : d.reason,
                  )
                  .join('  ')}
              </text>
            )}
            <box height={Math.max(1, height - 10)}>
              <DependencyCanvas {...props} expanded />
            </box>
          </DialogContent>
        </Dialog>
      )}
    </box>
  )
}
