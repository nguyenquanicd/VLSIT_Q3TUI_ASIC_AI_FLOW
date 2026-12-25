import type { Renderable } from '@opentui/core'
import { assistantFocus } from '@tui/features/assistant/lib/focus-info'
import { executionFocus } from '@tui/features/execution/lib/focus-info'
import type { FocusInfo } from '@tui/hooks/use-focus-info'
import { commonKeymap as keys } from '@tui/lib/keymap'
import { shellKeymap as shell } from './keymap'
import { workbenches } from './navigation'

const defaultHints = [shell.menu, shell.palette, keys.focus]
export function pageFocus(pathname: string, label?: string): FocusInfo {
  const page =
    workbenches.find((item) => item.path === pathname)?.label ??
    (pathname === '/settings' ? 'Settings' : 'Home')
  return { path: label ? [page, label] : [page], hints: defaultHints }
}

export function controlFocus(
  node: Renderable | null,
  label: string,
  pathname: string,
): FocusInfo {
  for (let parent = node; parent; parent = parent.parent) {
    switch (parent.id) {
      case 'inspect-tabs':
      case 'step-inspect':
        return executionFocus.inspect(label, parent.id === 'inspect-tabs')
      case 'assistant-rejection-message':
        return assistantFocus.rejectionMessage
      case 'assistant-prompt':
        return assistantFocus.prompt(pathname === '/')
      case 'BottomPanel':
      case 'SidePanel':
        return { path: [parent.id, label], hints: [keys.focus, shell.menu] }
      case 'shell-menu':
        return {
          path: ['Titlebar', 'Menubar', label],
          hints: [shell.switchMenu, keys.open, keys.focus],
        }
      case 'titlebar':
        return { path: ['Titlebar', label], hints: [keys.focus, shell.menu] }
      case 'statusbar':
        return { path: ['Statusbar', label], hints: [keys.focus, shell.menu] }
    }
  }
  return pageFocus(pathname, label)
}

export const shellFocus = {
  about: { path: ['About'], hints: [keys.close] },
  palette: {
    path: ['Command Palette'],
    hints: [shell.command, shell.run, keys.close],
  },
  menu: (name: string) => ({
    path: ['Titlebar', 'Menubar', name],
    hints: [keys.navigate, keys.select, keys.close],
  }),
} as const
