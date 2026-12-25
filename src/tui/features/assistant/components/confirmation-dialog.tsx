import { RGBA, StyledText } from '@opentui/core'
import { useTerminalDimensions } from '@opentui/react'
import { useEffect, useMemo, useRef, useState } from 'react'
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
import { useOverlayFocus } from '@tui/hooks/use-focus-info'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import type { AssistantConfirmationDiff } from '../../../../api/assistant'
import { ApiError } from '../../../../api/error'
import { assistantFocus } from '../lib/focus-info'

/** Previews a proposed or applied change. Closing it decides nothing. */
export function DiffDialog({
  label,
  load,
  current,
  close,
}: {
  label: string
  load: (signal: AbortSignal) => Promise<AssistantConfirmationDiff>
  current: () => boolean
  close: () => void
}) {
  const { width, height } = useTerminalDimensions()
  const theme = useTheme()
  const [diff, setDiff] = useState<AssistantConfirmationDiff | null>()
  const [error, setError] = useState('')
  useOverlayFocus(assistantFocus.diff)
  const read = useRef(load)
  useEffect(() => {
    if (!current()) return
    const controller = new AbortController()
    read.current(controller.signal).then(
      (data) => {
        if (!controller.signal.aborted && current()) setDiff(data)
      },
      (cause) => {
        if (controller.signal.aborted || !current()) return
        if (cause instanceof ApiError && cause.code === 'NOT_FOUND')
          setDiff(null)
        else
          setError(
            cause instanceof Error ? cause.message : 'Unable to load diff.',
          )
      },
    )
    return () => controller.abort()
  }, [current])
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
        width={Math.max(1, Math.min(width - 4, 108))}
        paddingY={1}
        gap={1}
      >
        <DialogTitle>View diff</DialogTitle>
        {error ? (
          <text fg={theme.destructive}>{error}</text>
        ) : diff === null ? (
          <text fg={theme.mutedForeground}>No diff recorded.</text>
        ) : !diff ? (
          <Spinner label="Loading diff" />
        ) : (
          <>
            <text>{diff.path}</text>
            {patch ? (
              <ScrollArea
                focusRing={false}
                orientation="both"
                label={label}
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
        )}
        <DialogFooter>
          <Button autoFocus variant="ghost" onPress={close}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
