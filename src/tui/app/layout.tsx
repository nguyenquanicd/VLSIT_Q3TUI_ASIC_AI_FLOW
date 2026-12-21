import { type PropsWithChildren, useEffect, useRef, useState } from 'react'
import { useRouter } from 'tcn-router/navigation'
import { AppShell } from '@tui/features/shell/components/app-shell'
import { ThemeProvider } from '@tui/lib/ui/theme/provider'
import type { ProjectClient } from '../../api/client'

export default function RootLayout({
  children,
  project,
}: PropsWithChildren<{ project?: ProjectClient }>) {
  const router = useRef(useRouter())
  const [client, setClient] = useState(project)
  useEffect(() => {
    if (project) return
    const mode = process.env.Q3STUDIO_DEMO
    const demo =
      mode === 'review-read-only' ||
      mode === 'review-blocked' ||
      mode === 'review-error'
        ? mode
        : mode === 'flow'
          ? 'flow-tree'
          : 'empty'
    const connection = import('../../api/mock').then(({ createMockLauncher }) =>
      createMockLauncher(demo).openProject('/demo'),
    )
    let active = true
    void connection.then((project) => {
      if (!active) return
      if (demo !== 'empty') router.current.replace('/execution')
      setClient(project)
    })
    return () => {
      active = false
      void connection.then((project) => project.close())
    }
  }, [project])
  return (
    <ThemeProvider theme="dark">
      {client && <AppShell client={client}>{children}</AppShell>}
    </ThemeProvider>
  )
}
