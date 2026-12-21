import { useTerminalDimensions } from '@opentui/react'
import { useRouter } from 'tcn-router/navigation'
import { Button } from '@tui/components/ui/button'
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from '@tui/components/ui/resizable'
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@tui/components/ui/tabs'
import { AssistantPrompt } from '@tui/features/assistant/components/assistant-prompt'
import { ModelSelector } from '@tui/features/assistant/components/model-selector'
import { useAssistantPrompt } from '@tui/features/assistant/hooks/use-assistant-prompt'
import { ProblemList } from '@tui/features/problems/components/problem-list'
import {
  Branding,
  brandingWidth,
} from '@tui/features/shell/components/branding'
import { usePanels } from '@tui/features/shell/hooks/use-panels'
import { cod } from '@tui/lib/ui/nerd-fonts/sets/cod'
import { useBoxSize } from '@tui/lib/ui/use-box-size'

export default function Home() {
  const router = useRouter()
  const panels = usePanels()
  const prompt = useAssistantPrompt(() => {
    panels.setAssistantOpen(true)
    router.push('/execution')
  })
  const box = useBoxSize()
  const terminal = useTerminalDimensions()
  const width = Math.min(76, Math.max(1, (box.width || terminal.width) - 6))
  // Before the first panel measurement, reserve the bars and content padding.
  const height = (box.height || terminal.height - 4) - (prompt.error ? 2 : 0)
  // Five branding rows, three blank rows, six prompt rows and two for its ring.
  const compact = width < brandingWidth || height < 16
  return (
    <ResizablePanelGroup
      height="100%"
      orientation="vertical"
      layout={panels.bottomOpen ? panels.bottom : [100]}
      onLayoutChange={panels.setBottom}
    >
      <ResizablePanel id="MainPanel" minSize={35}>
        <box
          paddingX={1}
          ref={box.ref}
          onSizeChange={box.onSizeChange}
          renderBefore={box.renderBefore}
          width="100%"
          height="100%"
          alignItems="center"
          justifyContent="center"
          flexDirection="column"
          overflow="hidden"
        >
          <box
            width={width}
            flexDirection="column"
            alignItems="center"
            gap={Math.min(3, Math.max(0, height - 7))}
            flexShrink={0}
          >
            <Branding compact={compact} />
            {prompt.modelOpen && (
              <ModelSelector
                home
                override={prompt.session?.modelOverride ?? null}
                open={prompt.modelOpen}
                onOpenChange={prompt.setModelOpen}
                select={prompt.selectModel}
                disabled={prompt.readOnly}
              />
            )}
            <AssistantPrompt
              height={compact ? 4 : 6}
              promptRef={panels.prompt}
              {...prompt}
            />
          </box>
        </box>
      </ResizablePanel>
      {panels.bottomOpen && (
        <ResizableHandle
          withHandle
          focusRing={false}
          label="Resize BottomPanel"
        />
      )}
      {panels.bottomOpen && (
        <ResizablePanel id="BottomPanel" minSize={15}>
          <box paddingX={1} height="100%" flexDirection="column">
            <Tabs defaultValue="Problems">
              <box
                flexDirection="row"
                height={1}
                flexShrink={0}
                justifyContent="space-between"
              >
                <TabsList>
                  <TabsTrigger value="Problems">Problems</TabsTrigger>
                </TabsList>
                <Button
                  variant="ghost"
                  icon={cod.close}
                  label="Close BottomPanel"
                  onPress={() => {
                    panels.setBottomOpen(false)
                    panels.prompt.current?.focus()
                  }}
                />
              </box>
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
  )
}
