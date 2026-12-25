import { memo, useMemo } from 'react'
import { Button } from '@tui/components/ui/button'
import { DiagramViewer } from '@tui/features/execution/components/diagram-viewer'
import {
  markdownBlocks,
  renderMarkdown,
} from '@tui/features/execution/utils/markdown'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import type {
  AssistantOperation,
  AssistantMessage as Message,
} from '../../../../api/assistant'
import type { HeldModelRequest } from '../../../../api/settings'
import { replyParts } from '../lib/activity'
import { ActivityRow } from './activity-row'
import { PermissionRequest } from './permission-request'

const replyLabels: Partial<Record<Message['state']['status'], string>> = {
  failed: 'Failed',
  rejected: 'Rejected',
  held: 'Held',
  stopped: 'Stopped',
}

export const AssistantMessage = memo(function AssistantMessage({
  role,
  text,
  state,
  operations,
  recovery,
}: Pick<Message, 'role' | 'text' | 'state'> & {
  operations?: AssistantOperation[]
  recovery?: {
    disabled: boolean
    run(request: HeldModelRequest): void
    focus(label: string): void
  }
}) {
  const confirmation = state.status === 'confirmation' ? state : undefined
  const theme = useTheme()
  const user = role === 'user'
  const running = state.status === 'running'
  const parts = useMemo(() => {
    if (user) return []
    return replyParts(text, operations).map((part) =>
      part.kind === 'activity'
        ? part
        : {
            ...part,
            // Keep incomplete diagram fences as code until the turn settles.
            blocks: running
              ? [{ offset: 0, text: renderMarkdown(part.text.trim(), theme) }]
              : markdownBlocks(part.text, theme),
          },
    )
  }, [user, text, operations, theme, running])
  if (user)
    return (
      <box flexShrink={0} alignItems="flex-end" marginBottom={1}>
        <box maxWidth="85%" paddingX={1} backgroundColor={theme.muted}>
          <text selectable>{text}</text>
        </box>
        {state.status === 'queued' && (
          <text fg={theme.mutedForeground}>Queued</text>
        )}
      </box>
    )
  if (state.status === 'queued') return null
  const held = state.status === 'held' ? state.request : undefined
  const action =
    held &&
    {
      retry: 'Retry',
      reconnect: 'Reconnect',
      select_model: 'Select model',
      wait: '',
    }[held.action]
  const failure = state.status === 'failed' || state.status === 'rejected'
  const status =
    replyLabels[state.status] ??
    (running &&
      !text &&
      !operations?.some((op) => op.status === 'running') &&
      'Working...')
  return (
    <box flexShrink={0} marginBottom={1}>
      <box flexShrink={0} gap={1}>
        {parts.map((part) =>
          part.kind === 'activity' ? (
            <box key={part.rows[0]?.[0]?.id} flexShrink={0}>
              {part.rows.map((row) => (
                <ActivityRow key={row[0]?.id} operations={row} />
              ))}
            </box>
          ) : (
            <box key={`text-${part.offset}`} flexShrink={0}>
              {part.blocks.map((block) =>
                'diagram' in block ? (
                  <DiagramViewer
                    key={block.offset}
                    diagram={block.diagram}
                    offset={part.offset + block.offset}
                  />
                ) : (
                  <text key={block.offset} selectable content={block.text} />
                ),
              )}
            </box>
          ),
        )}
      </box>
      {status && (
        <text fg={failure ? theme.destructive : theme.mutedForeground}>
          {status}
        </text>
      )}
      {confirmation && (
        <PermissionRequest
          key={confirmation.confirmationId}
          request={confirmation}
          spaced={parts.length > 0}
        />
      )}
      {failure && operations?.at(-1)?.reason !== state.reason && (
        <text fg={theme.destructive}>{state.reason}</text>
      )}
      {held && (
        <box flexShrink={0} alignItems="flex-start">
          <text>{held.reason}</text>
          {held.connectionId && (
            <text fg={theme.mutedForeground}>
              Connection: {held.connectionId}
            </text>
          )}
          {held.model && (
            <text fg={theme.mutedForeground}>
              Model:{' '}
              {held.model.startsWith(`${held.connectionId}/`)
                ? held.model.slice(held.connectionId.length + 1)
                : held.model}
            </text>
          )}
          {held.quotaResetAt && (
            <text>
              Quota resets: {new Date(held.quotaResetAt).toLocaleString()}
            </text>
          )}
          {held.retryAt && held.action === 'wait' && (
            <text>Next retry: {new Date(held.retryAt).toLocaleString()}</text>
          )}
          {held.action === 'wait' && !held.retryAt && (
            <text fg={theme.mutedForeground}>Waiting to resume</text>
          )}
          {action && recovery && (
            <box marginTop={1}>
              <Button
                variant="secondary"
                focusRing={false}
                disabled={recovery.disabled}
                onFocus={() => recovery.focus(action)}
                onPress={() => recovery.run(held)}
              >
                {action}
              </Button>
            </box>
          )}
        </box>
      )}
    </box>
  )
})
