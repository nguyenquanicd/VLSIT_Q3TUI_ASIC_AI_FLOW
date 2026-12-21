import { createStrictContext } from '@tui/lib/ui/create-context'

export const workbenches = [
  { path: '/execution', label: 'Flow execution' },
  { path: '/flow-manager', label: 'Flow Manager' },
  { path: '/group-chat', label: 'Group Chat' },
  { path: '/task-manager', label: 'Task Manager' },
] as const

export const [AssistantVisibility, useAssistantVisibility] =
  createStrictContext<{
    visible: boolean
    setVisible: (visible: boolean) => void
  }>('Assistant visibility')

export type ShellDialog = 'about' | 'palette' | null
