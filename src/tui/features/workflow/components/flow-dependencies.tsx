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
import type {
  DiagramData,
  dependencyDiagram,
  Target,
} from '../utils/dependency-diagram'
import { DependencyCanvas } from './dependency-canvas'
export function FlowDependencies({
  data,
  diagram,
  current,
  select,
  open,
}: {
  data: DiagramData
  diagram: ReturnType<typeof dependencyDiagram>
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
  const hasRouting = flow?.stages.some((stage) =>
    stage.steps.some(
      (step) =>
        step.next?.length || step.inputs.some((input) => input.feedbackFrom),
    ),
  )
  if (flow && !flow.stages.some((stage) => stage.steps.length))
    return <text>No active steps.</text>
  const props = diagram.targets
    ? {
        title,
        diagram,
        current,
        choose: (target: Target) => {
          select(target)
          open()
        },
        details: () => setExpanded(false),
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
          {flow && !flow.dependencies.length && !hasRouting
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
            <box height={1} flexShrink={0} flexDirection="row" gap={2}>
              <DialogTitle>{title}</DialogTitle>
              <Button
                variant="ghost"
                onPress={() => {
                  const target =
                    current ?? props.diagram.targets.find((t) => !t.edge)
                  if (target) props.choose(target)
                  props.details()
                }}
              >
                Details
              </Button>
            </box>
            <box minHeight={0} flexGrow={1}>
              <DependencyCanvas {...props} expanded />
            </box>
          </DialogContent>
        </Dialog>
      )}
    </box>
  )
}
