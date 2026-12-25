import { useRenderer, useTerminalDimensions } from '@opentui/react'
import { useEffect, useRef, useState } from 'react'
import { useRouter, useSearchParams } from 'tcn-router/navigation'
import { Badge } from '@tui/components/ui/badge'
import { Button } from '@tui/components/ui/button'
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from '@tui/components/ui/resizable'
import { Separator } from '@tui/components/ui/separator'
import { Spinner } from '@tui/components/ui/spinner'
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@tui/components/ui/tabs'
import { AssistantPanel } from '@tui/features/assistant/components/assistant-panel'
import { AssistantTab } from '@tui/features/assistant/components/assistant-tab'
import { usePanels } from '@tui/features/shell/hooks/use-panels'
import { pageFocus } from '@tui/features/shell/lib/focus-info'
import { ExecutionBudgetAction } from '@tui/features/tickets/components/execution-budget-action'
import { MessageComposer } from '@tui/features/tickets/components/message-composer'
import { MessageList } from '@tui/features/tickets/components/message-list'
import { NewTicketDialog } from '@tui/features/tickets/components/new-ticket-dialog'
import { RepairDialog } from '@tui/features/tickets/components/repair-dialog'
import { ResolveDialog } from '@tui/features/tickets/components/resolve-dialog'
import { TicketList } from '@tui/features/tickets/components/ticket-list'
import { useGroupChat } from '@tui/features/tickets/hooks/use-group-chat'
import { useMessageComposer } from '@tui/features/tickets/hooks/use-message-composer'
import { useTicketResolution } from '@tui/features/tickets/hooks/use-ticket-resolution'
import { ticketFocus } from '@tui/features/tickets/lib/focus-info'
import {
  agentStatus,
  participant,
  resolutionAction,
  sourceLabel,
  status,
} from '@tui/features/tickets/utils/ticket'
import { useFocusInfo } from '@tui/hooks/use-focus-info'
import { cod } from '@tui/lib/ui/nerd-fonts/sets/cod'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import type { FlowKey } from '../../../api/common'

