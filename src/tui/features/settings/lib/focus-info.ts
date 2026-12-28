import { commonKeymap, treeNavigation } from '@tui/lib/keymap'
export const modelPickerFocus = {
  path: ['Settings', 'Default model'],
  hints: [commonKeymap.navigate, commonKeymap.select, commonKeymap.close],
}

export const branchPolicyFocus = {
  path: ['Settings', 'Branch return policy'],
  hints: [commonKeymap.navigate, commonKeymap.select, commonKeymap.close],
}

export const deleteToolFocus = {
  path: ['Settings', 'Delete tool'],
  hints: [commonKeymap.focus, commonKeymap.close],
}

export const deleteConnectionFocus = {
  path: ['Settings', 'Delete connection'],
  hints: [commonKeymap.focus, commonKeymap.close],
}

export const signInPickerFocus = {
  path: ['Settings', 'Sign-in method'],
  hints: [commonKeymap.navigate, commonKeymap.focus, commonKeymap.close],
}

export function permissionRuleFocus(pattern: string) {
  return {
    path: ['Settings', `Remove rule ${pattern}`],
    hints: [commonKeymap.focus, { key: 'Enter', label: 'Remove' }],
  }
}

export function settingsTreeFocus(label: string, leaf: boolean) {
  return {
    path: ['SidePanel', 'Settings', label],
    hints: [
      treeNavigation.navigate,
      treeNavigation.expand,
      leaf ? commonKeymap.open : treeNavigation.toggle,
    ],
  }
}
