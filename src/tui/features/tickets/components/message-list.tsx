import { RGBA, type ScrollBoxRenderable, StyledText } from '@opentui/core'
import { useMemo, useRef, useState } from 'react'
import { Badge } from '@tui/components/ui/badge'
import { Button } from '@tui/components/ui/button'
import { renderMarkdown } from '@tui/features/execution/utils/markdown'
import { cod } from '@tui/lib/ui/nerd-fonts/sets/cod'
import { Pill } from '@tui/lib/ui/pill'
import { Pressable } from '@tui/lib/ui/pressable'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import type {
  Message,
  Question,
  Ticket,
  TicketIntervention,
  TicketResolution,
  TicketSummary,
} from '../../../../api/tickets'
import {
  applicationBadge,
  canAnswer,
  mentionTokens,
  participant,
} from '../utils/ticket'

export function MessageList({
  messages,
  tickets,
  feed,
  open,
  questions,
  interventionsReady = false,
  reply: respond,
  resolution,
  ticket,
}: {
  ticket?: Ticket
  questions: Question[]
  interventionsReady?: boolean
  reply?: (
    message: Message,
    option?: string,
    action?: TicketIntervention['kind'],
  ) => void
  resolution?: TicketResolution | null
  messages: Message[]
  tickets: TicketSummary[]
  feed: boolean
  open: (id: string) => void
}) {
  const theme = useTheme()
  const scroll = useRef<ScrollBoxRenderable>(null)
  const [first, setFirst] = useState(
    () => messages.at(-50)?.id ?? messages[0]?.id,
  )
  const index = first ? messages.findIndex((m) => m.id === first) : 0
  const start = Math.max(0, index)
  const rows = useMemo(() => {
    const titles = new Map(tickets.map((t) => [t.id, t.title]))
    const byId = new Map(messages.map((m) => [m.id, m]))
    return messages.slice(start).map((m, i) => {
      const reply = m.replyTo ? byId.get(m.replyTo) : undefined
      const title =
        feed && (!i || messages[start + i - 1]?.ticketId !== m.ticketId)
          ? (titles.get(m.ticketId) ?? m.ticketId)
          : undefined
      const heading =
        title ?? (!feed && !start && !i ? titles.get(m.ticketId) : undefined)
      const content =
        heading && m.content.startsWith(`${heading}\n`)
          ? m.content.slice(heading.length + 1)
          : m.content
      const body = renderMarkdown(content, theme)
      const names = new Set<string>(
        m.mentions.map((mention) => participant(mention.participant)),
      )
      if (!names.size) return { m, title, reply, body }
      const highlighted = new StyledText(
        body.chunks.flatMap((chunk) => {
          let from = 0
          const pieces = []
          for (const match of mentionTokens(chunk.text)) {
            if (!names.has(match[1] ?? '')) continue
            pieces.push(
              { ...chunk, text: chunk.text.slice(from, match.index) },
              { ...chunk, text: match[0], fg: RGBA.fromHex(theme.chart2) },
            )
            from = match.index + match[0].length
          }
          return [...pieces, { ...chunk, text: chunk.text.slice(from) }]
        }),
      )
      return { m, title, reply, body: highlighted }
    })
  }, [start, messages, tickets, theme, feed])
  function older() {
    const box = scroll.current
    const anchor = box?.getChildren()[1]
    const release = box && anchor ? box.anchor(anchor) : undefined
    setFirst(messages[Math.max(0, start - 50)]?.id)
    if (release) box?.afterLayout(release)
  }
  const answered = new Set<string>()
  return (
    <scrollbox
      ref={scroll}
      flexGrow={1}
      minHeight={0}
      scrollX={false}
      stickyScroll
      stickyStart="bottom"
      focusable={false}
    >
      {start > 0 && (
        <box flexShrink={0} alignItems="center">
          <Button variant="ghost" icon={cod.arrow_up} onPress={older}>
            Load earlier messages
          </Button>
        </box>
      )}
      {!messages.length && (
        <text fg={theme.mutedForeground}>No messages yet.</text>
      )}
      {rows.map(({ m, title, reply, body }) => {
        const question = questions.find((q) => q.id === m.questionId)
        const eligible = question && canAnswer(question)
        const escalation =
          question && ticket?.escalation?.questionId === question.id
            ? ticket.escalation
            : undefined
        return (
          <box key={m.id} flexShrink={0} marginBottom={1}>
            {title && title !== m.content && (
              <Pressable
                label="Open ticket"
                width="100%"
                paddingX={0}
                focusRing={false}
                onPress={() => open(m.ticketId)}
              >
                <text
                  selectable={false}
                  fg={theme.primary}
                  wrapMode="none"
                  truncate
                >
                  {cod.comment} {title} {cod.chevron_right}
                </text>
              </Pressable>
            )}
            <box flexDirection="row" gap={1} height={1}>
              <text minWidth={0} flexGrow={1} wrapMode="none" truncate>
                <strong>{participant(m.sender)}</strong>
                {m.recipients.length
                  ? ` → ${m.recipients.map(participant).join(', ')}`
                  : ''}
              </text>
              {respond && (
                <Button
                  variant="ghost"
                  focusRing={false}
                  icon={cod.reply}
                  onPress={() => respond(m)}
                >
                  Reply
                </Button>
              )}
              {title === m.content && (
                <Button
                  variant="ghost"
                  focusRing={false}
                  icon={cod.comment}
                  onPress={() => open(m.ticketId)}
                >
                  Open ticket
                </Button>
              )}
              <text fg={theme.mutedForeground} flexShrink={0}>
                {m.createdAt.slice(11, 19)}
              </text>
            </box>
            {m.replyTo && (
              <text truncate wrapMode="none" fg={theme.mutedForeground}>
                │{' '}
                {reply
                  ? `${participant(reply.sender)} · ${reply.content.split('\n')[0]}`
                  : 'Original message unavailable'}
              </text>
            )}
            <text selectable content={body} />
            {question && (
              <box flexDirection="row" flexWrap="wrap" gap={1}>
                <Badge variant="secondary">
                  {eligible ? 'Needs your reply' : 'Open question'}
                </Badge>
                {question.blocking && (
                  <Badge variant="destructive">Blocking</Badge>
                )}
                {eligible &&
                  respond &&
                  question.options?.map((option) => (
                    <Button
                      key={option}
                      variant="secondary"
                      onPress={() => respond(m, option)}
                    >
                      {option}
                    </Button>
                  ))}
              </box>
            )}
            {escalation && (
              <box gap={1} flexDirection="row" flexWrap="wrap">
                <text fg={theme.chart1}>{escalation.reason}</text>
                {eligible &&
                  respond &&
                  interventionsReady &&
                  escalation.actions?.map((action) => (
                    <Button
                      key={action}
                      variant="secondary"
                      onPress={() => respond(m, undefined, action)}
                    >
                      {action === 'extend' ? 'Extend' : 'Verify'}
                    </Button>
                  ))}
              </box>
            )}
            {m.answers.map((answer) => {
              if (answered.has(answer.id)) return null
              answered.add(answer.id)
              const badge = applicationBadge(answer, theme)
              return (
                <box key={answer.id} marginTop={1} flexShrink={0}>
                  <text fg={theme.chart2}>
                    {participant(answer.author)}{' '}
                    {answer.targets.length > 1
                      ? `answered ${answer.targets.length} questions`
                      : 'answered'}{' '}
                    · {answer.createdAt.slice(11, 19)}
                  </text>
                  <text
                    selectable
                    content={renderMarkdown(answer.content, theme)}
                  />
                  {badge && (
                    <Pill
                      backgroundColor={theme.secondary}
                      foregroundColor={badge.fg}
                    >
                      {`${badge.icon} ${badge.label}`}
                    </Pill>
                  )}
                </box>
              )
            })}
          </box>
        )
      })}
      {resolution && (
        <box flexShrink={0} marginBottom={1}>
          <text>
            <strong>{resolution.repair ? 'Repair' : 'Resolution'}</strong> ·{' '}
            {resolution.summary}
          </text>
          {resolution.repair && (
            <text>
              {resolution.repair.assignedTo} · {resolution.repair.artifactId} ·{' '}
              {resolution.repair.context.revision}
            </text>
          )}
          {resolution.verification && (
            <text>
              Verification {resolution.verification.outcome} ·{' '}
              {resolution.verification.context.revision}
            </text>
          )}
          {resolution.reopenReason && (
            <text>Reopened · {resolution.reopenReason}</text>
          )}
        </box>
      )}
    </scrollbox>
  )
}
