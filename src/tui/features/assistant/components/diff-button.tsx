import { useState } from 'react'
import { Button } from '@tui/components/ui/button'
import { useProject } from '@tui/features/project/lib/client'
import { useFocusInfo } from '@tui/hooks/use-focus-info'
import type { AssistantConfirmationDiff } from '../../../../api/assistant'
import type { ProjectClient } from '../../../../api/client'
import { useAssistantSubmissionScope } from '../hooks/assistant-submission-scope'
import { assistantFocus } from '../lib/focus-info'
import { DiffDialog } from './confirmation-dialog'

/** View diff and its dialog. The preview does not outlive its connection. */
export function DiffButton({
  label,
  disabled = false,
  load,
}: {
  label: string
  disabled?: boolean
  load: (
    client: ProjectClient,
    signal: AbortSignal,
  ) => Promise<AssistantConfirmationDiff>
}) {
  const client = useProject()
  const scope = useAssistantSubmissionScope()
  const { setFocusInfo } = useFocusInfo()
  const [dialog, setDialog] = useState<{
    owner: typeof scope
    current: () => boolean
  }>()
  const visible =
    dialog?.owner === scope && dialog.current() ? dialog : undefined
  const unavailable = !scope.connected || client.connectionState !== 'connected'
  return (
    <>
      <Button
        variant="secondary"
        focusRing={false}
        disabled={disabled || unavailable}
        onFocus={() => setFocusInfo(assistantFocus.activity('View diff'))}
        onPress={() => {
          const current = scope.reservePreview(client)
          if (current) setDialog({ owner: scope, current })
        }}
      >
        View diff
      </Button>
      {visible && (
        <DiffDialog
          label={label}
          load={(signal) => load(client, signal)}
          current={visible.current}
          close={() =>
            setDialog((opened) => (opened === visible ? undefined : opened))
          }
        />
      )}
    </>
  )
}
