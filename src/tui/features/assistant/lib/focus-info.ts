import { commonKeymap } from '@tui/lib/keymap'
import { assistantKeymap } from './keymap'
export const assistantFocus = {
  recovery: (action: string) => ({
    path: ['SidePanel', 'Assistant', action],
    hints: [commonKeymap.focus, assistantKeymap.activate],
  }),
  model: { path: ['Assistant', 'Model'], hints: assistantKeymap.picker },
  history: { path: ['Assistant', 'History'], hints: assistantKeymap.picker },
  diff: {
    path: ['Assistant', 'View diff'],
    hints: [commonKeymap.focus, commonKeymap.close],
  },
  confirmation: {
    path: ['Assistant', 'Confirm action'],
    hints: [commonKeymap.focus, assistantKeymap.activate, commonKeymap.close],
  },
  prompt: (home: boolean, running = false) => ({
    path: home ? ['Home', 'Assistant'] : ['SidePanel', 'Assistant', 'Prompt'],
    hints: running
      ? [assistantKeymap.steer, assistantKeymap.queue, assistantKeymap.newline]
      : [assistantKeymap.send, assistantKeymap.newline],
  }),
}
