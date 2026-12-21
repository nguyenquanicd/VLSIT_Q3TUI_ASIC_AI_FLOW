import { commonKeymap as keys } from '@tui/lib/keymap'

export const projectFocus = {
  end: { path: ['End Session'], hints: [keys.focus, keys.select, keys.close] },
  connection: {
    path: ['Project connection'],
    hints: [keys.focus, keys.select, keys.quit],
  },
} as const
