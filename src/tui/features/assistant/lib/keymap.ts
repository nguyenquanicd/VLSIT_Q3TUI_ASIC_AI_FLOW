import { commonKeymap } from '@tui/lib/keymap'
export const assistantKeymap = {
  picker: [commonKeymap.navigate, commonKeymap.select, commonKeymap.close],
  activate: { key: 'Enter', label: 'Activate' },
  send: { key: 'Enter', label: 'Send' },
  steer: { key: 'Enter', label: 'Steer' },
  queue: { key: 'Ctrl+Enter', label: 'Queue' },
  newline: { key: 'Shift+Enter', label: 'New line' },
  reject: { key: 'Enter', label: 'Reject' },
} as const
