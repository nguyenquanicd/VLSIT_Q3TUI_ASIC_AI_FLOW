import { useEffect, useRef, useState } from 'react'
import { Button, type ButtonHandle } from '@tui/components/ui/button'
import {
  ScrollArea,
  type ScrollAreaHandle,
} from '@tui/components/ui/scroll-area'
import { Spinner } from '@tui/components/ui/spinner'
import { useProject } from '@tui/features/project/lib/client'
import { useFocusInfo } from '@tui/hooks/use-focus-info'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import { useBoxSize } from '@tui/lib/ui/use-box-size'
import type { AssistantOperation } from '../../../../api/assistant'
import { ApiError } from '../../../../api/error'
import { assistantFocus } from '../lib/focus-info'

const visibleRows = 10

interface Output {
  text: string
  next?: number
  truncated: boolean
  loading: boolean
  error?: string
}

const empty: Output = { text: '', truncated: false, loading: true }

/** Recorded output of one operation, loaded while its row is expanded. */
export function OperationOutput({
  operation,
}: {
  operation: AssistantOperation
}) {
  const client = useProject()
  const theme = useTheme()
  const { setFocusInfo } = useFocusInfo()
  const [output, setOutput] = useState(empty)
  const request = useRef<AbortController>(null)
  const scroll = useRef<ScrollAreaHandle>(null)
  const more = useRef<ButtonHandle>(null)
  const size = useBoxSize()
  const { id, status } = operation

  async function load(offset: number, previous: string) {
    request.current?.abort()
    const controller = new AbortController()
    request.current = controller
    const { signal } = controller
    setOutput((old) => ({ ...old, loading: true, error: undefined }))
    try {
      const page = await client.assistant.getOperationOutput(
        id,
        { offset },
        { signal },
      )
      if (signal.aborted) return
      setOutput({
        text: previous + page.text,
        next: page.nextOffset,
        truncated: page.truncated,
        loading: false,
      })
    } catch (cause) {
      if (signal.aborted) return
      if (cause instanceof ApiError && cause.code === 'NOT_FOUND')
        setOutput({ text: previous, truncated: false, loading: false })
      else
        setOutput((old) => ({
          ...old,
          loading: false,
          error:
            cause instanceof Error ? cause.message : 'Unable to load output.',
        }))
    }
  }

  // Output can grow until the operation settles, so a new status reads again.
  // biome-ignore lint/correctness/useExhaustiveDependencies: load is bound to the operation and client listed here.
  useEffect(() => {
    void load(0, '')
    return () => request.current?.abort()
  }, [client, id, status])

  const columns = Math.max(1, size.width - 2)
  const shown = output.text.replace(/\n$/, '').replaceAll('\t', '    ')
  const rows = shown
    .split('\n')
    .reduce(
      (total, line) =>
        total + Math.max(1, Math.ceil(Bun.stringWidth(line) / columns)),
      0,
    )
  return (
    <box
      ref={size.ref}
      onSizeChange={size.onSizeChange}
      renderBefore={size.renderBefore}
      width="100%"
      flexShrink={0}
    >
      {output.text && size.width > 0 ? (
        <ScrollArea
          ref={scroll}
          focusRing={false}
          label="Operation output"
          height={Math.min(visibleRows, rows)}
        >
          <text
            selectable
            wrapMode="char"
            width={columns}
            flexShrink={0}
            fg={theme.foreground}
          >
            {shown}
          </text>
        </ScrollArea>
      ) : (
        !output.text &&
        !output.loading &&
        !output.error && (
          <text fg={theme.mutedForeground}>No output recorded.</text>
        )
      )}
      {output.truncated && output.next === undefined && (
        <text fg={theme.mutedForeground}>
          Output was cut. The rest was not recorded.
        </text>
      )}
      {output.error && <text fg={theme.destructive}>{output.error}</text>}
      {output.loading && <Spinner label="Loading output" />}
      {(output.next !== undefined || output.error) && (
        <Button
          ref={more}
          variant="secondary"
          focusRing={false}
          onFocus={() =>
            setFocusInfo(
              assistantFocus.activity(output.error ? 'Retry' : 'Load more'),
            )
          }
          onPress={() => {
            if (output.loading) return
            // The button leaves after the last page. Keep focus in the output.
            scroll.current?.focus()
            void load(output.next ?? 0, output.next ? output.text : '')
          }}
        >
          {output.error ? 'Retry' : 'Load more'}
        </Button>
      )}
    </box>
  )
}
