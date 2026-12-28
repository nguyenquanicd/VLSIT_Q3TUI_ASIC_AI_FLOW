import { useTerminalDimensions } from '@opentui/react'
import { useLayoutEffect, useRef, useState } from 'react'
import { Button, type ButtonHandle } from '@tui/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@tui/components/ui/dialog'
import { ScrollArea } from '@tui/components/ui/scroll-area'
import { useOverlayFocus } from '@tui/hooks/use-focus-info'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import type { DefinitionDocument } from '../../../../api/workflow'
import { useCompanions } from '../hooks/use-companions'
import { workflowFocus } from '../lib/focus-info'
import { CompanionEditor } from './companion-editor'

export function CompanionDialog({
  definition,
  readOnly,
  close,
}: {
  definition: DefinitionDocument
  readOnly: boolean
  close: () => void
}) {
  const { width, height } = useTerminalDimensions()
  const theme = useTheme()
  const { key } = definition
  const locked = readOnly || key.source.kind === 'site'
  const { list, reload, updatePath } = useCompanions(key)
  const [selection, setSelection] = useState<{ path: string | null }>()
  const closeButton = useRef<ButtonHandle>(null)
  const newButton = useRef<ButtonHandle>(null)
  const rows = useRef(new Map<string, ButtonHandle>())
  const returnTo = useRef<typeof selection>(undefined)
  useLayoutEffect(() => {
    if (selection || !returnTo.current) return
    const { path } = returnTo.current
    returnTo.current = undefined
    // Closing the discard confirmation also unmounts its editor scope.
    const trigger = path === null ? newButton.current : rows.current.get(path)
    const target = trigger ?? closeButton.current
    target?.focus()
  }, [selection])
  useOverlayFocus(workflowFocus.files)

  function closeEditor() {
    returnTo.current = selection
    setSelection(undefined)
  }

  function refresh() {
    closeButton.current?.focus()
    reload()
  }

  return (
    <Dialog open onOpenChange={(open) => !open && close()}>
      <DialogContent width={Math.min(width - 2, 62)} outsideDismiss={false}>
        <DialogHeader>
          <DialogTitle>Definition files</DialogTitle>
          <text fg={theme.mutedForeground} truncate wrapMode="none">
            {`${key.kind} / ${key.id}${locked ? ' (read-only)' : ''}`}
          </text>
        </DialogHeader>
        {list.status === 'loading' ? (
          <text>Loading files...</text>
        ) : list.status === 'failed' ? (
          <text fg={theme.destructive}>
            {`Could not list files: ${list.error}`}
          </text>
        ) : list.paths.length === 0 ? (
          <text>No companion files.</text>
        ) : (
          <ScrollArea
            height={Math.min(list.paths.length, Math.max(1, height - 9), 12)}
            focusable={false}
            label="Companion files"
          >
            <box paddingX={1}>
              {list.paths.map((path) => (
                <Button
                  key={path}
                  ref={(button) => {
                    if (button) rows.current.set(path, button)
                    else rows.current.delete(path)
                  }}
                  width="100%"
                  variant="ghost"
                  paddingX={0}
                  onPress={() => setSelection({ path })}
                >
                  {path}
                </Button>
              ))}
            </box>
          </ScrollArea>
        )}
        <box
          flexDirection="row"
          flexWrap="wrap"
          gap={1}
          justifyContent="flex-end"
        >
          <Button
            id="companion-list-close"
            ref={closeButton}
            variant="ghost"
            autoFocus
            onPress={close}
          >
            Close
          </Button>
          {list.status === 'failed' && <Button onPress={refresh}>Retry</Button>}
          {list.status === 'ready' && (
            <>
              <Button variant="secondary" onPress={refresh}>
                Refresh
              </Button>
              {!locked && (
                <Button
                  ref={newButton}
                  onPress={() => setSelection({ path: null })}
                >
                  New
                </Button>
              )}
            </>
          )}
        </box>
        {selection && (
          <CompanionEditor
            definition={key}
            path={selection.path}
            readOnly={locked}
            close={closeEditor}
            saved={(path) => updatePath(path, true)}
            deleted={(path) => {
              updatePath(path, false)
              closeEditor()
            }}
          />
        )}
      </DialogContent>
    </Dialog>
  )
}
