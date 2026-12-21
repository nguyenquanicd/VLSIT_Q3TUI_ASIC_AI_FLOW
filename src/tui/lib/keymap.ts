export type Shortcut = Readonly<{ key: string; label: string }>

export const commonKeymap = {
  quit: { key: 'Ctrl+C', label: 'Quit' },
  focus: { key: 'Tab', label: 'Focus' },
  close: { key: 'Esc', label: 'Close' },
  open: { key: 'Enter', label: 'Open' },
  select: { key: 'Enter', label: 'Select' },
  navigate: { key: '↑↓', label: 'Item' },
} as const satisfies Record<string, Shortcut>

export const treeNavigation = {
  up: { key: 'Up', label: 'Previous' },
  down: { key: 'Down', label: 'Next' },
  left: { key: 'Left', label: 'Collapse' },
  right: { key: 'Right', label: 'Expand' },
  first: { key: 'Home', label: 'First' },
  last: { key: 'End', label: 'Last' },
  toggle: { key: 'Enter', label: 'Toggle' },
  navigate: { key: '↑↓', label: 'Navigate' },
  expand: { key: '←→', label: 'Collapse/Expand' },
} as const satisfies Record<string, Shortcut>
