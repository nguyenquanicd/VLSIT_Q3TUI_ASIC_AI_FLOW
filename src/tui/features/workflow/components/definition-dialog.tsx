import { useTerminalDimensions } from '@opentui/react'
import { useEffect, useState } from 'react'
import { Button } from '@tui/components/ui/button'
import { Dialog, DialogContent, DialogTitle } from '@tui/components/ui/dialog'
import { Input } from '@tui/components/ui/input'
import { RadioGroup, RadioGroupItem } from '@tui/components/ui/radio-group'
import { ScrollArea } from '@tui/components/ui/scroll-area'
import { useProject } from '@tui/features/project/lib/client'
import { useOverlayFocus } from '@tui/hooks/use-focus-info'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import type {
  DefinitionDocument,
  DefinitionSummary,
  DuplicateDefinitionRequest,
  WritableDefinitionKey,
} from '../../../../api/workflow'
import type { useDefinitions } from '../hooks/use-definitions'
import { workflowFocus } from '../lib/focus-info'
import { editorDrafts } from '../utils/editor-drafts'

export function DefinitionDialog({
  action,
  browser,
  close,
  done,
}: {
  action: 'New' | 'Duplicate' | 'Delete'
  browser: ReturnType<typeof useDefinitions>
  close: () => void
  done: (doc: DefinitionDocument) => void
}) {
  const client = useProject()
  const theme = useTheme()
  const { document: doc, kind } = browser
  const { width, height } = useTerminalDimensions()
  const deleting = action === 'Delete'
  const discard = deleting && !doc?.revision
  const [root, setRoot] = useState<'project' | 'user'>('project')
  const [id, setId] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [refs, setRefs] = useState<DefinitionSummary[] | undefined>(
    deleting && !discard ? undefined : [],
  )
  useOverlayFocus(workflowFocus.author)
  useEffect(() => {
    if (!deleting || !doc?.revision) return
    let active = true
    void client.workflow.getDefinitionDependents(doc.key).then(
      (rows) => {
        if (active) setRefs(rows)
      },
      (e) => {
        if (active) setError(String(e))
      },
    )
    return () => {
      active = false
    }
  }, [client, deleting, doc])
  const blocked = busy || !refs || !!refs.length || (!deleting && !id.trim())
  async function submit() {
    if (blocked || browser.observer) return
    setError('')
    setBusy(true)
    try {
      if (deleting) {
        if (!doc || doc.readOnly || doc.key.source.kind === 'site') return
        if (!discard)
          await client.workflow.deleteDefinition({
            ...doc.key,
            source: doc.key.source,
          })
        done(doc)
      } else {
        const key: WritableDefinitionKey = {
          kind,
          id: id.trim(),
          source: { kind: root },
        }
        if (!/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(key.id))
          throw Error(
            'Use a single ID with letters, digits, dots, underscores or dashes.',
          )
        if (
          browser.items.some(
            (item) => item.key.id === key.id && item.key.source.kind === root,
          )
        )
          throw Error('ID already exists in this location.')
        if (action === 'New') {
          const content = await client.workflow.getDefinitionTemplate(kind)
          const file = {
            key,
            displayName: key.id,
            path: `draft:${root}/${kind}s/${key.id}/${kind.toUpperCase()}.md`,
            revision: '',
            content: '',
            readOnly: false,
          }
          editorDrafts(client).set(file.path, {
            key,
            content,
            revision: '',
            cursor: 0,
            newFile: file,
          })
          done(file)
        } else if (doc && doc.key.kind === key.kind) {
          const copy = await client.workflow.duplicateDefinition({
            source: doc.key,
            destination: key,
          } as DuplicateDefinitionRequest)
          done(copy)
        }
      }
      close()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      if (deleting && doc && !discard) {
        try {
          setRefs(await client.workflow.getDefinitionDependents(doc.key))
        } catch {
          setRefs(undefined)
        }
      }
    } finally {
      setBusy(false)
    }
  }
  const title = discard ? 'Discard draft' : `${action} ${kind}`
  return (
    <Dialog
      open
      onOpenChange={(v) => {
        if (!v && !busy) close()
      }}
    >
      <DialogContent width={Math.min(width - 2, 56)} paddingY={1} gap={1}>
        <DialogTitle>{title}</DialogTitle>
        {deleting ? (
          <>
            <text>{`${doc?.key.source.kind} / ${doc?.key.id}`}</text>
            {!refs ? (
              <text>Checking references...</text>
            ) : refs.length ? (
              <>
                <text fg={theme.destructive}>Referenced by</text>
                <ScrollArea
                  height={Math.min(refs.length, Math.max(1, height - 12))}
                  label="Dependents"
                >
                  {refs.map((item) => (
                    <text
                      key={JSON.stringify(item.key)}
                    >{`${item.key.source.kind} / ${item.key.kind} / ${item.key.id}`}</text>
                  ))}
                </ScrollArea>
              </>
            ) : (
              <text>
                {discard
                  ? 'Discard this unsaved definition?'
                  : 'Delete this definition and discard any local edits?'}
              </text>
            )}
          </>
        ) : (
          <>
            {action === 'Duplicate' && (
              <text>{`Copy the saved version of ${doc?.key.id}.`}</text>
            )}
            <Input
              label="Definition ID"
              placeholder="Definition ID"
              autoFocus
              value={id}
              onValueChange={setId}
              onSubmit={() => void submit()}
              disabled={busy}
            />
            <RadioGroup
              orientation="horizontal"
              value={root}
              disabled={busy}
              onValueChange={(v) => setRoot(v === 'user' ? 'user' : 'project')}
            >
              <RadioGroupItem label="Project" value="project" />
              <RadioGroupItem label="User" value="user" />
            </RadioGroup>
          </>
        )}
        {error && <text fg={theme.destructive}>{error}</text>}
        <box flexDirection="row" gap={1} justifyContent="flex-end">
          <Button
            variant="ghost"
            autoFocus={deleting}
            disabled={busy}
            onPress={close}
          >
            Cancel
          </Button>
          <Button
            disabled={blocked}
            variant={deleting ? 'destructive' : 'default'}
            onPress={() => void submit()}
          >
            {discard ? 'Discard' : action === 'New' ? 'Open draft' : action}
          </Button>
        </box>
      </DialogContent>
    </Dialog>
  )
}
