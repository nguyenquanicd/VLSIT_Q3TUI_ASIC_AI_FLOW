import { useRef, useState } from 'react'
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
import { usePanels } from '@tui/features/shell/hooks/use-panels'
import { InterruptDialog } from '@tui/features/tools/components/interrupt-dialog'
import { ToolCallDetails } from '@tui/features/tools/components/tool-call-details'
import { ToolCallTable } from '@tui/features/tools/components/tool-call-table'
import { ToolLog } from '@tui/features/tools/components/tool-log'
import { useToolCalls } from '@tui/features/tools/hooks/use-tool-calls'
import { cod } from '@tui/lib/ui/nerd-fonts/sets/cod'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import type { ToolCall } from '../../../api/tools'

export default function TaskManagerPage() {
  const panels = usePanels()
  const theme = useTheme()
  const state = useToolCalls()
  const { id, details, history, changeTab, busy, perform } = state
  const scroll = useRef<ScrollAreaHandle>(null)
  const [interrupt, setInterrupt] = useState<ToolCall>()
  const [split, setSplit] = useState([55, 45])
  const tab = history ? 'History' : 'Active'
  const [bottom, setBottom] = useState('Log')
  return (
    <>
      <ResizablePanelGroup
        height="100%"
        layout={panels.taskAssistant ? panels.side : [100]}
        onLayoutChange={panels.setSide}
      >
        {panels.taskAssistant && (
          <ResizablePanel id="SidePanel" minSize={20} maxSize={60}>
            <box paddingX={1} height="100%">
              <Tabs defaultValue="Assistant">
                <box
                  flexDirection="row"
                  height={1}
                  flexShrink={0}
                  justifyContent="space-between"
                >
                  <TabsList>
                    <AssistantTab />
                  </TabsList>
                  <Button
                    variant="ghost"
                    icon={cod.close}
                    label="Close SidePanel"
                    onPress={() => panels.setTaskAssistant(false)}
                  />
                </box>
                <TabsContent value="Assistant">
                  <AssistantPanel
                    promptRef={panels.prompt}
                    context={{ workbench: 'task_manager', toolCallId: id }}
                  />
                </TabsContent>
              </Tabs>
            </box>
          </ResizablePanel>
        )}
        {panels.taskAssistant && (
          <ResizableHandle
            withHandle
            focusRing={false}
            label="Resize SidePanel"
          />
        )}
        <ResizablePanel minSize={30}>
          <ResizablePanelGroup
            height="100%"
            orientation="vertical"
            layout={id ? split : [100]}
            onLayoutChange={setSplit}
          >
            <ResizablePanel id="MainPanel" minSize={30}>
              <box paddingX={1} height="100%">
                <Tabs
                  value={tab}
                  onValueChange={(value) => {
                    if (!busy) {
                      changeTab(value === 'History')
                      setBottom('Log')
                    }
                  }}
                >
                  <TabsList>
                    <TabsTrigger value="Active" />
                    <TabsTrigger value="History" />
                  </TabsList>
                  <TabsContent value={tab}>
                    <ToolCallTable key={tab} state={state} />
                  </TabsContent>
                </Tabs>
              </box>
            </ResizablePanel>
            {id && (
              <ResizableHandle
                withHandle
                focusRing={false}
                label="Resize BottomPanel"
              />
            )}
            {id && (
              <ResizablePanel id="BottomPanel" minSize={20}>
                <box paddingX={1} height="100%">
                  <Tabs value={bottom} onValueChange={setBottom}>
                    <box flexDirection="row" height={1} flexShrink={0} gap={1}>
                      <TabsList>
                        <TabsTrigger value="Log" focusRing={false} />
                        <TabsTrigger value="Details" focusRing={false} />
                      </TabsList>
                      <box flexGrow={1} minWidth={0}>
                        <text
                          truncate
                          wrapMode="none"
                          fg={theme.mutedForeground}
                        >
                          {details
                            ? `${details.stepId} · ${details.tool} · ${id}`
                            : id}
                        </text>
                      </box>
                      {!state.observer &&
                        details?.actions.includes('interrupt') && (
                          <Button
                            variant="destructive"
                            disabled={busy}
                            onPress={() => setInterrupt(details)}
                          >
                            Interrupt
                          </Button>
                        )}
                      {!state.observer &&
                        details?.actions.includes('retry') &&
                        state.retryAllowed && (
                          <Button
                            disabled={busy}
                            onPress={() => {
                              setBottom('Log')
                              void perform('retry', id)
                            }}
                          >
                            Retry
                          </Button>
                        )}
                      <Button
                        variant="ghost"
                        icon={cod.close}
                        label="Close BottomPanel"
                        disabled={busy}
                        onPress={() => {
                          state.open()
                          setBottom('Log')
                        }}
                      />
                    </box>
                    {state.actionError && (
                      <text fg={theme.destructive}>{state.actionError}</text>
                    )}
                    <TabsContent value="Log">
                      <box height="100%">
                        <ToolLog key={id} callId={id} scrollRef={scroll} />
                      </box>
                    </TabsContent>
                    <TabsContent value="Details">
                      {details ? (
                        <box height="100%">
                          <ToolCallDetails key={id} call={details} />
                        </box>
                      ) : (
                        !state.actionError && <text>Loading details...</text>
                      )}
                    </TabsContent>
                  </Tabs>
                </box>
              </ResizablePanel>
            )}
          </ResizablePanelGroup>
        </ResizablePanel>
      </ResizablePanelGroup>
      {interrupt && (
        <InterruptDialog
          call={interrupt}
          close={() => setInterrupt(undefined)}
          confirm={() => {
            setInterrupt(undefined)
            void perform('interrupt', interrupt.id)
          }}
        />
      )}
    </>
  )
}
