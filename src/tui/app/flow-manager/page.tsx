import { isDeepStrictEqual } from 'node:util'
import { useTerminalDimensions } from '@opentui/react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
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
import { AssistantTab } from '@tui/features/assistant/components/assistant-tab'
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
import { targetId } from '@tui/features/workflow/utils/dependency-diagram'
import {
  editorDrafts,
  newDocuments,
} from '@tui/features/workflow/utils/editor-drafts'
import { cod } from '@tui/lib/ui/nerd-fonts/sets/cod'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import { type SourceLocation, siteLabel } from '../../../api/common'
import type { Problem } from '../../../api/problems'
import type { DefinitionDocument, Diagnostic } from '../../../api/workflow'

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
  const route = edge && 'kind' in edge ? edge : undefined
  const fields =
    node && 'fields' in node && !route
      ? edge && 'reason' in edge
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
  const { diagnosticBasis, diagnosticOverlays, navigation } = browser
  const activeBasis = useRef<{
    reader: typeof diagnosticBasis
    overlays: typeof diagnosticOverlays
  }>(null)
  const activation = useRef(0)
  const pendingJump = useRef<{
    file: DefinitionDocument
    content: string
    location?: SourceLocation
    navigation: number
  }>(null)
  const [jumpFailure, setJumpFailure] = useState<{
    basis: typeof diagnosticBasis
    navigation: number
    message: string
  }>()
  useLayoutEffect(() => {
    activeBasis.current = {
      reader: diagnosticBasis,
      overlays: diagnosticOverlays,
    }
    return () => {
      activeBasis.current = null
    }
  }, [diagnosticBasis, diagnosticOverlays])
  useLayoutEffect(() => {
    const pending = pendingJump.current
    if (!pending) return
    if (pending.navigation !== navigation.current) {
      pendingJump.current = null
      return
    }
    if (doc !== pending.file) return
    pendingJump.current = null
    if (source.current?.matchesContent(pending.content))
      source.current.jump(pending.location?.line, pending.location?.column)
  }, [doc, navigation])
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
    if (
      requested.revision === doc.revision &&
      source.current.matchesContent(doc.content)
    ) {
      source.current.jump(requested.location?.line, requested.location?.column)
    }
  }, [doc, requested])
  function affectedFile(file: DefinitionDocument, diagnostic: Diagnostic) {
    const { location } = diagnostic
    const key = diagnostic.origin?.key
    const local = isDeepStrictEqual(file.key, key)
    const origin = key?.source
    const label =
      origin?.kind === 'site'
        ? siteLabel(origin.siteId)
        : origin?.kind === 'project'
          ? 'Project'
          : origin?.kind === 'user'
            ? 'User'
            : undefined
    const name = key
      ? `${key.id}/${key.kind.toUpperCase()}.md`
      : (location?.path ?? `${file.key.id}/${file.key.kind.toUpperCase()}.md`)
    return `${label && !local ? `${label} / ` : ''}${name}${location?.line ? `:${location.line}` : ''}`
  }
  async function openDiagnostic(file: DefinitionDocument, item: Diagnostic) {
    const request = ++activation.current
    const { origin, location } = item
    setJumpFailure(undefined)
    if (!origin || !location) return
    const browse = navigation.current
    const current = () =>
      request === activation.current &&
      activeBasis.current?.reader === diagnosticBasis &&
      activeBasis.current.overlays === diagnosticOverlays &&
      browse === navigation.current
    const submitted = (file: DefinitionDocument) =>
      diagnosticOverlays.find(({ key }) => isDeepStrictEqual(key, file.key))
    const viewedContent = submitted(file)?.content ?? file.content
    const expectedContent = (target: DefinitionDocument) =>
      submitted(target)?.content ??
      (target.revision === origin.revision ? target.content : undefined)
    const fail = (message: string) => {
      if (current())
        setJumpFailure({ basis: diagnosticBasis, navigation: browse, message })
    }
    if (!source.current?.matchesContent(viewedContent)) {
      fail('The diagnostic source has changed.')
      return
    }
    if (isDeepStrictEqual(file.key, origin.key)) {
      if (expectedContent(file) === viewedContent)
        source.current.jump(location.line, location.column)
      else fail('The diagnostic source has changed.')
      return
    }
    try {
      const local = browser.observer
        ? undefined
        : newDocuments(client).find(({ key }) =>
            isDeepStrictEqual(key, origin.key),
          )
      const target = local ?? (await client.workflow.getDefinition(origin.key))
      if (!current()) return
      const content = expectedContent(target)
      const live =
        (browser.observer
          ? undefined
          : editorDrafts(client).get(target.path)?.content) ?? target.content
      if (
        !isDeepStrictEqual(target.key, origin.key) ||
        content === undefined ||
        live !== content ||
        !source.current?.matchesContent(viewedContent)
      ) {
        fail('The diagnostic source has changed.')
        return
      }
      browser.openDefinition(target)
      pendingJump.current = {
        file: target,
        content,
        location,
        navigation: navigation.current,
      }
    } catch {
      fail('Unable to open the diagnostic source.')
    }
  }
  const diagnostics: Problem[] = doc
    ? browser.diagnostics.map((d, i) => ({
        ...d,
        id: `draft:${doc.path}:${i}`,
        scope: {},
        target: {
          kind: 'definition',
          definition: d.origin?.key ?? doc.key,
        },
        affected: affectedFile(doc, d),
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
                  <AssistantTab />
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
                    {doc && browser.error && (
                      <text flexShrink={0} fg={theme.destructive}>
                        {browser.error}
                      </text>
                    )}
                    {!doc ? (
                      <text>{message}</text>
                    ) : previewError ? (
                      <text fg={theme.destructive}>{previewError}</text>
                    ) : !preview ? (
                      <text>Loading...</text>
                    ) : !data || !browser.diagram ? (
                      <text
                        fg={theme.destructive}
                      >{`Invalid\n${preview.diagnostics.map((d) => d.message).join('\n')}`}</text>
                    ) : (
                      <FlowDependencies
                        key={doc.path}
                        data={data}
                        diagram={browser.diagram}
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
                        key={JSON.stringify([
                          doc.path,
                          target && targetId(target),
                        ])}
                        doc={doc}
                        flow={flow}
                        stageFile={browser.stageFile}
                        fields={fields}
                        route={route}
                        node={node && 'definition' in node ? node : undefined}
                        edges={
                          !fields && edge && !route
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
                      {jumpFailure?.basis === diagnosticBasis &&
                        jumpFailure.navigation === navigation.current && (
                          <text flexShrink={0} fg={theme.destructive}>
                            {jumpFailure.message}
                          </text>
                        )}
                      <ProblemList
                        {...panels.problems}
                        items={[...diagnostics, ...panels.problems.items]}
                        onOpen={(item) => {
                          if (!doc || !diagnostics.includes(item)) {
                            activation.current++
                            return false
                          }
                          void openDiagnostic(doc, item)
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
