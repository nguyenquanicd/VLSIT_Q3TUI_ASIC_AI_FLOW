import { useTerminalDimensions } from '@opentui/react'
import { useEffect, useState } from 'react'
import { Button } from '@tui/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogTitle,
} from '@tui/components/ui/dialog'
import { ScrollArea } from '@tui/components/ui/scroll-area'
import { useProject } from '@tui/features/project/lib/client'
import { useOverlayFocus } from '@tui/hooks/use-focus-info'
import { Pressable } from '@tui/lib/ui/pressable'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import type { Question, TicketSummary } from '../../../../api/tickets'
import { ticketFocus } from '../lib/focus-info'
import { canAnswer, participant } from '../utils/ticket'

export function QuestionPicker({
  tickets,
  selected,
  add,
  close,
}: {
  tickets: TicketSummary[]
  selected: Question[]
  add: (q: Question) => void
  close: () => void
}) {
  const client = useProject()
  const theme = useTheme()
  const { width, height } = useTerminalDimensions()
  const [questions, setQuestions] = useState<Question[]>()
  const [error, setError] = useState(false)
  useOverlayFocus(ticketFocus.questions)
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    async function load() {
      const result: Question[] = []
      for (const item of tickets) {
        if (!item.needsUserReply) continue
        const ticket = await client.tickets.getTicket(item.id, { signal })
        if (ticket.action === 'increase_budget') continue
        for (const id of ticket.openQuestions) {
          if (selected.some((q) => q.id === id)) continue
          const q = await client.tickets.getQuestion(id, { signal })
          if (canAnswer(q)) result.push(q)
        }
      }
      if (!signal.aborted) setQuestions(result)
    }
    void load().catch(() => {
      if (!signal.aborted) setError(true)
    })
    return () => controller.abort()
  }, [client, tickets, selected])
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close()
      }}
    >
      <DialogContent
        width={Math.max(1, Math.min(width - 4, 80))}
        paddingY={1}
        gap={1}
      >
        <DialogTitle>Add question</DialogTitle>
        {error ? (
          <text fg={theme.destructive}>Unable to load questions.</text>
        ) : !questions ? (
          <text>Loading questions...</text>
        ) : !questions.length ? (
          <text>No other questions need your reply.</text>
        ) : (
          <ScrollArea
            height={Math.max(2, Math.min(height - 10, questions.length * 2))}
            label="Open questions"
            focusable={false}
          >
            <box flexShrink={0} paddingX={1}>
              {questions.map((q) => (
                <box key={q.id} flexShrink={0}>
                  <text fg={theme.mutedForeground} truncate wrapMode="none">
                    {participant(q.asker)} · {q.context.workId} ·{' '}
                    {q.context.revision}
                  </text>
                  <Pressable
                    label="Add question"
                    paddingX={0}
                    width="100%"
                    focusRing={false}
                    onPress={() => add(q)}
                  >
                    {q.content}
                  </Pressable>
                </box>
              ))}
            </box>
          </ScrollArea>
        )}
        <DialogFooter>
          <Button variant="ghost" autoFocus onPress={close}>
            Cancel
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
