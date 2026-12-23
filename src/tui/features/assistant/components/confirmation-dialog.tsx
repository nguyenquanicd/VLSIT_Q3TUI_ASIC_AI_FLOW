import { RGBA, StyledText } from '@opentui/core'
import { useTerminalDimensions } from '@opentui/react'
import { useEffect, useMemo, useState } from 'react'
import { Button } from '@tui/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogTitle,
} from '@tui/components/ui/dialog'
import { ScrollArea } from '@tui/components/ui/scroll-area'
import { Spinner } from '@tui/components/ui/spinner'
import { stepStatus } from '@tui/features/execution/lib/step-status'
import { useProject } from '@tui/features/project/lib/client'
import { useOverlayFocus } from '@tui/hooks/use-focus-info'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import type {
  AssistantConfirmationDiff,
  AssistantState,
} from '../../../../api/assistant'
import { assistantFocus } from '../lib/focus-info'

export function ConfirmationDialog({
  confirmation,
  mode,
  current,
  close,
  confirm,
}: {
  confirmation: Extract<AssistantState, { status: 'confirmation' }>
  mode: 'diff' | 'destructive'
  current: () => boolean
  close: () => void
  confirm: () => void
}) {
  const client = useProject()
  const { width, height } = useTerminalDimensions()
  const theme = useTheme()
  const viewing = mode === 'diff'
  const [diff, setDiff] = useState<AssistantConfirmationDiff>()
  const [error, setError] = useState('')
  useOverlayFocus(viewing ? assistantFocus.diff : assistantFocus.confirmation)
  useEffect(() => {
    if (!viewing || !current()) return
    const controller = new AbortController()
    client.assistant
      .getConfirmationDiff(confirmation.confirmationId, {
        signal: controller.signal,
      })
      .then(
        (data) => {
          if (!controller.signal.aborted && current()) setDiff(data)
        },
        (cause) => {
          if (!controller.signal.aborted && current())
            setError(
              cause instanceof Error ? cause.message : 'Unable to load diff.',
            )
        },
      )
    return () => controller.abort()
  }, [client, viewing, confirmation.confirmationId, current])
  const patch = useMemo(() => {
    if (!diff?.patch) return
    const lines = diff.patch.replace(/\n$/, '').split('\n')
    const added = RGBA.fromHex(stepStatus.completed.color)
    const removed = RGBA.fromHex(stepStatus.failed.color)
    const hunk = RGBA.fromHex(theme.primary)
    let columns = 1
    const content = new StyledText(
      lines.map((line, i) => {
        const text = line.replaceAll('\t', '    ')
        columns = Math.max(columns, Bun.stringWidth(text))
        return {
          __isChunk: true as const,
          text: i ? `\n${text}` : text,
          fg: line.startsWith('+')
            ? added
            : line.startsWith('-')
              ? removed
              : line.startsWith('@@')
                ? hunk
                : undefined,
        }
      }),
    )
    return { columns, content, rows: lines.length }
  }, [diff, theme])
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close()
      }}
    >
      <DialogContent
        width={Math.max(1, Math.min(width - 4, viewing ? 108 : 56))}
        paddingY={1}
        gap={1}
      >
        <DialogTitle>{viewing ? 'View diff' : confirmation.title}</DialogTitle>
        {viewing ? (
          error ? (
            <text fg={theme.destructive}>{error}</text>
          ) : !diff ? (
            <Spinner label="Loading diff" />
          ) : (
            <>
              <text>{diff.path}</text>
              {patch ? (
                <ScrollArea
                  focusRing={false}
                  orientation="both"
                  label="Proposed changes"
                  height={Math.max(2, Math.min(patch.rows + 1, height - 12))}
                >
                  <box width={patch.columns + 2} paddingX={1} flexShrink={0}>
                    <text
                      selectable
                      wrapMode="none"
                      width={patch.columns}
                      height={patch.rows}
                      content={patch.content}
                    />
                  </box>
                </ScrollArea>
              ) : (
                <text>No changes.</text>
              )}
            </>
          )
        ) : (
          <text>{confirmation.description}</text>
        )}
        <DialogFooter>
          <Button autoFocus variant="ghost" onPress={close}>
            {viewing ? 'Close' : 'Cancel'}
          </Button>
          {!viewing && (
            <Button
              variant="destructive"
              onPress={() => {
                if (!current()) return
                close()
                confirm()
              }}
            >
              {confirmation.confirmLabel}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
