import { commonKeymap as keys, treeNavigation as tree } from '@tui/lib/keymap'
import {
  diagramKeys,
  editorAccept,
  editorComplete,
  editorIndent,
  editorSave,
  editorWrap,
} from './keymap'
export const workflowFocus = {
  sites: (name: string) => ({
    path: ['Flow Manager', name],
    hints: [keys.focus, keys.select, keys.close],
  }),
  actions: {
    path: ['Flow Manager', 'Definition actions'],
    hints: [keys.navigate, keys.select, keys.close],
  },
  author: {
    path: ['Flow Manager', 'Definition'],
    hints: [keys.focus, keys.select, keys.close],
  },
  completion: {
    path: ['Flow Manager', 'Definition source', 'Completion'],
    hints: [keys.navigate, editorAccept, keys.close],
  },
  editor: (readOnly: boolean, wrapAvailable: boolean) => ({
    path: ['Flow Manager', 'Definition source'],
    hints: [
      ...(readOnly ? [keys.focus] : [editorSave]),
      ...(wrapAvailable ? [editorWrap] : []),
      ...(readOnly ? [] : [editorComplete, editorIndent]),
    ],
  }),
  wrapToggle: {
    path: ['Flow Manager', 'Definition source', 'Wrap'],
    hints: [keys.select, keys.focus],
  },
  filesTrigger: {
    path: ['Flow Manager', 'Definition source', 'Files'],
    hints: [keys.select, keys.focus],
  },
  files: {
    path: ['Flow Manager', 'Files'],
    hints: [keys.focus, keys.select, keys.close],
  },
  companion: (canSave: boolean, wrapAvailable: boolean) => ({
    path: ['Flow Manager', 'Files', 'File editor'],
    hints: [
      ...(canSave ? [editorSave] : []),
      ...(wrapAvailable ? [editorWrap] : []),
      keys.focus,
      keys.close,
    ],
  }),
  confirmCompanion: (action: string) => ({
    path: ['Flow Manager', 'Files', action],
    hints: [keys.focus, keys.select, keys.close],
  }),
  definitionType: {
    path: ['SidePanel', 'Explorer', 'Definition type'],
    hints: [keys.navigate, keys.select, keys.close],
  },
  details: (branch: boolean) => ({
    path: ['BottomPanel', 'Details'],
    hints: branch
      ? [tree.navigate, tree.expand, tree.toggle]
      : [tree.navigate, keys.focus],
  }),
  diagram: (title: string, expanded = false) => ({
    path: ['Flow Manager', title],
    hints: [
      diagramKeys.vertical,
      diagramKeys.move,
      ...(title === 'Dependencies' ? [diagramKeys.stage] : []),
      diagramKeys.edge,
      expanded ? keys.close : diagramKeys.details,
    ],
  }),
  explorer: (leaf: boolean) => ({
    path: ['SidePanel', 'Explorer'],
    hints: [tree.navigate, tree.expand, leaf ? keys.open : tree.toggle],
  }),
  selector: { path: ['Titlebar', 'Flow'], hints: [keys.close] },
} as const
