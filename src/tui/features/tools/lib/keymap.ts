import { treeNavigation } from '@tui/lib/keymap'
export const callKeys = {
  ...treeNavigation,
  inspect: { key: 'Enter', label: 'Inspect' },
} as const
