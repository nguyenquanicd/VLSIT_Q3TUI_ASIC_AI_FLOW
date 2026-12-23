import type {
  KeyEvent,
  TextareaRenderable,
  TextRenderable,
} from '@opentui/core'
import { useRenderer } from '@opentui/react'
import {
  type Ref,
  useCallback,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { Button } from '@tui/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@tui/components/ui/dropdown-menu'
import { Separator } from '@tui/components/ui/separator'
import { useProject } from '@tui/features/project/lib/client'
import { useFocusInfo, useOverlayFocus } from '@tui/hooks/use-focus-info'
import { useShortcuts } from '@tui/hooks/use-shortcut'
import {
  type FocusableHandle,
  useFocusable,
} from '@tui/lib/ui/focus/use-focusable'
import { cod } from '@tui/lib/ui/nerd-fonts/sets/cod'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import type { DefinitionDocument } from '../../../../api/workflow'
import type { useDefinitions } from '../hooks/use-definitions'
import { useEditorCompletion } from '../hooks/use-editor-completion'
import { useEditorHighlights } from '../hooks/use-editor-highlights'
import { useEditorSyntax } from '../hooks/use-editor-syntax'
import { workflowFocus } from '../lib/focus-info'
import { editorComplete, editorIndent, editorSave } from '../lib/keymap'
import { editorDrafts } from '../utils/editor-drafts'
import { CompletionPopup } from './completion-popup'
import { DefinitionDialog } from './definition-dialog'

export type EditorHandle = FocusableHandle & {
  jump: (line?: number, column?: number) => void
  matchesContent: (expected: string) => boolean
}
export function DefinitionEditor({
  browser,
  showProblems,
  doc,
  readOnly,
  ref,
}: {
  doc: DefinitionDocument
  readOnly: boolean
  browser: ReturnType<typeof useDefinitions>
  showProblems: () => void
  ref: Ref<EditorHandle>
}) {
  const theme = useTheme()
  const style = useEditorSyntax()
  const client = useProject()
  const drafts = editorDrafts(client)
  const [saved] = useState(() => (readOnly ? undefined : drafts.get(doc.path)))
  const [initial] = useState(() => saved?.content ?? doc.content)
  const base = useRef({ ...doc, revision: saved?.revision ?? doc.revision })
  const [actions, setActions] = useState(false)
  const [action, setAction] = useState<'Duplicate' | 'Delete'>()
  useOverlayFocus(actions ? workflowFocus.actions : null)
  const [saving, setSaving] = useState(false)
  const busy = useRef(false)
  const [dirty, setDirty] = useState(!doc.revision || initial !== doc.content)
  const { setFocusInfo } = useFocusInfo()
  const focus = useFocusable<TextareaRenderable>({
    label: 'Definition source',
    onFocus: () => setFocusInfo(workflowFocus.editor(readOnly)),
  })
  const props = focus.getFocusProps()
  const editor = props.ref
  useImperativeHandle(
    ref,
    () => ({
      ...focus.handle,
      matchesContent(expected) {
        const node = editor.current
        return !!node && !node.isDestroyed && node.plainText === expected
      },
      jump(line = 1, column = 1) {
        focus.handle.focus()
        const node = editor.current
        if (node)
          node.setCursor(
            Math.min(node.lineCount - 1, Math.max(0, line - 1)),
            Math.max(0, column - 1),
          )
      },
    }),
    [focus.handle, editor],
  )
  const rail = useRef<TextRenderable>(null)
  const view = useRef('')
  const [digits, setDigits] = useState(
    () => String(initial.split('\n').length).length,
  )
  const active = useRef(false)
  const loading = useRef(true)
  const remember = useCallback(
    (content: string, cursor: number) => {
      const file = base.current
      if (file.revision && content === file.content) drafts.delete(file.path)
      else
        drafts.set(file.path, {
          newFile: file.revision ? undefined : file,
          key: file.key,
          content,
          cursor,
          revision: file.revision,
        })
    },
    [drafts],
  )
  useLayoutEffect(() => {
    const node = editor.current
    if (!node) return
    if (saved) node.cursorOffset = saved.cursor
    active.current = true
    return () => {
      if (!active.current) return
      active.current = false
      if (readOnly || node.isDestroyed) return
      remember(node.plainText, node.cursorOffset)
    }
  }, [editor, readOnly, saved, remember])
  const submitted = useRef<string | undefined>(undefined)
  const highlights = useEditorHighlights(editor, style, (content) => {
    if (readOnly) return
    remember(content, editor.current?.cursorOffset ?? 0)
    setDirty(!base.current.revision || content !== base.current.content)
    if (submitted.current !== content) browser.changed()
    submitted.current = undefined
  })
  async function save() {
    const node = editor.current
    const { key, revision } = base.current
    if (!node || readOnly || busy.current || key.source.kind === 'site') return
    const content = node.plainText
    remember(content, node.cursorOffset)
    submitted.current = content
    browser.changed()
    if (revision && content === base.current.content) {
      setDirty(false)
      return
    }
    busy.current = true
    setSaving(true)
    try {
      const validation = await client.workflow.validateDefinition({
        key,
        content,
      })
      if (!validation.valid) {
        if (active.current && node.plainText === content) {
          browser.setSaveErrors(validation.diagnostics, { key, content })
          showProblems()
        }
        return
      }
      const next = !revision
        ? await client.workflow.createDefinition({
            key: { ...key, source: key.source },
            content,
          })
        : await client.workflow.saveDefinition({
            key: { ...key, source: key.source },
            revision,
            content,
          })
      const previousPath = base.current.path
      if (!revision) {
        const draft = drafts.get(previousPath)
        drafts.delete(previousPath)
        if (draft && draft.content !== content)
          drafts.set(next.path, {
            ...draft,
            newFile: undefined,
            revision: next.revision,
          })
      }
      base.current = next
      if (active.current && !node.isDestroyed) {
        const latest = node.plainText
        remember(latest, node.cursorOffset)
        setDirty(latest !== next.content)
      } else {
        const draft = drafts.get(next.path)
        if (draft?.content === content) drafts.delete(next.path)
        else if (draft) draft.revision = next.revision
      }
      browser.saved(next, previousPath)
    } catch (error) {
      if (active.current) {
        browser.setSaveErrors(
          [
            {
              severity: 'error',
              code: 'SAVE_FAILED',
              message: error instanceof Error ? error.message : String(error),
            },
          ],
          { key, content },
        )
        showProblems()
      }
    } finally {
      busy.current = false
      if (active.current) setSaving(false)
    }
  }
  const completion = useEditorCompletion(
    editor,
    doc.key.kind,
    readOnly,
    highlights.body,
    highlights.parse,
  )
  // Consume plain Tab before the enclosing focus scope moves focus.
  const renderer = useRenderer()
  const tabAction = useRef(completion)
  useLayoutEffect(() => {
    tabAction.current = completion
  })
  useLayoutEffect(() => {
    if (readOnly) return
    function indent(key: KeyEvent) {
      const node = editor.current
      if (
        !node?.focused ||
        key.defaultPrevented ||
        key.name !== editorIndent.key.toLowerCase() ||
        key.ctrl ||
        key.shift ||
        key.meta ||
        key.option ||
        key.eventType === 'release'
      )
        return
      key.preventDefault()
      key.stopPropagation()
      if (tabAction.current.list) return tabAction.current.choose()
      tabAction.current.cancel()
      node.insertText('  ')
    }
    renderer.keyInput.prependListener('keypress', indent)
    return () => {
      renderer.keyInput.off('keypress', indent)
    }
  }, [editor, renderer, readOnly])
  useShortcuts(
    [
      { shortcut: editorSave, run: () => void save() },
      { shortcut: editorComplete, run: () => completion.show(true) },
      ...completion.bindings,
    ],
    () => !readOnly && !!editor.current?.focused,
  )
  function updateViewport() {
    const node = editor.current
    const gutter = rail.current
    if (!node || !gutter || !node.height) return
    const top = node.scrollY,
      count = node.lineCount
    const key = `${top}:${node.height}:${count}`
    if (view.current === key) return
    view.current = key
    const width = String(count).length
    if (width !== digits) queueMicrotask(() => setDigits(width))
    gutter.content = Array.from(
      { length: Math.min(node.height, count - top) },
      (_, i) => String(top + i + 1).padStart(width),
    ).join('\n')
    highlights.viewport(top, node.height)
  }
  return (
    <>
      <box height={1} flexShrink={0} flexDirection="row" gap={1}>
        <text flexGrow={1} minWidth={0} truncate wrapMode="none">
          <strong>{`${readOnly ? `${cod.lock} ` : dirty ? '* ' : ''}${doc.key.id}/${doc.key.kind.toUpperCase()}.md`}</strong>
        </text>
        {!readOnly && (
          <Button
            icon={cod.save}
            variant="ghost"
            disabled={!dirty || saving}
            onPress={() => void save()}
          >
            {saving ? 'Saving...' : 'Save'}
          </Button>
        )}
        {!browser.observer && (
          <DropdownMenu open={actions} onOpenChange={setActions}>
            <DropdownMenuTrigger label="Definition actions" disabled={saving}>
              {cod.ellipsis}
            </DropdownMenuTrigger>
            <DropdownMenuContent>
              {!!doc.revision && (
                <DropdownMenuItem onSelect={() => setAction('Duplicate')}>
                  Duplicate
                </DropdownMenuItem>
              )}
              {!readOnly && (
                <DropdownMenuItem onSelect={() => setAction('Delete')}>
                  {doc.revision ? 'Delete' : 'Discard draft'}
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </box>
      {action && (
        <DefinitionDialog
          action={action}
          browser={browser}
          close={() => setAction(undefined)}
          done={(file) => {
            if (action === 'Delete') {
              active.current = false
              browser.removed(file)
            } else browser.added(file)
          }}
        />
      )}
      <Separator />
      <box
        flexGrow={1}
        minHeight={0}
        flexDirection="row"
        overflow="hidden"
        renderBefore={updateViewport}
      >
        <text
          ref={rail}
          fg={theme.mutedForeground}
          width={digits + 1}
          height="100%"
          wrapMode="none"
          selectable={false}
        />
        <textarea
          {...props}
          onMouseDown={completion.cancel}
          initialValue={initial}
          flexGrow={1}
          minWidth={0}
          height="100%"
          wrapMode="none"
          syntaxStyle={style}
          backgroundColor="#00000000"
          focusedBackgroundColor="#00000000"
          textColor={theme.foreground}
          focusedTextColor={theme.foreground}
          cursorColor={theme.foreground}
          onContentChange={() => {
            if (!active.current || readOnly) return
            if (loading.current) {
              loading.current = false
              if (editor.current?.plainText === initial) return
            }
            submitted.current = undefined
            setDirty(true)
            highlights.changed()
            completion.show(false)
          }}
          onKeyDown={(key) => {
            if (!readOnly) {
              completion.keyDown(key)
              return
            }
            if (
              [
                'left',
                'right',
                'up',
                'down',
                'home',
                'end',
                'pageup',
                'pagedown',
                'tab',
                'escape',
              ].includes(key.name) ||
              ((key.ctrl || key.meta) && ['a', 'c'].includes(key.name))
            )
              return
            key.preventDefault()
            key.stopPropagation()
          }}
          onPaste={(event) => {
            completion.cancel()
            if (readOnly) event.preventDefault()
          }}
        />
      </box>
      {completion.list && (
        <CompletionPopup
          list={completion.list}
          close={completion.close}
          accept={completion.accept}
          select={completion.select}
        />
      )}
    </>
  )
}
