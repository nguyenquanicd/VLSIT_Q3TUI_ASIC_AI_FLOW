import { commonKeymap } from '@tui/lib/keymap'
import { composerKeys, ticketKeys } from './keymap'
export const ticketFocus = {
  list: {
    path: ['Group Chat', 'Tickets'],
    hints: [ticketKeys.navigate, ticketKeys.open, commonKeymap.focus],
  },
  message: {
    path: ['Group Chat', 'Message'],
    hints: [composerKeys.send, composerKeys.newline],
  },
  reply: {
    path: ['Group Chat', 'Reply'],
    hints: [composerKeys.send, composerKeys.newline, composerKeys.cancel],
  },
  answer: {
    path: ['Group Chat', 'Answer'],
    hints: [composerKeys.answer, composerKeys.newline, composerKeys.cancel],
  },
  mentions: {
    path: ['Group Chat', 'Mention'],
    hints: [ticketKeys.navigate, composerKeys.complete, composerKeys.dismiss],
  },
  questions: {
    path: ['Group Chat', 'Add question'],
    hints: [commonKeymap.focus, commonKeymap.select, commonKeymap.close],
  },
  extend: {
    path: ['Group Chat', 'Extend attempts'],
    hints: [commonKeymap.focus, commonKeymap.select, composerKeys.wait],
  },
  verify: {
    path: ['Group Chat', 'Verify repair'],
    hints: [commonKeymap.focus, commonKeymap.select, composerKeys.wait],
  },
  resolve: {
    path: ['Group Chat', 'Resolve ticket'],
    hints: [commonKeymap.focus, commonKeymap.select, commonKeymap.close],
  },
  budget: {
    path: ['Group Chat', 'Increase Budget'],
    hints: [commonKeymap.focus, commonKeymap.select, commonKeymap.close],
  },
  repair: {
    path: ['Group Chat', 'Preview repair'],
    hints: [commonKeymap.focus, commonKeymap.select, commonKeymap.close],
  },
  create: {
    path: ['Group Chat', 'New ticket'],
    hints: [commonKeymap.focus, commonKeymap.select, commonKeymap.close],
  },
}
