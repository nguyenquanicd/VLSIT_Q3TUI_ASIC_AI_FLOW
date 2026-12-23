import { useTerminalDimensions } from '@opentui/react'
import { useState } from 'react'
import { CostIndicator } from '@tui/features/cost/components/cost-indicator'
import { ModeSelector } from '@tui/features/execution/components/mode-selector'
import { FlowSelector } from '@tui/features/workflow/components/flow-selector'
import { ComponentStylesProvider } from '@tui/lib/ui/style-review'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import { MenuBar } from './menu-bar'
import { WorkingDirectory } from './working-directory'

const compactMenubar = {
  menubar: {
    parts: { 'menubar/MenubarTrigger': { paddingX: 0 } },
    notes: '',
    reviewed: false,
  },
}

export function TitleBar({ projectPath }: { projectPath?: string }) {
  const theme = useTheme()
  const { width } = useTerminalDimensions()
  const [flowOpen, setFlowOpen] = useState(false)
  const [costOpen, setCostOpen] = useState(false)
  const openCost = () => setCostOpen(true)
  return (
    <box
      id="titlebar"
      height={1}
      flexShrink={0}
      flexDirection="row"
      gap={1}
      backgroundColor={theme.card}
      overflow="hidden"
    >
      <box paddingX={1} flexShrink={0}>
        <text fg={theme.primary}>
          <strong>Q3Studio</strong>
        </text>
      </box>
      <ComponentStylesProvider profiles={width < 80 ? compactMenubar : null}>
        <MenuBar openFlow={() => setFlowOpen(true)} openCost={openCost} />
      </ComponentStylesProvider>
      {projectPath ? (
        <WorkingDirectory path={projectPath} />
      ) : (
        <box flexGrow={1} />
      )}
      <ModeSelector />
      <FlowSelector open={flowOpen} onOpenChange={setFlowOpen} />
      <box flexShrink={0}>
        <CostIndicator
          open={costOpen}
          onOpen={openCost}
          onClose={() => setCostOpen(false)}
        />
      </box>
    </box>
  )
}
