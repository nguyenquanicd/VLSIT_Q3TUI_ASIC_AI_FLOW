import { useTerminalDimensions } from '@opentui/react'
import { useEffect, useRef, useState } from 'react'
import { Button } from '@tui/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@tui/components/ui/dialog'
import { Input } from '@tui/components/ui/input'
import { Textarea } from '@tui/components/ui/textarea'
import { useProject } from '@tui/features/project/lib/client'
import { useOverlayFocus } from '@tui/hooks/use-focus-info'
import { useShortcut } from '@tui/hooks/use-shortcut'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import { ApiError } from '../../../../api/error'
import type { CompanionDocument, DefinitionKey } from '../../../../api/workflow'
import { companionError } from '../hooks/use-companions'
import { workflowFocus } from '../lib/focus-info'
import { editorSave } from '../lib/keymap'

export function CompanionEditor({
  definition,
  path,
  readOnly,
  close,
  saved,
  deleted,
}: {
  definition: DefinitionKey
  path: string | null
  readOnly: boolean
  close: () => void
  saved: (path: string) => void
  deleted: (path: string) => void
}) {
  const { workflow } = useProject()
  const { width, height } = useTerminalDimensions()
  const theme = useTheme()
  const source = useRef(definition).current
  const [document, setDocument] = useState<CompanionDocument>()
  const [relative, setRelative] = useState(path ?? '')
  const [content, setContent] = useState('')
  const [loadError, setLoadError] = useState('')
  const [writeError, setWriteError] = useState('')
  const [confirm, setConfirm] = useState<'Delete' | 'Discard'>()
  const [operation, setOperation] = useState<'Saving' | 'Deleting'>()
  const pending = useRef(false)
  const lifetime = useRef<AbortController | null>(null)
  useEffect(() => {
    const request = new AbortController()
    lifetime.current = request
    if (path !== null) {
      void workflow
        .getCompanion({ key: source, path }, { signal: request.signal })
        .then(
          (file) => {
            if (request.signal.aborted) return
            setContent(file.content)
            setDocument(file)
          },
          (error) => {
            if (!request.signal.aborted) setLoadError(companionError(error))
          },
        )
    }
    return () => request.abort()
  }, [workflow, path, source])

  const ready = path === null || !!document
  const locked =
    readOnly || !!document?.readOnly || source.source.kind === 'site'
  const dirty =
    ready && (document ? content !== document.content : !!(relative || content))
  const canSave = !locked && dirty && !!relative && !operation
  const canDelete = !locked && !!document && !operation
  useOverlayFocus(workflowFocus.companion(canSave))

  function leave() {
    if (pending.current) return
    if (dirty) setConfirm('Discard')
    else close()
  }

  async function mutate(action: 'Saving' | 'Deleting') {
    const alive = lifetime.current?.signal
    if (
      !alive ||
      alive.aborted ||
      pending.current ||
      source.source.kind === 'site' ||
      (action === 'Saving' ? !canSave : !canDelete || !document)
    )
      return
    const key = { ...source, source: source.source }
    pending.current = true
    setWriteError('')
    setOperation(action)
    try {
      if (action === 'Deleting' && document) {
        await workflow.deleteCompanion({
          key,
          path: document.path,
          revision: document.revision,
        })
        if (!alive.aborted) deleted(document.path)
      } else {
        const file = await workflow.saveCompanion({
          key,
          path: relative,
          content,
          revision: document?.revision ?? null,
        })
        if (alive.aborted) return
        setDocument(file)
        setRelative(file.path)
        setContent(file.content)
        saved(file.path)
      }
    } catch (error) {
      if (alive.aborted) return
      const message = companionError(error)
      setWriteError(
        error instanceof ApiError && error.code === 'CONFLICT'
          ? `${message} ${
              document
                ? 'Reopen the file to read the current version.'
                : 'Use another relative path or open the existing file.'
            }`
          : message,
      )
    } finally {
      pending.current = false
      if (!alive.aborted) setOperation(undefined)
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && leave()}>
      <DialogContent width={Math.min(width - 2, 72)} outsideDismiss={false}>
        <DialogHeader>
          <DialogTitle>
            {document || path !== null
              ? 'Companion file'
              : 'New companion file'}
          </DialogTitle>
          {(document || path !== null) && (
            <text truncate wrapMode="none">
              {`${dirty ? '* ' : ''}${document?.path ?? path}`}
            </text>
          )}
          {locked && <text fg={theme.mutedForeground}>Read-only</text>}
        </DialogHeader>
        {!ready ? (
          loadError ? (
            <text
              fg={theme.destructive}
            >{`Could not open file: ${loadError}`}</text>
          ) : (
            <text>Loading file...</text>
          )
        ) : (
          <>
            {!document && (
              <box>
                <text>Relative path</text>
                <Input
                  id="companion-path"
                  label="Relative path"
                  placeholder="notes/example.txt"
                  autoFocus
                  value={relative}
                  readOnly={locked || !!operation}
                  onValueChange={setRelative}
                />
              </box>
            )}
            <Textarea
              id="companion-content"
              label="Companion text"
              autoFocus={!!document}
              height={Math.min(16, Math.max(2, height - (document ? 10 : 12)))}
              value={content}
              readOnly={locked || !!operation}
              onValueChange={setContent}
            />
          </>
        )}
        {writeError && <text fg={theme.destructive}>{writeError}</text>}
        {operation && <text>{`${operation} file...`}</text>}
        <box
          flexDirection="row"
          flexWrap="wrap"
          gap={1}
          justifyContent="flex-end"
        >
          <Button variant="ghost" onPress={leave}>
            Back
          </Button>
          {canDelete && (
            <Button
              id="companion-request-delete"
              variant="secondary"
              onPress={() => setConfirm('Delete')}
            >
              Delete
            </Button>
          )}
          {ready && !locked && (
            <Button disabled={!canSave} onPress={() => void mutate('Saving')}>
              Save
            </Button>
          )}
        </box>
        <SaveShortcut
          save={canSave ? () => void mutate('Saving') : undefined}
        />
        {confirm && (
          <ConfirmCompanion
            action={confirm}
            path={relative}
            dirty={dirty}
            cancel={() => setConfirm(undefined)}
            accept={() => {
              setConfirm(undefined)
              if (confirm === 'Discard') close()
              else void mutate('Deleting')
            }}
          />
        )}
      </DialogContent>
    </Dialog>
  )
}

