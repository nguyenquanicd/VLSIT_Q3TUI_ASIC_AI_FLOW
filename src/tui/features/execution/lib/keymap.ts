import { type Shortcut, treeNavigation } from '@tui/lib/keymap'
export const inspectKeys = {
  read: { key: 'Enter', label: 'Read' },
  tabs: { key: '←→', label: 'Tab' },
} as const satisfies Record<string, Shortcut>
export const treeKeys = {
  ...treeNavigation,
  group: { key: 'G', label: 'Group' },
  inspect: { key: 'Enter', label: 'Inspect' },
} as const satisfies Record<string, Shortcut>
