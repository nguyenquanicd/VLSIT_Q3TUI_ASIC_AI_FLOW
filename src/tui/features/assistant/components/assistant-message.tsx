import { memo, useMemo, useRef, useState } from 'react'
import { Button } from '@tui/components/ui/button'
import { Spinner } from '@tui/components/ui/spinner'
import { DiagramViewer } from '@tui/features/execution/components/diagram-viewer'
import { stepStatus } from '@tui/features/execution/lib/step-status'
import {
  markdownBlocks,
  renderMarkdown,
} from '@tui/features/execution/utils/markdown'
import { useProject } from '@tui/features/project/lib/client'
import { usePanels } from '@tui/features/shell/hooks/use-panels'
import { cod } from '@tui/lib/ui/nerd-fonts/sets/cod'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import type {
  AssistantOperation,
  AssistantMessage as Message,
} from '../../../../api/assistant'
import type { HeldModelRequest } from '../../../../api/settings'
import { ConfirmationDialog } from './confirmation-dialog'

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
  const client = useProject()
  const { prompt } = usePanels()
  const [dialog, setDialog] = useState<'diff' | 'destructive'>()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const lock = useRef(false)
  const observer = client.info.access === 'read_only'
  const confirmation = state.status === 'confirmation' ? state : undefined
  async function decide(decision: 'confirm' | 'cancel') {
    if (!confirmation || lock.current || observer) return
    lock.current = true
    setPending(true)
    setError('')
    try {
      await client.assistant.confirm(confirmation.confirmationId, decision)
      prompt.current?.focus()
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : 'Could not submit the decision.',
      )
    } finally {
      lock.current = false
      setPending(false)
    }
  }
  const theme = useTheme()
  const user = role === 'user'
  const running = state.status === 'running'
  const blocks = useMemo(() => {
    if (user || !text) return []
    // Keep incomplete diagram fences as code until the turn settles.
    if (running) return [{ offset: 0, text: renderMarkdown(text, theme) }]
    return markdownBlocks(text, theme)
  }, [user, text, theme, running])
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
      {operations?.map((op) => {
        const mark =
          op.status === 'confirmation'
            ? stepStatus.waiting
            : op.status === 'cancelled'
              ? { icon: cod.close, color: theme.mutedForeground }
              : stepStatus[op.status]
        return (
          <box key={op.id} flexShrink={0}>
            {op.status === 'running' ? (
              <Spinner label={op.label} />
            ) : (
              <box flexDirection="row" gap={1}>
                <text fg={mark.color}>{mark.icon}</text>
                <text
                  flexShrink={1}
                  fg={
                    op.status === 'cancelled'
                      ? theme.mutedForeground
                      : theme.foreground
                  }
                >
                  {op.label}
                </text>
              </box>
            )}
            {op.reason && <text fg={theme.destructive}>{op.reason}</text>}
          </box>
        )
      })}
      {status && (
        <text fg={failure ? theme.destructive : theme.mutedForeground}>
          {status}
        </text>
      )}
      {operations?.length && blocks.length > 0 ? (
        <box height={1} flexShrink={0} />
      ) : null}
      {blocks.map((block) =>
        'diagram' in block ? (
          <DiagramViewer
            key={block.offset}
            diagram={block.diagram}
            offset={block.offset}
          />
        ) : (
          <text key={block.offset} selectable content={block.text} />
        ),
      )}
      {confirmation && (
        <box marginTop={operations?.length || text ? 1 : 0} flexShrink={0}>
          <text>
            <strong>{confirmation.title}</strong>
          </text>
          <text>{confirmation.description}</text>
          {error && <text fg={theme.destructive}>{error}</text>}
          <box
            marginTop={1}
            flexDirection="row"
            flexWrap="wrap"
            gap={1}
            justifyContent="flex-end"
          >
            {confirmation.hasDiff && (
              <Button
                variant="secondary"
                focusRing={false}
                disabled={pending}
                onPress={() => setDialog('diff')}
              >
                View diff
              </Button>
            )}
            {!observer && (
              <>
                <Button
                  variant="ghost"
                  focusRing={false}
                  disabled={pending}
                  onPress={() => void decide('cancel')}
                >
                  Cancel
                </Button>
                <Button
                  focusRing={false}
                  disabled={pending}
                  onPress={() =>
                    confirmation.destructive
                      ? setDialog('destructive')
                      : void decide('confirm')
                  }
                >
                  {confirmation.confirmLabel}
                </Button>
              </>
            )}
          </box>
          {dialog && (
            <ConfirmationDialog
              key={confirmation.confirmationId}
              confirmation={confirmation}
              mode={dialog}
              close={() => setDialog(undefined)}
              confirm={() => void decide('confirm')}
            />
          )}
        </box>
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
