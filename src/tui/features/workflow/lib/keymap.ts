import type { Shortcut } from '@tui/lib/keymap'
export const editorIndent = {
  key: 'Tab',
  label: 'Indent',
} as const satisfies Shortcut
export const editorAccept = {
  ...editorIndent,
  label: 'Accept',
} as const satisfies Shortcut
export const editorComplete = {
  key: 'Ctrl+Space',
  label: 'Complete',
} as const satisfies Shortcut
export const editorSave = {
  key: 'Ctrl+S',
  label: 'Save',
} as const satisfies Shortcut
export const editorWrap = {
  key: 'Alt+W',
  label: 'Wrap',
} as const satisfies Shortcut
export const diagramKeys = {
  up: { key: 'Up', label: 'Up' },
  down: { key: 'Down', label: 'Down' },
  left: { key: 'Left', label: 'Left' },
  right: { key: 'Right', label: 'Right' },
  move: { key: '\u2190\u2192', label: 'Move' },
  vertical: { key: '\u2191\u2193', label: 'Move' },
  stage: { key: 'S', label: 'Stage' },
  edge: { key: 'E', label: 'Edge' },
  details: { key: 'Enter', label: 'Details' },
} as const satisfies Record<string, Shortcut>
