import { useTerminalDimensions } from '@opentui/react'
import { useEffect, useState } from 'react'
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@tui/components/ui/command'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@tui/components/ui/popover'
import { useProject } from '@tui/features/project/lib/client'
import { useOverlayFocus } from '@tui/hooks/use-focus-info'
import { cod } from '@tui/lib/ui/nerd-fonts/sets/cod'
import type { AssistantSessionSummary } from '../../../../api/assistant'
import { assistantFocus } from '../lib/focus-info'

const marks = {
  idle: '',
  running: cod.loading,
  confirmation: cod.question,
  held: cod.debug_pause,
}
const day = new Intl.DateTimeFormat('en', {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
})
const time = new Intl.DateTimeFormat('en-GB', {
  hour: '2-digit',
  minute: '2-digit',
})
function byDate(items: AssistantSessionSummary[]) {
  const today = new Date()
  const yesterday = new Date()
  yesterday.setDate(today.getDate() - 1)
  const groups = new Map<string, AssistantSessionSummary[]>()
  for (const item of items) {
    const date = day.format(new Date(item.updatedAt))
    const group =
      date === day.format(today)
        ? 'Today'
        : date === day.format(yesterday)
          ? 'Yesterday'
          : date
    const list = groups.get(group) ?? []
    list.push(item)
    groups.set(group, list)
  }
  return groups
}

export function ConversationHistory({
  current,
  disabled,
  select,
}: {
  current?: string
  disabled: boolean
  select: (id: string) => void
}) {
  const client = useProject()
  const { width, height } = useTerminalDimensions()
  const [open, setOpen] = useState(false)
  const [items, setItems] = useState<AssistantSessionSummary[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  useOverlayFocus(open ? assistantFocus.history : null)
  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    const { signal } = controller
    async function load() {
      setLoading(true)
      setError('')
      try {
        const all: AssistantSessionSummary[] = []
        let cursor: string | undefined
        do {
          const page = await client.assistant.listSessions(
            { cursor, limit: 100 },
            { signal },
          )
          if (signal.aborted) return
          all.push(...page.items)
          cursor = page.nextCursor
        } while (cursor)
        setItems(all)
      } catch {
        if (!signal.aborted) setError('Could not load conversation history.')
      } finally {
        if (!signal.aborted) setLoading(false)
      }
    }
    void load()
    return () => controller.abort()
  }, [client, open])
  const groups = byDate(items)
  const rows = Math.max(
    1,
    Math.min(2 * (items.length + groups.size) - 1, 13, height - 12),
  )
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger label="History" disabled={disabled} focusRing={false}>
        {cod.history}
      </PopoverTrigger>
      {open && (
        <PopoverContent
          width={Math.max(1, Math.min(width - 4, 54))}
          height="auto"
        >
          <Command>
            <CommandInput placeholder="Search conversations" />
            <CommandList height={rows}>
              <CommandEmpty>
                {loading
                  ? 'Loading conversations...'
                  : error || 'No matching conversations.'}
              </CommandEmpty>
              {!loading &&
                !error &&
                Array.from(groups, ([heading, group]) => (
                  <CommandGroup key={heading} heading={heading}>
                    {group.map((item) => (
                      <CommandItem
                        key={item.id}
                        value={item.id}
                        textValue={item.title}
                        keywords={[item.status]}
                        onSelect={() => {
                          setOpen(false)
                          select(item.id)
                        }}
                      >
                        <text>{item.id === current ? cod.check : ' '}</text>
                        <text
                          flexGrow={1}
                          flexBasis={0}
                          truncate
                          wrapMode="none"
                        >
                          {item.title}
                        </text>
                        <text>{marks[item.status]}</text>
                        <text>{time.format(new Date(item.updatedAt))}</text>
                      </CommandItem>
                    ))}
                  </CommandGroup>
                ))}
            </CommandList>
          </Command>
        </PopoverContent>
      )}
    </Popover>
  )
}
