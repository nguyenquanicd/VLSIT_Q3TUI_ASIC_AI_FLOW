import { useRenderer } from '@opentui/react'
import { useState } from 'react'
import { useShortcuts } from '@tui/hooks/use-shortcut'
import { useFocusScope } from '@tui/lib/ui/focus/focus-scope'
import { shellKeymap } from '../lib/keymap'
import { type ShellDialog, useAssistantVisibility } from '../lib/navigation'

export function useShellShortcuts(openFlow: () => void, openCost: () => void) {
  const renderer = useRenderer()
  const scope = useFocusScope()
  const [menu, setMenu] = useState('')
  const [dialog, setDialog] = useState<ShellDialog>(null)
  const assistant = useAssistantVisibility()
  const about = () => {
    setMenu('')
    setDialog('about')
  }
  const palette = () => {
    setMenu('')
    setDialog('palette')
  }
  const showAssistant = () => {
    setMenu('')
    assistant.setVisible(true)
  }
  const focusMenu = () => {
    setMenu('')
    scope?.move(1, renderer.root)
  }
  useShortcuts(
    [
      { shortcut: shellKeymap.about, run: about },
      { shortcut: shellKeymap.palette, run: palette },
      {
        shortcut: shellKeymap.flow,
        run: () => {
          setMenu('')
          openFlow()
        },
      },
      { shortcut: shellKeymap.assistant, run: showAssistant },
      {
        shortcut: shellKeymap.cost,
        run: () => {
          setMenu('')
          openCost()
        },
      },
      { shortcut: shellKeymap.menu, run: focusMenu },
    ],
    () => !dialog,
  )
  return {
    menu,
    setMenu,
    dialog,
    close: () => setDialog(null),
    about,
    palette,
    showAssistant,
    quit: () => renderer.destroy(),
  }
}
