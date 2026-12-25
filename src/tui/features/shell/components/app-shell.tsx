import { useRenderer } from '@opentui/react'
import {
  type PropsWithChildren,
  useEffect,
  useLayoutEffect,
  useState,
} from 'react'
import { usePathname, useRouter } from 'tcn-router/navigation'
import { AssistantSubmissionScope } from '@tui/features/assistant/hooks/assistant-submission-scope'
import { DefinitionUpdateDialog } from '@tui/features/execution/components/definition-update-dialog'
import { ExecuteDialog } from '@tui/features/execution/components/execute-dialog'
import {
  ExecutionControlsProvider,
  useExecutionControls,
} from '@tui/features/execution/hooks/use-execution-controls'
import { ConnectionNotice } from '@tui/features/project/components/session'
import { useConnection } from '@tui/features/project/hooks/use-connection'
import { ProjectProvider } from '@tui/features/project/lib/client'
import {
  CheckToolsDialog,
  CheckToolsLaunch,
  useToolCheck,
} from '@tui/features/tools/components/check-tools-dialog'
import { SitesDialog } from '@tui/features/workflow/components/sites-dialog'
import { useSites } from '@tui/features/workflow/hooks/use-definitions'
import {
  type FocusInfo,
  FocusInfoProvider,
  type OverlayFocus,
} from '@tui/hooks/use-focus-info'
import { FocusScope } from '@tui/lib/ui/focus/focus-scope'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import type { ProjectClient } from '../../../../api/client'
import { PanelProvider, usePanelState } from '../hooks/use-panels'
import { controlFocus, pageFocus } from '../lib/focus-info'
import { AssistantVisibility } from '../lib/navigation'
import { StatusBar } from './status-bar'
import { TitleBar } from './title-bar'

export function AppShell({
  children,
  client: source,
}: PropsWithChildren<{ client: ProjectClient }>) {
  const { client, phase, retry } = useConnection(source)
  const [checked, setChecked] = useState<ProjectClient>()
  const startup = useSites(client, checked !== source)
  const missing = startup.sites?.some(
    (s) => s.scope === 'project' && s.status === 'missing',
  )
  useEffect(() => {
    if (startup.sites && !missing) setChecked(source)
  }, [source, missing, startup.sites])
  const theme = useTheme()
  const controls = useExecutionControls(client)
  const check = useToolCheck(client)
  const panels = usePanelState(client)
  const renderer = useRenderer()
  const pathname = usePathname()
  const router = useRouter()
  const [focus, setFocus] = useState<{ pathname: string; info: FocusInfo }>()
  const [overlays, setOverlays] = useState<readonly OverlayFocus[]>([])
  const info =
    overlays.at(-1)?.info ??
    (focus?.pathname === pathname ? focus.info : pageFocus(pathname))
  const setFocusInfo = (info: FocusInfo) => setFocus({ pathname, info })
  useLayoutEffect(() => {
    const node = renderer.currentFocusedEditor
    if (node?.id === 'assistant-prompt')
      setFocus({ pathname, info: controlFocus(node, 'Assistant', pathname) })
  }, [renderer, pathname])
  function setVisible(show: boolean) {
    if (pathname === '/flow-manager')
      panels.setManagerTab(show ? 'Assistant' : null)
    if (pathname === '/execution') panels.setAssistantOpen(show)
    if (pathname === '/group-chat')
      panels.setChatTab(show ? 'Assistant' : 'Tickets')
    if (pathname === '/task-manager') panels.setTaskAssistant(show)
    if (pathname === '/settings') panels.setSettingsAssistant(show)
    if (show) queueMicrotask(() => panels.prompt.current?.focus())
  }
  function openRequest() {
    panels.permission.requestReveal()
    if (pathname !== '/') return setVisible(true)
    // Home has no conversation; show it beside the execution workbench.
    panels.setAssistantOpen(true)
    router.push('/execution')
  }

  return (
    <ProjectProvider value={client}>
      <PanelProvider value={panels}>
        <ExecutionControlsProvider value={controls}>
          <FocusScope
            onFocusChange={(label) =>
              setFocusInfo(
                controlFocus(
                  renderer.currentFocusedRenderable,
                  label,
                  pathname,
                ),
              )
            }
          >
            <FocusInfoProvider value={{ ...info, setFocusInfo, setOverlays }}>
              <box
                width="100%"
                height="100%"
                flexDirection="column"
                backgroundColor={theme.background}
              >
                <AssistantSubmissionScope
                  client={client}
                  connected={phase === 'connected'}
                >
                  <AssistantVisibility
                    value={{
                      visible:
                        pathname === '/settings'
                          ? panels.settingsAssistant
                          : pathname === '/group-chat'
                            ? panels.chatTab === 'Assistant'
                            : pathname === '/task-manager'
                              ? panels.taskAssistant
                              : pathname === '/flow-manager'
                                ? panels.managerTab === 'Assistant'
                                : pathname === '/execution' &&
                                  panels.sideTab === 'Assistant',
                      setVisible,
                    }}
                  >
                    <CheckToolsLaunch value={check.context}>
                      <TitleBar projectPath={client.project.info.path} />
                    </CheckToolsLaunch>
                  </AssistantVisibility>
                  <box
                    flexGrow={1}
                    minHeight={0}
                    paddingY={1}
                    overflow="hidden"
                    flexDirection="row"
                  >
                    {children}
                  </box>
                </AssistantSubmissionScope>
                <StatusBar openRequest={openRequest} />
                {controls.target || controls.error ? (
                  <ExecuteDialog controls={controls} />
                ) : (
                  controls.update && (
                    <DefinitionUpdateDialog
                      update={controls.update}
                      busy={controls.busy}
                      dismiss={controls.dismissUpdate}
                      resolve={controls.resolveUpdate}
                    />
                  )
                )}
                {check.request && (
                  <CheckToolsDialog
                    request={check.request}
                    close={check.close}
                  />
                )}
                {checked !== source && missing && startup.sites && (
                  <SitesDialog
                    browser={{ ...startup, sites: startup.sites }}
                    close={() => setChecked(source)}
                  />
                )}
                <ConnectionNotice phase={phase} retry={retry} />
              </box>
            </FocusInfoProvider>
          </FocusScope>
        </ExecutionControlsProvider>
      </PanelProvider>
    </ProjectProvider>
  )
}
