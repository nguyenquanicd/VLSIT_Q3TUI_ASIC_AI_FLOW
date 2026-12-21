import { commonKeymap, treeNavigation } from '@tui/lib/keymap'
export const ticketKeys = { ...treeNavigation, open: commonKeymap.open }

export const composerKeys = {
  send: { key: 'Enter', label: 'Send' },
  answer: { key: 'Enter', label: 'Answer' },
  newline: { key: 'Shift+Enter', label: 'New line' },
  cancel: { key: 'Esc', label: 'Cancel reply' },
  dismiss: { key: 'Esc', label: 'Dismiss' },
  wait: { key: 'Esc', label: 'Leave waiting' },
  complete: { key: 'Enter', label: 'Mention' },
} as const
