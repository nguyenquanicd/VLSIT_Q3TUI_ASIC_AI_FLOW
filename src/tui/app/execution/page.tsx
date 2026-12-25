import { useTerminalDimensions } from '@opentui/react'
import { useCallback, useMemo, useRef, useState } from 'react'
import { Button } from '@tui/components/ui/button'
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from '@tui/components/ui/resizable'
import type { ScrollAreaHandle } from '@tui/components/ui/scroll-area'
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@tui/components/ui/tabs'
import { AssistantPanel } from '@tui/features/assistant/components/assistant-panel'
import { AssistantTab } from '@tui/features/assistant/components/assistant-tab'
import { ActivityList } from '@tui/features/execution/components/activity-list'
import { FlowTree } from '@tui/features/execution/components/flow-tree'
import {
  type InspectedAssistantTarget,
  StepInspect,
} from '@tui/features/execution/components/step-inspect'
import { useFlowTree } from '@tui/features/execution/hooks/use-flow-tree'
import { ProblemList } from '@tui/features/problems/components/problem-list'
import { useProject } from '@tui/features/project/lib/client'
import { usePanels } from '@tui/features/shell/hooks/use-panels'
import { cod } from '@tui/lib/ui/nerd-fonts/sets/cod'
import type { AssistantContext } from '../../../api/assistant'

export default function FlowExecutionPage() {
  const panels = usePanels()
  const tree = useFlowTree()
  const { selected } = tree
  const execution = tree.data?.state?.execution
  const client = useProject()
  const inspectKey = JSON.stringify([
    tree.scope,
    tree.data?.flow.key,
    execution?.id,
    selected?.step.id,
    selected?.run?.id,
    selected?.run?.workId,
    selected?.run?.revision,
    tree.inspectTarget?.request,
  ])
  const owner = useMemo(() => ({ client, inspectKey }), [client, inspectKey])
  const [bound, setBound] = useState<{
    owner: typeof owner
    target: InspectedAssistantTarget
  }>()
  const onAssistantTarget = useCallback(
    (target: InspectedAssistantTarget) => setBound({ owner, target }),
    [owner],
  )
  const context: AssistantContext | undefined = execution
    ? {
        workbench: 'execution',
        executionId: execution.id,
        ...(bound?.owner === owner ? bound.target : {}),
      }
    : undefined
  const flowNotice =
    tree.status === 'pending' || tree.status === 'error' ? tree.message : null
  const inspect = useRef<ScrollAreaHandle>(null)
  const { width } = useTerminalDimensions()
  // Reserve both tab labels, the close button and panel padding.
  const headerPercent = (28 / Math.max(1, width - 1)) * 100
  const minSide = Math.min(50, Math.max(20, headerPercent))
  return (
    <ResizablePanelGroup
      height="100%"
      layout={panels.sideTab ? panels.side : [100]}
      onLayoutChange={panels.setSide}
    >
      {panels.sideTab && (
        <ResizablePanel id="SidePanel" minSize={minSide} maxSize={65}>
          <box paddingX={1} height="100%" flexDirection="column">
            <Tabs
              value={panels.sideTab}
              onValueChange={(tab) =>
                panels.setSideTab(
                  tab === 'Assistant' ? 'Assistant' : 'Flow Tree',
                )
              }
            >
              <box
                flexDirection="row"
                height={1}
                flexShrink={0}
                justifyContent="space-between"
              >
                <TabsList>
                  <TabsTrigger value="Flow Tree">Flow Tree</TabsTrigger>
                  <AssistantTab />
                </TabsList>
                <Button
                  variant="ghost"
                  icon={cod.close}
                  label="Close SidePanel"
                  onPress={() => panels.setSideTab(null)}
                />
              </box>
              <TabsContent value="Flow Tree">
                <FlowTree
                  tree={tree}
                  inspect={() => inspect.current?.focus()}
                />
              </TabsContent>
              <TabsContent value="Assistant">
                <AssistantPanel promptRef={panels.prompt} context={context} />
              </TabsContent>
            </Tabs>
          </box>
        </ResizablePanel>
      )}
      {panels.sideTab && (
        <ResizableHandle
          withHandle
          focusRing={false}
          label="Resize SidePanel"
        />
      )}
      <ResizablePanel minSize={panels.sideTab ? minSide : 0}>
        <ResizablePanelGroup
          height="100%"
          orientation="vertical"
          layout={panels.bottomTab ? panels.bottom : [100]}
          onLayoutChange={panels.setBottom}
        >
          <ResizablePanel id="MainPanel" minSize={35}>
            <box paddingX={1} height="100%" justifyContent="center">
              {execution?.status === 'stale' && (
                <text flexShrink={0}>
                  <strong>Stale</strong>
                  {` - ${execution.reason}`}
                </text>
              )}
              {selected && tree.data ? (
                <StepInspect
                  key={inspectKey}
                  item={selected}
                  inspectTarget={tree.inspectTarget}
                  data={tree.data}
                  inspectRef={inspect}
                  onAssistantTarget={onAssistantTarget}
                />
              ) : (
                <box alignItems="center">
                  <text>{flowNotice ?? 'Select a step to inspect.'}</text>
                </box>
              )}
            </box>
          </ResizablePanel>
          {panels.bottomTab && (
            <ResizableHandle
              withHandle
              focusRing={false}
              label="Resize BottomPanel"
            />
          )}
          {panels.bottomTab && (
            <ResizablePanel id="BottomPanel" minSize={15}>
              <box paddingX={1} height="100%" flexDirection="column">
                <Tabs
                  value={panels.bottomTab}
                  onValueChange={(tab) =>
                    panels.setBottomTab(
                      tab === 'Problems' ? 'Problems' : 'Activities',
                    )
                  }
                >
                  <box
                    flexDirection="row"
                    height={1}
                    flexShrink={0}
                    justifyContent="space-between"
                  >
                    <TabsList>
                      <TabsTrigger value="Activities">Activities</TabsTrigger>
                      <TabsTrigger value="Problems">Problems</TabsTrigger>
                    </TabsList>
                    <Button
                      variant="ghost"
                      icon={cod.close}
                      label="Close BottomPanel"
                      onPress={() => {
                        panels.setBottomTab(null)
                        panels.prompt.current?.focus()
                      }}
                    />
                  </box>
                  <TabsContent value="Activities">
                    {tree.data?.state ? (
                      <ActivityList
                        key={tree.scope}
                        executionId={tree.data.state.execution.id}
                        data={tree.data}
                        unavailable={tree.activityUnavailable}
                        onInspect={tree.inspectActivity}
                      />
                    ) : (
                      <text>{flowNotice ?? 'No activities yet.'}</text>
                    )}
                  </TabsContent>
                  <TabsContent value="Problems">
                    <box height="100%" minHeight={0}>
                      <ProblemList {...panels.problems} />
                    </box>
                  </TabsContent>
                </Tabs>
              </box>
            </ResizablePanel>
          )}
        </ResizablePanelGroup>
      </ResizablePanel>
    </ResizablePanelGroup>
  )
}
