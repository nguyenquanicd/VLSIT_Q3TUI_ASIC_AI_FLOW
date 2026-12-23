import { commonKeymap, type Shortcut } from '@tui/lib/keymap'
export const shellKeymap = {
  quit: commonKeymap.quit,
  palette: { key: 'Ctrl+P', label: 'Commands' },
  about: { key: 'F1', label: 'About' },
  menu: { key: 'F10', label: 'Menu' },
  flow: { key: 'F6', label: 'Flow' },
  assistant: { key: 'F7', label: 'Assistant' },
  cost: { key: 'F8', label: 'Cost' },
  switchMenu: { key: '←→', label: 'Menu' },
  command: { key: '↑↓', label: 'Command' },
  run: { key: 'Enter', label: 'Run' },
} as const satisfies Record<string, Shortcut>