export default function GroupChatPage() {
  const { width } = useTerminalDimensions()
  const renderer = useRenderer()
  const panels = usePanels()
  const router = useRouter()
  const theme = useTheme()
  const initial = useSearchParams().get('ticket') ?? undefined
  const chat = useGroupChat(initial)
  const { ticket, flow, messages } = chat
  const activity = ticket?.agentActivity
  const agent = activity && agentStatus(activity, theme)
  const composer = useMessageComposer(chat)
  const budgetAction =
    ticket?.action === 'increase_budget' &&
    ticket.blocking &&
    ticket.status !== 'done'
  const writable =
    !!ticket && !chat.observer && ticket.status !== 'done' && !budgetAction
  const { setFocusInfo } = useFocusInfo()
  const completed = useRef(false)
  const resolution = useTicketResolution(chat, () => {
    completed.current = true
  })
  const action = writable && chat.resolutionReady && resolutionAction(ticket)
  useEffect(() => {
    if (!completed.current || resolution.dialog || action) return
    completed.current = false
    if (writable) composer.input.current?.focus()
    else setFocusInfo(pageFocus('/group-chat'))
  }, [resolution.dialog, action, writable, composer.input, setFocusInfo])
  const selectedQuestion = composer.draft.questions.find(
    (q) => q.ticketId === ticket?.id,
  )
  const [creating, setCreating] = useState<FlowKey>()
  const withdrawn = composer.withdrawnIntervention
  const restored = useRef<typeof withdrawn>(undefined)
  const composerFocus = composer.answering
    ? ticketFocus.answer
    : composer.draft.reply
      ? ticketFocus.reply
      : ticketFocus.message
  useEffect(() => {
    if (!withdrawn || restored.current === withdrawn) return
    if (composer.draft.busy) return
    restored.current = withdrawn
    if (
      !writable ||
      !withdrawn.sameConnection() ||
      resolution.dialog ||
      creating
    )
      return
    const focused = renderer.currentFocusedRenderable
    if (focused && !focused.isDestroyed && focused.focusable) return
    composer.input.current?.focus()
    if (renderer.currentFocusedEditor?.id === 'ticket-composer')
      setFocusInfo(composerFocus)
  }, [
    composer.draft.busy,
    composer.input,
    composerFocus,
    creating,
    renderer,
    resolution.dialog,
    setFocusInfo,
    withdrawn,
    writable,
  ])
  const source = ticket && sourceLabel(ticket)
  return (
    <>
      <ResizablePanelGroup
        height="100%"
        layout={panels.side}
        onLayoutChange={panels.setSide}
      >
        <ResizablePanel
          id="SidePanel"
          minSize={Math.min(55, Math.max(22, 2900 / width))}
          maxSize={60}
        >
          <box paddingX={1} height="100%">
            <Tabs
              value={panels.chatTab}
              onValueChange={(tab) =>
                panels.setChatTab(tab === 'Tickets' ? 'Tickets' : 'Assistant')
              }
            >
              <TabsList>
                <TabsTrigger value="Tickets" />
                <AssistantTab />
              </TabsList>
              <TabsContent value="Tickets">
                <TicketList chat={chat} create={() => setCreating(flow)} />
              </TabsContent>
              <TabsContent value="Assistant">
                <AssistantPanel
                  promptRef={panels.prompt}
                  context={{
                    workbench: 'group_chat',
                    ticketId: ticket?.id,
                    questionId: selectedQuestion?.id,
                    messageId: composer.draft.reply?.id,
                  }}
                />
              </TabsContent>
            </Tabs>
          </box>
        </ResizablePanel>
        <ResizableHandle
          withHandle
          focusRing={false}
          label="Resize SidePanel"
        />
        <ResizablePanel id="MainPanel" minSize={35}>
          <box paddingX={1} height="100%">
            <box flexDirection="row" height={1} gap={1} flexShrink={0}>
              {initial && (
                <Button
                  variant="ghost"
                  focusRing={false}
                  icon={cod.arrow_left}
                  onPress={() => router.back()}
                >
                  Back
                </Button>
              )}
              <text flexGrow={1} minWidth={0} wrapMode="none" truncate>
                <strong>
                  {ticket?.title ?? (chat.id ? 'Ticket' : 'All messages')}
                </strong>
              </text>
              {ticket && (
                <Badge variant="secondary">{status[ticket.status].label}</Badge>
              )}
              {ticket?.blocking && ticket.status !== 'done' && (
                <Badge variant="destructive">Blocking</Badge>
              )}
              {action && ticket && (
                <Button
                  variant="ghost"
                  id="ticket-resolution"
                  focusRing={false}
                  disabled={resolution.busy}
                  icon={action === 'Resolve' ? cod.check : cod.tools}
                  onPress={() => resolution.open(ticket)}
                >
                  {action}
                </Button>
              )}
            </box>
            {ticket && (
              <box flexShrink={0}>
                <text fg={theme.mutedForeground} wrapMode="none" truncate>
                  {participant(ticket.requester)} →{' '}
                  {participant(ticket.recipient)} · {ticket.context.revision}
                </text>
                {source && (
                  <text fg={theme.mutedForeground} maxHeight={2}>
                    {source}
                  </text>
                )}
              </box>
            )}
            <Separator />
            {budgetAction && ticket && (
              <ExecutionBudgetAction
                key={ticket.id}
                ticket={ticket}
                chat={chat}
              />
            )}
            {chat.error && (
              <box flexDirection="row" gap={1}>
                <text fg={theme.destructive}>{chat.error}</text>
                <Button variant="ghost" onPress={chat.reload}>
                  Retry
                </Button>
              </box>
            )}
            <box flexGrow={1} minHeight={0} marginTop={1}>
              {chat.loading ? (
                <text>Loading conversations...</text>
              ) : !flow && !chat.error ? (
                <text>Select a flow to view its conversations.</text>
              ) : (
                messages && (
                  <MessageList
                    key={ticket?.id ?? JSON.stringify(flow)}
                    feed={!ticket}
                    tickets={chat.tickets}
                    messages={messages}
                    open={chat.select}
                    questions={chat.questions}
                    interventionsReady={chat.interventionsReady}
                    reply={
                      writable && !composer.draft.busy
                        ? composer.reply
                        : undefined
                    }
                    ticket={ticket}
                    resolution={chat.resolution}
                  />
                )
              )}
            </box>
            {agent && activity && (
              <box flexDirection="row" height={1} flexShrink={0} gap={1}>
                {activity.status === 'running' ? (
                  <Spinner label="" />
                ) : (
                  <text fg={agent.fg} selectable={false}>
                    {agent.icon}
                  </text>
                )}
                <text
                  flexGrow={1}
                  minWidth={0}
                  truncate
                  wrapMode="none"
                  fg={agent.fg}
                >
                  {agent.label}
                </text>
                {activity.queued > 0 && (
                  <Badge variant="secondary">{`+${activity.queued} queued`}</Badge>
                )}
              </box>
            )}
            {writable && (
              <MessageComposer key={ticket.id} composer={composer} />
            )}
          </box>
        </ResizablePanel>
      </ResizablePanelGroup>
      {resolution.dialog?.kind === 'resolve' && (
        <ResolveDialog resolution={resolution} />
      )}
      {resolution.dialog?.kind === 'repair' && (
        <RepairDialog resolution={resolution} />
      )}
      {creating && (
        <NewTicketDialog
          flow={creating}
          close={() => setCreating(undefined)}
          created={(id) => {
            setCreating(undefined)
            chat.setNeedsReply(false)
            chat.select(id)
          }}
        />
      )}
    </>
  )
}
