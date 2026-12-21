import { isDeepStrictEqual } from 'node:util'
import { useTerminalDimensions } from '@opentui/react'
import { useEffect, useRef } from 'react'
import { useSearchParams } from 'tcn-router/navigation'
import { Button } from '@tui/components/ui/button'
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from '@tui/components/ui/resizable'
import { Separator } from '@tui/components/ui/separator'
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@tui/components/ui/tabs'
import { AssistantPanel } from '@tui/features/assistant/components/assistant-panel'
import { ProblemList } from '@tui/features/problems/components/problem-list'
import { useProblemDestination } from '@tui/features/problems/lib/destination'
import { useProject } from '@tui/features/project/lib/client'
import { usePanels } from '@tui/features/shell/hooks/use-panels'
import { DefinitionDetails } from '@tui/features/workflow/components/definition-details'
import {
  DefinitionEditor,
  type EditorHandle,
} from '@tui/features/workflow/components/definition-editor'
import { DefinitionExplorer } from '@tui/features/workflow/components/definition-explorer'
import { FlowDependencies } from '@tui/features/workflow/components/flow-dependencies'
import { useDefinitions } from '@tui/features/workflow/hooks/use-definitions'
import { editorDrafts } from '@tui/features/workflow/utils/editor-drafts'
import { cod } from '@tui/lib/ui/nerd-fonts/sets/cod'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import type { Problem } from '../../../api/problems'

export default function FlowManagerPage() {
  return <FlowManager key={useSearchParams().get('problem')} />
}

