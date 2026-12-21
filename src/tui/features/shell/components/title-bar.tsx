import { useState } from 'react'
import { CostIndicator } from '@tui/features/cost/components/cost-indicator'
import { ModeSelector } from '@tui/features/execution/components/mode-selector'
import { FlowSelector } from '@tui/features/workflow/components/flow-selector'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import { MenuBar } from './menu-bar'
import { WorkingDirectory } from './working-directory'

export function TitleBar({ projectPath }: { projectPath?: string }) {
  const theme = useTheme()
  const [flowOpen, setFlowOpen] = useState(false)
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
      <MenuBar openFlow={() => setFlowOpen(true)} />
      {projectPath ? (
        <WorkingDirectory path={projectPath} />
      ) : (
        <box flexGrow={1} />
      )}
      <ModeSelector />
      <FlowSelector open={flowOpen} onOpenChange={setFlowOpen} />
      <CostIndicator />
    </box>
  )
}
