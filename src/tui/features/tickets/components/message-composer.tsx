import { useRenderer, useTerminalDimensions } from '@opentui/react'
import { useEffect, useRef, useState } from 'react'
import { Button } from '@tui/components/ui/button'
import { ScrollArea } from '@tui/components/ui/scroll-area'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
} from '@tui/components/ui/select'
import { Separator } from '@tui/components/ui/separator'
import { Textarea } from '@tui/components/ui/textarea'
import { useFocusInfo } from '@tui/hooks/use-focus-info'
import { useShortcuts } from '@tui/hooks/use-shortcut'
import { cod } from '@tui/lib/ui/nerd-fonts/sets/cod'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import type { useMessageComposer } from '../hooks/use-message-composer'
import { ticketFocus } from '../lib/focus-info'
import { composerKeys, ticketKeys } from '../lib/keymap'
import { participant } from '../utils/ticket'
import { EscalationDialog } from './escalation-dialog'
import { MentionPicker } from './mention-picker'
import { QuestionPicker } from './question-picker'

export function MessageComposer({
  composer: c,
}: {
  composer: ReturnType<typeof useMessageComposer>
}) {
  const renderer = useRenderer()
  const { height } = useTerminalDimensions()
  const theme = useTheme()
  const { setFocusInfo, hints } = useFocusInfo()
  const { draft, answering, input, update } = c
  const { text, questions, reply, busy, excluded } = draft
  const canSubmit = !!text.trim() && (!answering || questions.length > 0)
  const [adding, setAdding] = useState(false)
  const [token, setToken] = useState<{
    start: number
    end: number
    query: string
  }>()
  const [index, setIndex] = useState(0)
  const items =
    token && !answering
      ? c.participants.filter((p) =>
          participant(p.participant)
            .toLowerCase()
            .startsWith(token.query.toLowerCase()),
        )
      : []
  const active = items[index]
  const focus = active
    ? ticketFocus.mentions
    : answering
      ? ticketFocus.answer
      : reply
        ? ticketFocus.reply
        : ticketFocus.message
  const focused = renderer.currentFocusedEditor?.id === 'ticket-composer'
  useEffect(() => {
    if (focused && hints !== focus.hints) setFocusInfo(focus)
    if (!focused) setToken(undefined)
  }, [focus, focused, hints, setFocusInfo])
  function edit(value: string) {
    update({ text: value })
    const editor = renderer.currentFocusedEditor
    if (!editor || answering) return
    const { row, col } = editor.logicalCursor
    const before = editor.editBuffer.getTextRangeByCoords(0, 0, row, col)
    const match = before.match(/(?:^|\s)@([\w.-]*)$/)
    const query = match?.[1]
    setIndex(0)
    setToken(
      query === undefined
        ? undefined
        : {
            query,
            start: before.length - query.length - 1,
            end: before.length,
          },
    )
  }
  const nextCursor = useRef<number | undefined>(undefined)
  useEffect(() => {
    const editor = renderer.currentFocusedEditor
    if (
      nextCursor.current !== undefined &&
      editor?.id === 'ticket-composer' &&
      editor.plainText === text
    ) {
      editor.cursorOffset = nextCursor.current
      nextCursor.current = undefined
    }
  })
  function choose(name: string) {
    if (!token) return
    const prefix = `${text.slice(0, token.start)}@${name} `
    const suffix = text.slice(token.end)
    nextCursor.current = Array.from(prefix).length
    update({ text: prefix + suffix })
    setToken(undefined)
    input.current?.focus()
  }
  function submit() {
    if (active) choose(participant(active.participant))
    else {
      setToken(undefined)
      void c.send(!!excluded)
    }
  }
  useShortcuts(
    [
      {
        shortcut: active
          ? composerKeys.complete
          : answering
            ? composerKeys.answer
            : composerKeys.send,
        run: submit,
      },
      {
        shortcut: composerKeys.newline,
        run: () => renderer.currentFocusedEditor?.insertText('\n'),
      },
      ...(active
        ? [
            {
              shortcut: ticketKeys.up,
              run: () => setIndex((index + items.length - 1) % items.length),
            },
            {
              shortcut: ticketKeys.down,
              run: () => setIndex((index + 1) % items.length),
            },
            { shortcut: composerKeys.dismiss, run: () => setToken(undefined) },
          ]
        : reply || answering
          ? [{ shortcut: composerKeys.cancel, run: c.cancel }]
          : []),
    ],
    () => !busy && renderer.currentFocusedEditor?.id === 'ticket-composer',
  )
  return (
    <box flexShrink={0}>
      <Separator />
      {reply && (
        <box flexDirection="row" gap={1} height={1}>
          <text
            fg={theme.mutedForeground}
            flexGrow={1}
            minWidth={0}
            truncate
            wrapMode="none"
          >
            Reply to {participant(reply.sender)} ·{' '}
            {reply.content.split('\n')[0]}
          </text>
          <Button
            variant="ghost"
            icon={cod.close}
            label="Cancel reply"
            onPress={c.cancel}
            disabled={busy}
          />
        </box>
      )}
      {answering && (
        <>
          {excluded && (
            <text fg={theme.chart1}>
              {questions.length
                ? 'A question changed. Review the remaining questions.'
                : 'No eligible questions remain. Select a new question or cancel this answer.'}
            </text>
          )}
          <box flexDirection="row" justifyContent="space-between">
            <text>
              Answering {questions.length}{' '}
              {questions.length === 1 ? 'question' : 'questions'}
            </text>
            {!c.guidance && (
              <Button
                variant="ghost"
                icon={cod.add}
                disabled={busy}
                onPress={() => setAdding(true)}
              >
                Add question
              </Button>
            )}
          </box>
          {(questions.length > 0 || excluded?.length) && (
            <ScrollArea
              height={Math.min(
                Math.max(3, height - 17),
                7,
                (questions.length + (excluded?.length ?? 0)) * 3,
              )}
              label="Answer question references"
            >
              <box flexShrink={0}>
                {questions.map((q) => (
                  <box key={q.id} flexShrink={0}>
                    <box flexDirection="row" gap={1}>
                      <text flexGrow={1} minWidth={0}>
                        {participant(q.asker)} · {q.content}
                      </text>
                      <Button
                        variant="ghost"
                        icon={cod.close}
                        label="Remove question"
                        disabled={busy}
                        onPress={() => c.remove(q)}
                      />
                    </box>
                    <text fg={theme.mutedForeground} wrapMode="char">
                      {`Worktree ${q.context.workId}\nRevision ${q.context.revision}`}
                    </text>
                  </box>
                ))}
                {excluded?.map(({ question: q, reason }) => (
                  <box key={`excluded:${q.id}`} flexShrink={0}>
                    <text fg={theme.mutedForeground}>
                      {`Excluded: ${q.content} · ${reason}`}
                    </text>
                    <text fg={theme.mutedForeground} wrapMode="char">
                      {`Worktree ${q.context.workId}\nRevision ${q.context.revision}`}
                    </text>
                  </box>
                ))}
              </box>
            </ScrollArea>
          )}
        </>
      )}
      {active && <MentionPicker items={items} index={index} choose={choose} />}
      {c.mentions
        .filter((m) => m.worktrees.length > 1)
        .map((m) => {
          const selected = m.worktrees.find((w) => w.workId === m.workId)
          const label = (path: string) =>
            path.split(/[\\/]/).filter(Boolean).at(-1) ?? path
          return (
            <Select
              key={m.name}
              value={m.workId ?? ''}
              disabled={busy}
              onValueChange={(id) => {
                update({ choices: { ...draft.choices, [m.name]: id } })
                input.current?.focus()
              }}
            >
              <SelectTrigger
                label={`Worktree for ${m.name}`}
              >{`@${m.name} · ${selected ? label(selected.path) : 'Select worktree'} ${cod.chevron_down}`}</SelectTrigger>
              <SelectContent>
                {m.worktrees.map((w) => (
                  <SelectItem
                    key={w.workId}
                    value={w.workId}
                  >{`${label(w.path)} · ${w.revision.slice(0, 10)}`}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          )
        })}
      <Textarea
        id="ticket-composer"
        ref={input}
        label="Message"
        height={3}
        focusRing={false}
        placeholder={
          c.guidance
            ? 'Your guidance'
            : answering
              ? 'Your answer'
              : reply
                ? 'Type a reply'
                : 'Message or @mention'
        }
        value={text}
        onValueChange={edit}
        readOnly={busy}
      />
      <box flexDirection="row" gap={1} justifyContent="flex-end">
        {draft.error && (
          <text fg={theme.destructive} flexShrink={1}>
            {draft.error}
          </text>
        )}
        <Button
          disabled={busy || !canSubmit || c.unresolved}
          onPress={() => {
            input.current?.focus()
            void c.send(!!excluded)
          }}
        >
          {excluded ? 'Confirm answer' : answering ? 'Answer' : 'Send'}
        </Button>
      </box>
      {c.dialog && (
        <EscalationDialog
          {...c.dialog}
          busy={!!busy}
          dismiss={c.dismiss}
          submit={c.intervene}
        />
      )}
      {adding && (
        <QuestionPicker
          tickets={c.tickets}
          selected={questions}
          close={() => setAdding(false)}
          add={(q) => {
            update({ questions: [...questions, q] })
            setAdding(false)
            input.current?.focus()
          }}
        />
      )}
    </box>
  )
}