function FlowManager() {
  const panels = usePanels()
  const { managerTab, managerBottom, managerSplit } = panels
  const destination = useProblemDestination()
  const requested = destination?.kind === 'definition' ? destination : undefined
  const browser = useDefinitions(requested?.definition)
  const { document: doc, preview, previewError, target, selectTarget } = browser
  const client = useProject()
  const draft =
    doc && !browser.observer ? editorDrafts(client).get(doc.path) : undefined
  const data = preview?.resolved
  const flow = data && 'stages' in data ? data : undefined
  const node = target?.node
  const edge = target?.edge
  const fields =
    node && 'fields' in node
      ? edge
        ? {
            Type: edge.reason === 'Sequence' ? 'Dependency' : 'Transition',
            Name: `${edge.from} \u2192 ${edge.to}`,
            From: edge.from,
            To: edge.to,
            Reason: edge.reason,
          }
        : {
            Type: doc?.key.kind === 'stage' ? 'Step' : 'Task',
            Name: node.id,
            ...node.fields,
          }
      : undefined
  const theme = useTheme()
  const { width } = useTerminalDimensions()
  const source = useRef<EditorHandle>(null)
  const jumped = useRef(false)
  useEffect(() => {
    if (
      !requested ||
      jumped.current ||
      !doc ||
      !isDeepStrictEqual(doc.key, requested.definition) ||
      !source.current
    )
      return
    jumped.current = true
    if (requested.revision === doc.revision) {
      source.current.jump(requested.location?.line, requested.location?.column)
    }
  }, [doc, requested])
  const diagnostics: Problem[] = doc
    ? browser.diagnostics.map((d, i) => ({
        ...d,
        id: `draft:${doc.path}:${i}`,
        scope: {},
        target: { kind: 'definition', definition: doc.key },
        affected: `${doc.key.id}/${doc.key.kind.toUpperCase()}.md${d.location?.line ? `:${d.location.line}` : ''}`,
      }))
    : []
  const message =
    browser.error ||
    (browser.loading || browser.selected
      ? 'Loading...'
      : 'Select a definition.')
  return (
    <ResizablePanelGroup
      height="100%"
      layout={managerTab ? panels.side : [100]}
      onLayoutChange={panels.setSide}
    >
      {managerTab && (
        <ResizablePanel
          id="SidePanel"
          minSize={Math.min(45, Math.max(18, 2300 / width))}
          maxSize={60}
        >
          <box paddingX={1} height="100%">
            <Tabs
              value={managerTab}
              onValueChange={(value) =>
                panels.setManagerTab(
                  value === 'Assistant' ? 'Assistant' : 'Explorer',
                )
              }
            >
              <box
                flexDirection="row"
                height={1}
                flexShrink={0}
                justifyContent="space-between"
              >
                <TabsList>
                  <TabsTrigger value="Explorer" />
                  <TabsTrigger value="Assistant" />
                </TabsList>
                <Button
                  variant="ghost"
                  icon={cod.close}
                  label="Close SidePanel"
                  onPress={() => panels.setManagerTab(null)}
                />
              </box>
              <TabsContent value="Explorer">
                <DefinitionExplorer
                  openSource={() => source.current?.focus()}
                  browser={browser}
                />
              </TabsContent>
              <TabsContent value="Assistant">
                <AssistantPanel
                  promptRef={panels.prompt}
                  context={{
                    workbench: 'flow_manager',
                    definition: doc?.key,
                    nodeId: node?.id,
                    draft: draft
                      ? { key: draft.key, content: draft.content }
                      : undefined,
                  }}
                />
              </TabsContent>
            </Tabs>
          </box>
        </ResizablePanel>
      )}
      {managerTab && (
        <ResizableHandle
          withHandle
          focusRing={false}
          label="Resize SidePanel"
        />
      )}
      <ResizablePanel minSize={35}>
        <ResizablePanelGroup
          height="100%"
          orientation="vertical"
          layout={managerBottom ? panels.bottom : [100]}
          onLayoutChange={panels.setBottom}
        >
          <ResizablePanel id="MainPanel" minSize={35}>
            <box paddingX={1} height="100%">
              <ResizablePanelGroup
                height="100%"
                layout={managerSplit}
                onLayoutChange={panels.setManagerSplit}
              >
                <ResizablePanel minSize={20}>
                  <box height="100%" paddingRight={1} overflow="hidden">
                    {!doc ? (
                      <text>{message}</text>
                    ) : previewError ? (
                      <text fg={theme.destructive}>{previewError}</text>
                    ) : !preview ? (
                      <text>Loading...</text>
                    ) : !data ? (
                      <text
                        fg={theme.destructive}
                      >{`Invalid\n${preview.diagnostics.map((d) => d.message).join('\n')}`}</text>
                    ) : (
                      <FlowDependencies
                        key={doc.path}
                        data={data}
                        current={target}
                        select={selectTarget}
                        open={() => panels.setManagerBottom('Details')}
                      />
                    )}
                  </box>
                </ResizablePanel>
                <ResizableHandle
                  withHandle
                  focusRing={false}
                  label="Resize Editor"
                />
                <ResizablePanel minSize={20}>
                  <box paddingLeft={1} height="100%">
                    {doc ? (
                      <DefinitionEditor
                        key={doc.path}
                        browser={browser}
                        showProblems={() => panels.setManagerBottom('Problems')}
                        ref={source}
                        doc={doc}
                        readOnly={browser.readOnly}
                      />
                    ) : (
                      <>
                        <text>Editor</text>
                        <Separator />
                        <text>{message}</text>
                      </>
                    )}
                  </box>
                </ResizablePanel>
              </ResizablePanelGroup>
            </box>
          </ResizablePanel>
          {managerBottom && (
            <ResizableHandle
              withHandle
              focusRing={false}
              label="Resize BottomPanel"
            />
          )}
          {managerBottom && (
            <ResizablePanel id="BottomPanel" minSize={15}>
              <box paddingX={1} height="100%">
                <Tabs
                  value={managerBottom}
                  onValueChange={(value) =>
                    panels.setManagerBottom(
                      value === 'Problems' ? 'Problems' : 'Details',
                    )
                  }
                >
                  <box
                    flexDirection="row"
                    height={1}
                    flexShrink={0}
                    justifyContent="space-between"
                  >
                    <TabsList>
                      <TabsTrigger value="Details" />
                      <TabsTrigger value="Problems" />
                    </TabsList>
                    <Button
                      variant="ghost"
                      icon={cod.close}
                      label="Close BottomPanel"
                      onPress={() => panels.setManagerBottom(null)}
                    />
                  </box>
                  <TabsContent value="Details">
                    {doc ? (
                      <DefinitionDetails
                        key={JSON.stringify([doc.path, node?.id, edge, fields])}
                        doc={doc}
                        flow={flow}
                        stageFile={browser.stageFile}
                        fields={fields}
                        node={node && 'definition' in node ? node : undefined}
                        edges={
                          !fields && edge
                            ? flow?.dependencies.filter(
                                (item) =>
                                  item.from === edge.from &&
                                  item.to === edge.to,
                              )
                            : undefined
                        }
                      />
                    ) : (
                      <text>{message}</text>
                    )}
                  </TabsContent>
                  <TabsContent value="Problems">
                    <box height="100%" minHeight={0}>
                      <ProblemList
                        {...panels.problems}
                        items={[...diagnostics, ...panels.problems.items]}
                        onOpen={(item) => {
                          if (!diagnostics.includes(item)) return false
                          source.current?.jump(
                            item.location?.line,
                            item.location?.column,
                          )
                          return true
                        }}
                      />
                    </box>
                  </TabsContent>
                </Tabs>
              </box>
            </ResizablePanel>
          )}
        </ResizablePanelGroup>
      </ResizablePanel>
    </ResizablePanelGroup>
  )
}
