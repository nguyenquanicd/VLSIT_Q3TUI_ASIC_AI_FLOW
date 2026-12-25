import { useState } from 'react'
import { Spinner } from '@tui/components/ui/spinner'
import { stepStatus } from '@tui/features/execution/lib/step-status'
import { useFocusInfo } from '@tui/hooks/use-focus-info'
import { cod } from '@tui/lib/ui/nerd-fonts/sets/cod'
import { Pressable } from '@tui/lib/ui/pressable'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import type { AssistantOperation } from '../../../../api/assistant'
import { groupLabel, groupStatus } from '../lib/activity'
import { assistantFocus } from '../lib/focus-info'
import { DiffButton } from './diff-button'
import { OperationOutput } from './operation-output'

function Header({
  label,
  status,
  open,
  toggle,
}: {
  label: string
  status: AssistantOperation['status']
  open?: boolean
  toggle?: () => void
}) {
  const theme = useTheme()
  const { setFocusInfo } = useFocusInfo()
  const mark =
    status === 'running'
      ? undefined
      : status === 'confirmation'
        ? stepStatus.waiting
        : status === 'cancelled'
          ? { icon: cod.close, color: theme.mutedForeground }
          : stepStatus[status]
  const content = (
    <box flexDirection="row" gap={1} flexShrink={1} minWidth={0}>
      <text selectable={false} flexShrink={0} fg={theme.mutedForeground}>
        {toggle ? (open ? cod.chevron_down : cod.chevron_right) : ' '}
      </text>
      {mark ? (
        <>
          <text flexShrink={0} fg={mark.color}>
            {mark.icon}
          </text>
          <text
            flexShrink={1}
            selectable={false}
            fg={
              status === 'cancelled' ? theme.mutedForeground : theme.foreground
            }
          >
            {label}
          </text>
        </>
      ) : (
        <Spinner label={label} />
      )}
    </box>
  )
  if (!toggle) return content
  return (
    <Pressable
      label={label}
      paddingX={0}
      focusRing={false}
      onFocus={() => setFocusInfo(assistantFocus.activity(label))}
      onPress={toggle}
    >
      {content}
    </Pressable>
  )
}

function OperationRow({ operation }: { operation: AssistantOperation }) {
  const theme = useTheme()
  const [open, setOpen] = useState(false)
  const { id, detail, hasOutput, hasDiff, reason } = operation
  const expandable = !!detail || hasOutput
  return (
    <box flexShrink={0}>
      <box flexDirection="row" flexWrap="wrap" columnGap={1}>
        <Header
          label={operation.label}
          status={operation.status}
          open={open}
          toggle={expandable ? () => setOpen((value) => !value) : undefined}
        />
        {hasDiff && (
          <DiffButton
            label="Applied changes"
            load={(client, signal) =>
              client.assistant.getOperationDiff(id, { signal })
            }
          />
        )}
      </box>
      {reason && (
        <box paddingLeft={4}>
          <text fg={theme.destructive}>{reason}</text>
        </box>
      )}
      {open && expandable && (
        <box paddingLeft={4} flexShrink={0}>
          {detail && (
            <text selectable fg={theme.mutedForeground}>
              {detail}
            </text>
          )}
          {hasOutput && <OperationOutput operation={operation} />}
        </box>
      )}
    </box>
  )
}

/** One operation, or consecutive reads and searches behind one summary row. */
export function ActivityRow({
  operations,
}: {
  operations: AssistantOperation[]
}) {
  const theme = useTheme()
  const [open, setOpen] = useState(false)
  const [first] = operations
  if (!first) return null
  if (operations.length === 1) return <OperationRow operation={first} />
  return (
    <box flexShrink={0}>
      <Header
        label={groupLabel(operations)}
        status={groupStatus(operations)}
        open={open}
        toggle={() => setOpen((value) => !value)}
      />
      {open ? (
        <box paddingLeft={2} flexShrink={0}>
          {operations.map((operation) => (
            <OperationRow key={operation.id} operation={operation} />
          ))}
        </box>
      ) : (
        operations.map(
          (operation) =>
            operation.reason && (
              <box key={operation.id} paddingLeft={4}>
                <text fg={theme.destructive}>{operation.reason}</text>
              </box>
            ),
        )
      )}
    </box>
  )
}
