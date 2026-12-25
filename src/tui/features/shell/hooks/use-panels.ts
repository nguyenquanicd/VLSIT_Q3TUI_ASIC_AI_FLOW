import { useRef, useState } from 'react'
import { usePendingPermission } from '@tui/features/assistant/hooks/use-pending-permission'
import { useProblems } from '@tui/features/problems/hooks/use-problems'
import { createStrictContext } from '@tui/lib/ui/create-context'
import type { FocusableHandle } from '@tui/lib/ui/focus/use-focusable'
import type { ProjectClient } from '../../../../api/client'

export function usePanelState(client: ProjectClient) {
  const [statusTipOpen, setStatusTipOpen] = useState(false)
  const [bottomOpen, setBottomOpen] = useState(false)
  const [bottom, setBottom] = useState([70, 30])
  const [side, setSide] = useState([30, 70])
  const [managerTab, setManagerTab] = useState<'Explorer' | 'Assistant' | null>(
    'Explorer',
  )
  const setExplorerOpen = (open: boolean) =>
    setManagerTab(open ? 'Explorer' : null)
  const [managerBottom, setManagerBottom] = useState<
    'Details' | 'Problems' | null
  >('Details')
  const [managerSplit, setManagerSplit] = useState([50, 50])
  const [chatTab, setChatTab] = useState<'Tickets' | 'Assistant'>('Tickets')
  const [taskAssistant, setTaskAssistant] = useState(false)
  const [settingsAssistant, setSettingsAssistant] = useState(false)
  const [sideTab, setSideTab] = useState<'Flow Tree' | 'Assistant' | null>(
    'Flow Tree',
  )
  const [bottomTab, setBottomTab] = useState<'Activities' | 'Problems' | null>(
    'Activities',
  )
  const setAssistantOpen = (open: boolean) =>
    setSideTab(open ? 'Assistant' : null)
  const prompt = useRef<FocusableHandle>(null)
  const problems = useProblems(client)
  const permission = usePendingPermission(client)
  return {
    permission,
    managerTab,
    setManagerTab,
    setExplorerOpen,
    managerBottom,
    setManagerBottom,
    managerSplit,
    setManagerSplit,
    statusTipOpen,
    setStatusTipOpen,
    bottomOpen,
    setBottomOpen,
    bottom,
    setBottom,
    side,
    setSide,
    chatTab,
    setChatTab,
    taskAssistant,
    setTaskAssistant,
    settingsAssistant,
    setSettingsAssistant,
    sideTab,
    setSideTab,
    bottomTab,
    setBottomTab,
    setAssistantOpen,
    prompt,
    problems,
  }
}
export const [PanelProvider, usePanels] =
  createStrictContext<ReturnType<typeof usePanelState>>('Panels')
