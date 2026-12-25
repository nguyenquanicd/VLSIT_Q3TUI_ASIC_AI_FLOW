import { TabsTrigger } from '@tui/components/ui/tabs'
import { stepStatus } from '@tui/features/execution/lib/step-status'
import { usePanels } from '@tui/features/shell/hooks/use-panels'
import { useTheme } from '@tui/lib/ui/theme/use-theme'

/** The SidePanel's Assistant tab, marked while a permission request waits. */
export function AssistantTab() {
  const { permission } = usePanels()
  const theme = useTheme()
  const { icon, color } = stepStatus.waiting
  return (
    <box>
      <TabsTrigger value="Assistant" />
      {permission.pending && (
        // Drawn over the trigger's trailing padding, so the label stays whole
        // in a narrow panel. Its own background keeps the color on a selected
        // tab, and it stays above a focused trigger.
        <text
          position="absolute"
          right={0}
          top={0}
          zIndex={11}
          selectable={false}
          fg={color}
          bg={theme.background}
        >
          {icon}
        </text>
      )}
    </box>
  )
}