// Bind inside the editor's TCN scope, not the covered file list or confirmation.
function SaveShortcut({ save }: { save?: () => void }) {
  useShortcut(editorSave, save)
  return null
}

function ConfirmCompanion({
  action,
  path,
  dirty,
  cancel,
  accept,
}: {
  action: 'Delete' | 'Discard'
  path: string
  dirty: boolean
  cancel: () => void
  accept: () => void
}) {
  const { width } = useTerminalDimensions()
  useOverlayFocus(workflowFocus.confirmCompanion(`${action} file`))
  return (
    <Dialog open onOpenChange={(open) => !open && cancel()}>
      <DialogContent width={Math.min(width - 2, 54)} outsideDismiss={false}>
        <DialogHeader>
          <DialogTitle>{`${action} file`}</DialogTitle>
        </DialogHeader>
        <text>{path || 'Untitled companion file'}</text>
        <text>
          {action === 'Discard'
            ? 'Discard the unsaved changes?'
            : dirty
              ? 'Delete this file and discard its unsaved changes?'
              : 'Delete this file from the definition directory?'}
        </text>
        <box flexDirection="row" gap={1} justifyContent="flex-end">
          <Button
            id="companion-confirm-cancel"
            variant="ghost"
            autoFocus
            onPress={cancel}
          >
            Cancel
          </Button>
          <Button variant="destructive" onPress={accept}>
            {action}
          </Button>
        </box>
      </DialogContent>
    </Dialog>
  )
}
