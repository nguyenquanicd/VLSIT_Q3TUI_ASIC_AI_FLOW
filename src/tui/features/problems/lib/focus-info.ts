import { commonKeymap as keys } from '@tui/lib/keymap'

export const problemKeys = {
  up: { key: 'Up', label: 'Previous' },
  down: { key: 'Down', label: 'Next' },
  first: { key: 'Home', label: 'First' },
  last: { key: 'End', label: 'Last' },
}
export const problemFocus = {
  list: {
    path: ['BottomPanel', 'Problems'],
    hints: [keys.navigate, keys.open],
  },
  detail: {
    path: ['BottomPanel', 'Problems', 'Details'],
    hints: [keys.focus, keys.close],
  },
} as const
