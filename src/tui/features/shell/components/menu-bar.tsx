import { useMemo, useState } from 'react'
import { usePathname, useRouter } from 'tcn-router/navigation'
import {
  Menubar,
  MenubarCheckboxItem,
  MenubarContent,
  MenubarItem,
  MenubarMenu,
  MenubarRadioGroup,
  MenubarRadioItem,
  MenubarSeparator,
  MenubarTrigger,
} from '@tui/components/ui/menubar'
import { useExecutionCommands } from '@tui/features/execution/hooks/use-execution-controls'
import { ProjectLaunchDialog } from '@tui/features/project/components/project-launch-dialog'
import { useEndSession } from '@tui/features/project/components/session'
import {
  type ProjectAction,
  useProjectSwitch,
} from '@tui/features/project/lib/project-switch'
import { useCheckToolsLaunch } from '@tui/features/tools/components/check-tools-dialog'
import { useOverlayFocus } from '@tui/hooks/use-focus-info'
import { useEditActions } from '../hooks/use-edit-actions'
import { usePanels } from '../hooks/use-panels'
import { useShellShortcuts } from '../hooks/use-shell-shortcuts'
import { shellFocus } from '../lib/focus-info'
import { shellKeymap } from '../lib/keymap'
import { useAssistantVisibility, workbenches } from '../lib/navigation'
import { AboutDialog } from './about-dialog'
import { CommandPalette } from './command-palette'
import { MenuCommand } from './menu-command'

