import type { PropsWithChildren } from 'react'
import { finishAssistantDrafts } from '@tui/features/assistant/hooks/use-assistant-prompt'
import { useProjectSwitchGuard } from '@tui/features/project/lib/project-switch'
import { AppShell } from '@tui/features/shell/components/app-shell'
import { checkDefinitionDrafts } from '@tui/features/workflow/utils/editor-drafts'
import { ThemeProvider } from '@tui/lib/ui/theme/provider'
import type { ProjectClient } from '../../api/client'

export default function RootLayout({
  children,
  project,
}: PropsWithChildren<{ project?: ProjectClient }>) {
  useProjectSwitchGuard(async () => {
    if (!project) return
    await finishAssistantDrafts(project)
    checkDefinitionDrafts(project)
  })
  if (!project) throw Error('Open Q3 Studio through its project launcher.')
  return (
    <ThemeProvider theme="dark">
      <AppShell client={project}>{children}</AppShell>
    </ThemeProvider>
  )
}
