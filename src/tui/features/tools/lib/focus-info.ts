import type { FocusInfo } from '@tui/hooks/use-focus-info'
import { commonKeymap } from '@tui/lib/keymap'
import { callKeys } from './keymap'

export const checkToolsFocus: FocusInfo = {
  path: ['Flow', 'Check tools'],
  hints: [commonKeymap.focus, commonKeymap.close],
}

export const toolFocus = {
  calls: {
    path: ['Task Manager', 'Tool calls'],
    hints: [callKeys.navigate, callKeys.inspect, commonKeymap.focus],
  },
  interrupt: {
    path: ['Task Manager', 'Interrupt'],
    hints: [commonKeymap.focus, commonKeymap.select, commonKeymap.close],
  },
}
