import type { FocusInfo } from '@tui/hooks/use-focus-info'
import { commonKeymap } from '@tui/lib/keymap'
import { inspectKeys, treeKeys as keys } from './keymap'
export const executionFocus = {
  definitionUpdate: {
    path: ['Flow execution', 'Definition update'],
    hints: [commonKeymap.focus, commonKeymap.close],
  },
  execute: {
    path: ['Flow execution', 'Execute'],
    hints: [commonKeymap.focus, commonKeymap.close],
  },
  commandError: {
    path: ['Flow execution', 'Command failed'],
    hints: [commonKeymap.close],
  },
  activities: {
    path: ['BottomPanel', 'Activities'],
    hints: [keys.navigate, keys.inspect],
  },
  inspect: (label: string, tab: boolean): FocusInfo => ({
    path: ['Step Inspect', label],
    hints: tab ? [inspectKeys.tabs, commonKeymap.focus] : [commonKeymap.focus],
  }),
  stepModel: (label: string, available: boolean): FocusInfo => ({
    path: ['Step Inspect', 'Overview', label],
    hints: available
      ? [commonKeymap.navigate, commonKeymap.select, commonKeymap.close]
      : [commonKeymap.close],
  }),
  stepWeb: (label: string, ready = true): FocusInfo => ({
    path: ['Step Inspect', 'Overview', label],
    hints: ready
      ? [commonKeymap.select, commonKeymap.focus]
      : [commonKeymap.focus],
  }),
  contents: {
    path: ['Step Inspect', 'Outputs', 'Contents'],
    hints: [keys.navigate, keys.expand, inspectKeys.read],
  },
  bulk: {
    path: ['Step Inspect', 'Outputs', 'Approve All'],
    hints: [commonKeymap.focus, commonKeymap.close],
  },
  delegatedReview: {
    path: ['Step Inspect', 'Delegated approval'],
    hints: [commonKeymap.focus, commonKeymap.close],
  },
  feedback: {
    path: ['Step Inspect', 'Feedback'],
    hints: [commonKeymap.focus, commonKeymap.close],
  },
  mermaid: {
    path: ['Step Inspect', 'Outputs', 'Mermaid'],
    hints: [commonKeymap.close],
  },
  diagram: {
    path: ['Step Inspect', 'Outputs', 'Waveform'],
    hints: [commonKeymap.close],
  },
  call: {
    path: ['Step Inspect', 'Log', 'Call'],
    hints: [commonKeymap.navigate, commonKeymap.select, commonKeymap.close],
  },
  output: {
    path: ['Step Inspect', 'Outputs', 'Output'],
    hints: [commonKeymap.navigate, commonKeymap.select, commonKeymap.close],
  },
  group: {
    path: ['SidePanel', 'Flow Tree', 'Group by'],
    hints: [commonKeymap.navigate, commonKeymap.select, commonKeymap.close],
  },
  selector: {
    path: ['Titlebar', 'Mode'],
    hints: [commonKeymap.navigate, commonKeymap.select, commonKeymap.close],
  },
} as const
export function treeFocus(step: boolean, canGroup: boolean): FocusInfo {
  return {
    path: ['SidePanel', 'Flow Tree'],
    hints: [
      keys.navigate,
      keys.expand,
      step ? keys.inspect : keys.toggle,
      ...(canGroup ? [keys.group] : []),
    ],
  }
}
