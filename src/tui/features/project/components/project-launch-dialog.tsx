import { useTerminalDimensions } from '@opentui/react'
import { useLayoutEffect, useRef, useState } from 'react'
import { Button } from '@tui/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@tui/components/ui/dialog'
import { Input } from '@tui/components/ui/input'
import { useOverlayFocus } from '@tui/hooks/use-focus-info'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import { projectFocus } from '../lib/focus-info'
import { type ProjectAction, useProjectSwitch } from '../lib/project-switch'

export function ProjectLaunchDialog({
  action,
  onClose,
}: {
  action: ProjectAction
  onClose: () => void
}) {
  const owner = useProjectSwitch()
  const { width } = useTerminalDimensions()
  const theme = useTheme()
  const [path, setPath] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const submitting = useRef(false)
  const live = useRef(false)
  const title = action === 'new' ? 'New Project' : 'Open Project'
  const submitLabel = action === 'new' ? 'Create Project' : 'Open Project'
  useOverlayFocus(projectFocus.launch(title))
  useLayoutEffect(() => {
    live.current = true
    return () => {
      live.current = false
    }
  }, [])
  async function submit() {
    if (!owner || submitting.current || !path.trim()) return
    submitting.current = true
    setBusy(true)
    setError('')
    try {
      await owner.open(action, path)
      if (live.current) onClose()
    } catch (cause) {
      if (live.current)
        setError(
          cause instanceof Error ? cause.message : 'Could not open project.',
        )
    } finally {
      submitting.current = false
      if (live.current) setBusy(false)
    }
  }
  function cancel() {
    if (!submitting.current) onClose()
  }
  return (
    <Dialog open onOpenChange={(open) => !open && cancel()}>
      <DialogContent
        width={Math.max(1, Math.min(70, width - 4))}
        gap={1}
        paddingY={1}
        showCloseButton={!busy}
      >
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            Enter an absolute directory path or one relative to the current
            project.
          </DialogDescription>
        </DialogHeader>
        <box flexDirection="column" gap={1}>
          <text>Project directory</text>
          <Input
            id="project-directory"
            label="Project directory"
            autoFocus
            readOnly={busy}
            invalid={!!error}
            value={path}
            onValueChange={(value) => {
              setPath(value)
              setError('')
            }}
            onSubmit={() => void submit()}
          />
        </box>
        {error && <text fg={theme.destructive}>{error}</text>}
        <DialogFooter>
          <Button variant="ghost" disabled={busy} onPress={cancel}>
            Cancel
          </Button>
          <Button disabled={busy || !path.trim()} onPress={() => void submit()}>
            {busy ? 'Working…' : submitLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