export function MenuBar({
  openFlow,
  openCost,
}: {
  openFlow: () => void
  openCost: () => void
}) {
  const switcher = useProjectSwitch()
  const [projectAction, setProjectAction] = useState<ProjectAction>()
  const { menu, setMenu, dialog, close, about, palette, showAssistant, quit } =
    useShellShortcuts(openFlow, openCost)
  const commands = useExecutionCommands()
  const { launch: checkTools } = useCheckToolsLaunch()
  const session = useEndSession()
  const router = useRouter()
  const path = usePathname()
  const assistant = useAssistantVisibility()
  const panels = usePanels()
  const menuFocus = useMemo(
    () =>
      menu
        ? shellFocus.menu(menu.charAt(0).toUpperCase() + menu.slice(1))
        : null,
    [menu],
  )
  useOverlayFocus(menuFocus)
  useOverlayFocus(dialog ? shellFocus[dialog] : null)
  const edit = useEditActions(menu === 'edit')
  const settings = () => router.push('/settings')
  const toggleAssistant = assistant.visible
    ? () => assistant.setVisible(false)
    : showAssistant

  return (
    <>
      <box id="shell-menu" flexShrink={0}>
        <Menubar value={menu} onValueChange={setMenu}>
          <MenubarMenu value="file">
            <MenubarTrigger>File</MenubarTrigger>
            <MenubarContent width={24}>
              <MenubarItem
                disabled={!switcher}
                onSelect={() => setProjectAction('new')}
              >
                New Project…
              </MenubarItem>
              <MenubarItem
                disabled={!switcher}
                onSelect={() => setProjectAction('open')}
              >
                Open Project…
              </MenubarItem>
              {session.end && (
                <MenubarItem onSelect={session.end}>End Session</MenubarItem>
              )}
              <MenubarSeparator />
              <MenuCommand
                label="Quit"
                shortcut={shellKeymap.quit}
                onSelect={quit}
              />
            </MenubarContent>
          </MenubarMenu>
          <MenubarMenu value="edit">
            <MenubarTrigger>Edit</MenubarTrigger>
            <MenubarContent width={20}>
              {(['Undo', 'Redo', 'Cut', 'Copy', 'Paste'] as const).map(
                (label) => (
                  <MenubarItem
                    key={label}
                    disabled={!edit[label]}
                    onSelect={edit[label]}
                  >
                    {label}
                  </MenubarItem>
                ),
              )}
              <MenubarSeparator />
              <MenubarItem onSelect={settings}>Settings</MenubarItem>
            </MenubarContent>
          </MenubarMenu>
          <MenubarMenu value="view">
            <MenubarTrigger>View</MenubarTrigger>
            <MenubarContent width={25}>
              <MenubarRadioGroup value={path}>
                {workbenches.map(({ path, label }) => (
                  <MenubarRadioItem
                    key={path}
                    value={path}
                    onSelect={() => router.push(path)}
                  >
                    {label}
                  </MenubarRadioItem>
                ))}
              </MenubarRadioGroup>
              <MenubarSeparator />
              {path === '/execution' && (
                <MenubarCheckboxItem
                  checked={panels.sideTab === 'Flow Tree'}
                  onCheckedChange={(open) =>
                    panels.setSideTab(open ? 'Flow Tree' : null)
                  }
                >
                  Flow Tree
                </MenubarCheckboxItem>
              )}
              {path === '/flow-manager' ? (
                <>
                  <MenubarCheckboxItem
                    checked={panels.managerTab === 'Explorer'}
                    onCheckedChange={panels.setExplorerOpen}
                  >
                    Explorer
                  </MenubarCheckboxItem>
                  <MenubarCheckboxItem
                    checked={assistant.visible}
                    onCheckedChange={assistant.setVisible}
                  >
                    Assistant
                  </MenubarCheckboxItem>
                  {(['Details', 'Problems'] as const).map((tab) => (
                    <MenubarCheckboxItem
                      key={tab}
                      checked={panels.managerBottom === tab}
                      onCheckedChange={(open) =>
                        panels.setManagerBottom(open ? tab : null)
                      }
                    >
                      {tab}
                    </MenubarCheckboxItem>
                  ))}
                </>
              ) : path === '/' ? (
                <MenubarItem onSelect={showAssistant}>
                  Focus Assistant
                </MenubarItem>
              ) : (
                <MenubarCheckboxItem
                  checked={assistant.visible}
                  onCheckedChange={assistant.setVisible}
                >
                  Assistant
                </MenubarCheckboxItem>
              )}
              {path === '/execution' &&
                (['Activities', 'Problems'] as const).map((tab) => (
                  <MenubarCheckboxItem
                    key={tab}
                    checked={panels.bottomTab === tab}
                    onCheckedChange={(open) =>
                      panels.setBottomTab(open ? tab : null)
                    }
                  >
                    {tab}
                  </MenubarCheckboxItem>
                ))}
            </MenubarContent>
          </MenubarMenu>
          <MenubarMenu value="help">
            <MenubarTrigger>Help</MenubarTrigger>
            <MenubarContent width={32}>
              <MenuCommand
                label="Command Palette"
                shortcut={shellKeymap.palette}
                onSelect={palette}
              />
              <MenuCommand
                label="About"
                shortcut={shellKeymap.about}
                onSelect={about}
              />
            </MenubarContent>
          </MenubarMenu>
        </Menubar>
      </box>
      {projectAction && (
        <ProjectLaunchDialog
          action={projectAction}
          onClose={() => setProjectAction(undefined)}
        />
      )}
      {dialog === 'about' && <AboutDialog onClose={close} />}
      {session.dialog}
      {dialog === 'palette' && (
        <CommandPalette
          onClose={close}
          commands={[
            { label: 'Home', run: () => router.push('/') },
            ...commands,
            ...(checkTools ? [{ label: 'Check tools', run: checkTools }] : []),
            ...(session.end
              ? [{ label: 'End Session', run: session.end }]
              : []),
            ...workbenches.map(({ path, label }) => ({
              label,
              run: () => router.push(path),
            })),
            { label: 'Settings', run: settings },
            {
              label:
                path === '/'
                  ? 'Focus Assistant'
                  : assistant.visible
                    ? 'Hide Assistant'
                    : 'Show Assistant',
              shortcut: assistant.visible ? undefined : shellKeymap.assistant,
              run: toggleAssistant,
            },
            { label: 'About', shortcut: shellKeymap.about, run: about },
            { label: 'Quit', shortcut: shellKeymap.quit, run: quit },
          ]}
        />
      )}
    </>
  )
}
