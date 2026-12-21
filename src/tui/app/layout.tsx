import type { PropsWithChildren } from 'react'
import { AppShell } from '@tui/features/shell/components/app-shell'
import { ThemeProvider } from '@tui/lib/ui/theme/provider'
import type { ProjectClient } from '../../api/client'

export default function RootLayout({
  children,
  project,
}: PropsWithChildren<{ project?: ProjectClient }>) {
  if (!project) throw Error('Open Q3 Studio through its project launcher.')
  return (
    <ThemeProvider theme="dark">
      <AppShell client={project}>{children}</AppShell>
    </ThemeProvider>
  )
}
