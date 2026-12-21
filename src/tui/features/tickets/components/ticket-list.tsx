import { useRef, useState } from 'react'
import { Button } from '@tui/components/ui/button'
import { ScrollArea } from '@tui/components/ui/scroll-area'
import { Switch } from '@tui/components/ui/switch'
import { useFocusInfo } from '@tui/hooks/use-focus-info'
import { useShortcuts } from '@tui/hooks/use-shortcut'
import { cod } from '@tui/lib/ui/nerd-fonts/sets/cod'
import { Pressable, type PressableHandle } from '@tui/lib/ui/pressable'
import { ComponentStylesProvider } from '@tui/lib/ui/style-review'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import type { useGroupChat } from '../hooks/use-group-chat'
import { ticketFocus } from '../lib/focus-info'
import { ticketKeys } from '../lib/keymap'
import { agentStatus, participant, status } from '../utils/ticket'

const rowStyles = {
  pressable: {
    parts: { 'pressable/Pressable': { height: 2 } },
    notes: '',
    reviewed: false,
  },
}

export function TicketList({
  chat,
  create,
}: {
  chat: ReturnType<typeof useGroupChat>
  create: () => void
}) {
  const theme = useTheme()
  const { setFocusInfo } = useFocusInfo()
  const { filtered, select, id, needsReply, setNeedsReply } = chat
  const handles = useRef(new Map<string, PressableHandle>())
  const [cursor, setCursor] = useState<string>()
  const index = filtered.findIndex((t) => t.id === cursor)
  const active =
    filtered[index] ?? filtered.find((t) => t.id === id) ?? filtered[0]
  function move(i: number) {
    const t = filtered[i]
    if (t) handles.current.get(t.id)?.focus()
  }
  useShortcuts(
    [
      { shortcut: ticketKeys.up, run: () => move(index - 1) },
      { shortcut: ticketKeys.down, run: () => move(index + 1) },
      { shortcut: ticketKeys.first, run: () => move(0) },
      { shortcut: ticketKeys.last, run: () => move(filtered.length - 1) },
    ],
    () => !!active && !!handles.current.get(active.id)?.getNode()?.focused,
  )
  return (
    <box height="100%" gap={1}>
      <box flexDirection="row" justifyContent="space-between" flexShrink={0}>
        <Button
          focusRing={false}
          variant={id ? 'ghost' : 'secondary'}
          icon={cod.comment_discussion}
          onPress={() => select(undefined)}
        >
          All messages
        </Button>
        {!chat.observer && (
          <Button
            icon={cod.add}
            label="New ticket"
            disabled={!chat.flow}
            focusRing={false}
            onPress={create}
          >
            New
          </Button>
        )}
      </box>
      <Switch
        label="Needs your reply"
        checked={needsReply}
        focusRing={false}
        onCheckedChange={setNeedsReply}
      />
      <ScrollArea focusable={false} label="Tickets">
        <box flexShrink={0} gap={1}>
          {!filtered.length && !chat.loading && (
            <text fg={theme.mutedForeground}>
              {needsReply ? 'No tickets need your reply.' : 'No tickets yet.'}
            </text>
          )}
          <ComponentStylesProvider profiles={rowStyles}>
            {filtered.map((t) => {
              const activity =
                t.agentActivity && agentStatus(t.agentActivity, theme)
              const selected = t.id === id
              const fg = selected ? theme.primaryForeground : theme.foreground
              return (
                <Pressable
                  key={t.id}
                  width="100%"
                  paddingX={0}
                  gap={1}
                  label="Tickets"
                  focusRing={false}
                  selected={selected}
                  tabStop={t === active}
                  ref={(node) => {
                    if (node) handles.current.set(t.id, node)
                    else handles.current.delete(t.id)
                  }}
                  onFocus={() => {
                    setCursor(t.id)
                    setFocusInfo(ticketFocus.list)
                  }}
                  onPress={() => select(t.id)}
                >
                  <text
                    selectable={false}
                    width={2}
                    fg={
                      selected
                        ? fg
                        : t.status === 'done' || t.status === 'resolved'
                          ? theme.chart2
                          : theme.chart1
                    }
                  >
                    {status[t.status].icon}
                  </text>
                  <box flexGrow={1} minWidth={0} flexBasis={0}>
                    <text wrapMode="none" truncate selectable={false} fg={fg}>
                      {t.title}
                    </text>
                    <text
                      wrapMode="none"
                      truncate
                      selectable={false}
                      fg={selected ? fg : theme.mutedForeground}
                    >
                      {participant(t.requester)} → {participant(t.recipient)}
                    </text>
                  </box>
                  {activity && (
                    <text selectable={false} fg={selected ? fg : activity.fg}>
                      {activity.icon}
                    </text>
                  )}
                  {t.needsUserReply && (
                    <text selectable={false} fg={fg}>
                      {cod.bell_dot}
                    </text>
                  )}
                </Pressable>
              )
            })}
          </ComponentStylesProvider>
        </box>
      </ScrollArea>
    </box>
  )
}
