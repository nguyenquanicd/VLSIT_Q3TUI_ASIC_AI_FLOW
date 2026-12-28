import { useTerminalDimensions } from '@opentui/react'
import { useRef } from 'react'
import { Button } from '@tui/components/ui/button'
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from '@tui/components/ui/resizable'
import {
  ScrollArea,
  type ScrollAreaHandle,
} from '@tui/components/ui/scroll-area'
import { Separator } from '@tui/components/ui/separator'
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@tui/components/ui/tabs'
import { AssistantPanel } from '@tui/features/assistant/components/assistant-panel'
import { AssistantTab } from '@tui/features/assistant/components/assistant-tab'
import { useProblemDestination } from '@tui/features/problems/lib/destination'
import { BranchPolicy } from '@tui/features/settings/components/branch-policy'
import { Connections } from '@tui/features/settings/components/connections'
import { Permissions } from '@tui/features/settings/components/permissions'
import { SettingField } from '@tui/features/settings/components/setting-field'
import { SettingsTree } from '@tui/features/settings/components/settings-tree'
import { Tools } from '@tui/features/settings/components/tools'
import { useSettings } from '@tui/features/settings/hooks/use-settings'
import {
  groupOf,
  key,
  layers,
  limits,
} from '@tui/features/settings/utils/fields'
import { usePanels } from '@tui/features/shell/hooks/use-panels'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
export default function SettingsPage() {
  const destination = useProblemDestination()
  const s = useSettings(
    destination?.kind === 'setting' ? destination : undefined,
  )
  const panels = usePanels()
  const theme = useTheme()
  const { width } = useTerminalDimensions()
  const main = useRef<ScrollAreaHandle>(null)
  const item =
    s.group === 'Tools'
      ? s.tool
      : s.group === 'Connections'
        ? s.connection
        : undefined
  const heading = [layers[s.layer], s.group, item === '' ? 'New' : item]
    .filter(Boolean)
    .join(' / ')
  const setting = [
    s.group === 'Connections'
      ? 'llm.connections'
      : s.group === 'Models'
        ? 'llm.model'
        : s.group === 'Assistant'
          ? 'assistant.permissions'
          : s.group.toLowerCase(),
    item,
  ]
    .filter(Boolean)
    .join('.')
  const owner = s.group === 'Execution' ? 'execution' : 'assistant'
  return (
    <ResizablePanelGroup
      height="100%"
      layout={panels.side}
      onLayoutChange={panels.setSide}
    >
      <ResizablePanel
        id="SidePanel"
        minSize={Math.min(40, 2400 / width)}
        maxSize={50}
      >
        <box paddingX={1} height="100%">
          <Tabs
            value={panels.settingsAssistant ? 'Assistant' : 'Settings'}
            onValueChange={(tab) =>
              panels.setSettingsAssistant(tab === 'Assistant')
            }
          >
            <box height={1} flexShrink={0}>
              <TabsList>
                <TabsTrigger value="Settings" />
                <AssistantTab />
              </TabsList>
            </box>
            <TabsContent value="Settings">
              <SettingsTree state={s} open={() => main.current?.focus()} />
            </TabsContent>
            <TabsContent value="Assistant">
              <AssistantPanel
                promptRef={panels.prompt}
                context={{ workbench: 'settings', layer: s.layer, setting }}
              />
            </TabsContent>
          </Tabs>
        </box>
      </ResizablePanel>
      <ResizableHandle withHandle focusRing={false} label="Resize SidePanel" />
      <ResizablePanel id="MainPanel" minSize={50}>
        <box paddingX={1} height="100%">
          <text truncate wrapMode="none" flexShrink={0}>
            {heading}
          </text>
          <Separator />
          <ScrollArea
            ref={main}
            key={heading}
            label={s.group}
            flexGrow={1}
            flexBasis={0}
            focusRing={false}
          >
            <box gap={1} paddingRight={1}>
              {!s.view ? (
                <text>Loading settings...</text>
              ) : s.group === 'Execution' || s.group === 'Tickets' ? (
                limits
                  .filter(([path]) => groupOf(path) === s.group)
                  .map(([path, label, description]) => (
                    <SettingField
                      state={s}
                      key={key(path)}
                      path={path}
                      label={label}
                      description={description}
                    />
                  ))
              ) : s.group === 'Assistant' ? (
                s.layer === 'project' ? (
                  <text>Set permissions in User or This session.</text>
                ) : (
                  <Permissions state={s} />
                )
              ) : s.group === 'Tools' ? (
                <Tools state={s} />
              ) : s.group === 'Connections' ? (
                <Connections state={s} />
              ) : (
                <SettingField
                  state={s}
                  path={['llm', 'model']}
                  label="Default model"
                  description="Enter connection/model or browse available models."
                />
              )}
              {s.view && s.group === 'Execution' && <BranchPolicy state={s} />}
              {(s.group === 'Execution' || s.group === 'Models') && (
                <box gap={1}>
                  <box>
                    <text>
                      {owner === 'execution'
                        ? 'Execution budget'
                        : 'Assistant budget'}
                    </text>
                    <text fg={theme.mutedForeground}>
                      {owner === 'execution'
                        ? 'Limit model spending per execution.'
                        : 'Limit Assistant spending in this session.'}
                    </text>
                  </box>
                  <box flexDirection={width >= 105 ? 'row' : 'column'} gap={1}>
                    {(['amount', 'currency'] as const).map((k) => (
                      <box
                        key={k}
                        flexGrow={1}
                        flexBasis={width >= 105 ? 0 : 'auto'}
                      >
                        <SettingField
                          state={s}
                          path={[owner, 'llm_budget', k]}
                          label={
                            k === 'amount' ? 'Amount' : 'Currency (e.g. USD)'
                          }
                        />
                      </box>
                    ))}
                  </box>
                </box>
              )}
            </box>
          </ScrollArea>
          {(s.group !== 'Connections' ||
            s.observer ||
            s.conflict ||
            s.notice ||
            !s.view) && <Separator />}
          {s.conflict ? (
            <text fg={theme.destructive}>
              Settings changed. Reload discards all drafts.
            </text>
          ) : s.notice ? (
            <text>{s.notice}</text>
          ) : null}
          <box
            flexDirection="row"
            gap={1}
            justifyContent="flex-end"
            flexShrink={0}
          >
            {s.observer ? (
              <text>Read-only</text>
            ) : s.group === 'Connections' && s.view && !s.conflict ? null : (
              <>
                <Button
                  variant="ghost"
                  disabled={
                    s.busy || (!s.conflict && !!s.view && !s.drafts.length)
                  }
                  onPress={s.discard}
                >
                  {s.conflict ? 'Reload all' : !s.view ? 'Retry' : 'Discard'}
                </Button>
                {s.group !== 'Connections' && (
                  <Button
                    disabled={s.disabled || !s.drafts.length || !s.view}
                    onPress={() => void s.apply()}
                  >
                    Apply
                  </Button>
                )}
              </>
            )}
          </box>
        </box>
      </ResizablePanel>
    </ResizablePanelGroup>
  )
}
