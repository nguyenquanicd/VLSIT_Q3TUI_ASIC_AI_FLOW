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
import { ApiError } from '../../../../api/error'
import type { DefinitionDocument } from '../../../../api/workflow'
import type { useDefinitions } from '../hooks/use-definitions'
import { useEditorCompletion } from '../hooks/use-editor-completion'
import { useEditorHighlights } from '../hooks/use-editor-highlights'
import { useEditorSyntax } from '../hooks/use-editor-syntax'
import {
  revealWrapCursor,
  useEditorWrap,
  useWrapLayout,
} from '../hooks/use-editor-wrap'
import { workflowFocus } from '../lib/focus-info'
import {
  editorComplete,
  editorIndent,
  editorSave,
  editorWrap,
} from '../lib/keymap'
import { definitionWrites, editorDrafts } from '../utils/editor-drafts'
import { CompanionDialog } from './companion-dialog'
import { CompletionPopup } from './completion-popup'
import { DefinitionConflictDialog } from './definition-conflict-dialog'
import { DefinitionDialog } from './definition-dialog'
import { canToggleWrap, WrapError, WrapToggle } from './wrap-toggle'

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
  const writes = definitionWrites(drafts)
  const [saved] = useState(() => (readOnly ? undefined : drafts.get(doc.path)))
  const [initial] = useState(() => saved?.content ?? doc.content)
  const base = useRef({
    ...doc,
    content: saved?.baseContent ?? doc.content,
    revision: saved?.revision ?? doc.revision,
  })
  const incoming = useRef(doc)
  const disk = useRef(doc)
  const write = useRef(writes.get(doc.path))
  const writable = useRef(!readOnly)
  const [files, setFiles] = useState(false)
  const [actions, setActions] = useState(false)
  const [action, setAction] = useState<{
    kind: 'Duplicate' | 'Delete'
    discard?: DefinitionDocument
  }>()
  useOverlayFocus(actions ? workflowFocus.actions : null)
  const [saving, setSaving] = useState(false)
  const busy = useRef(false)
  const [dirty, setDirty] = useState(
    !doc.revision || initial !== base.current.content,
  )
  const [changedOnDisk, setChangedOnDisk] = useState(false)
  const [conflict, setConflict] = useState<{
    disk: DefinitionDocument
    error: string
    stale?: boolean
  }>()
  const { setFocusInfo } = useFocusInfo()
  const wrap = useEditorWrap()
  const wrapAvailable = canToggleWrap(wrap)
  const focus = useFocusable<TextareaRenderable>({
    id: 'definition-source',
    label: 'Definition source',
    autoFocus: saved?.focused,
    onFocus: () => {
      const draft = drafts.get(base.current.path)
      if (draft?.newFile) draft.focused = true
      setFocusInfo(workflowFocus.editor(readOnly, wrapAvailable))
    },
    onBlur: () => {
      const draft = drafts.get(base.current.path)
      if (draft?.newFile) draft.focused = false
    },
  })
  const props = focus.getFocusProps()
  const editor = props.ref
  const editorContext = useRef({ readOnly, wrapAvailable })
  useLayoutEffect(() => {
    const previous = editorContext.current
    if (
      previous.readOnly === readOnly &&
      previous.wrapAvailable === wrapAvailable
    )
      return
    editorContext.current = { readOnly, wrapAvailable }
    if (editor.current?.focused)
      setFocusInfo(workflowFocus.editor(readOnly, wrapAvailable))
  }, [editor, readOnly, setFocusInfo, wrapAvailable])
  const getEditor = useCallback(() => editor.current, [editor])
  const updateWrapLayout = useWrapLayout(getEditor, wrap.enabled)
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
  const textVersion = useRef(0)
  const [digits, setDigits] = useState(
    () => String(initial.split('\n').length).length,
  )
  const active = useRef(false)
  const replacing = useRef(false)
  const remember = useCallback(
    (content: string, cursor: number) => {
      const file = base.current
      const draft = drafts.get(file.path)
      // Returning to the old base during a save is a later edit to preserve.
      if (
        file.revision &&
        content === file.content &&
        !draft?.deleted &&
        !writes.has(file.path)
      )
        return drafts.delete(file.path)
      drafts.set(file.path, {
        newFile: draft?.newFile,
        baseFile: file.revision ? file : draft?.baseFile,
        deleted: draft?.deleted,
        focused: draft?.focused,
        baseContent: file.content,
        key: file.key,
        content,
        cursor,
        revision: file.revision,
      })
      return false
    },
    [drafts, writes],
  )
  useLayoutEffect(() => {
    const node = editor.current
    if (!node) return
    if (saved) node.cursorOffset = saved.cursor
    active.current = true
    if (saved && !saved.newFile) saved.focused = undefined
    return () => {
      if (!active.current) return
      active.current = false
      if (node.isDestroyed) return
      const draft = drafts.get(base.current.path)
      if (draft?.content === node.plainText) draft.cursor = node.cursorOffset
      if (draft?.newFile) draft.focused = false
    }
  }, [editor, saved, drafts])
  // A workflow refresh can snapshot an intermediate edit before idle. Track
  // whether this edit was published, not whether its text has been seen before.
  const editPublished = useRef(true)
  const highlights = useEditorHighlights(editor, style, () => {
    if (!readOnly && !editPublished.current) {
      editPublished.current = true
      browser.changed()
    }
  })
  const completion = useEditorCompletion(
    editor,
    doc.key.kind,
    readOnly,
    highlights.body,
    highlights.parse,
  )
  function adopt(file: DefinitionDocument) {
    const node = editor.current
    base.current = file
    editPublished.current = true
    if (node && node.plainText !== file.content) {
      const { row, col } = node.logicalCursor
      const { offsetX, offsetY, width, height } = node.editorView.getViewport()
      replacing.current = true
      try {
        node.setText(file.content)
        // A wrapped viewport uses visual rows. Let the cursor reveal itself
        // on reload instead of restoring an offset from a different buffer.
        if (node.wrapMode !== 'none')
          node.editorView.setViewport(0, 0, width, height, false)
        node.setCursor(Math.min(row, node.lineCount - 1), col)
        if (node.wrapMode !== 'none') revealWrapCursor(node)
        else
          node.editorView.setViewport(
            offsetX,
            Math.min(offsetY, Math.max(0, node.lineCount - height)),
            width,
            height,
            false,
          )
      } finally {
        replacing.current = false
      }
      completion.cancel()
      highlights.changed(false)
      node.requestRender()
    }
    setDirty(false)
    setChangedOnDisk(false)
  }
  useLayoutEffect(() => {
    writable.current = !readOnly
    if (
      incoming.current.revision !== doc.revision ||
      incoming.current.content !== doc.content
    )
      disk.current = doc
    incoming.current = doc
    const node = editor.current
    if (!node || base.current.path !== doc.path) return
    const pending = writes.get(doc.path)
    if (pending) write.current = pending
    // A save can complete after navigating away and reopening this editor.
    if (write.current?.result?.path === doc.path)
      base.current = write.current.result
    if (!pending) write.current = undefined
    const deleted = drafts.get(doc.path)?.deleted
    const modified =
      deleted ||
      !base.current.revision ||
      node.plainText !== base.current.content
    if (
      (readOnly || (!modified && !pending)) &&
      (base.current.revision !== disk.current.revision ||
        node.plainText !== disk.current.content)
    ) {
      adopt(disk.current)
      return
    }
    setDirty(modified)
    setChangedOnDisk(
      !readOnly &&
        !!disk.current.revision &&
        (deleted || disk.current.revision !== base.current.revision) &&
        // The workflow event can arrive before our save's response.
        disk.current.content !== pending?.content,
    )
  })
  function save() {
    const node = editor.current
    if (
      !node ||
      readOnly ||
      browser.attachingDraft ||
      busy.current ||
      writes.has(doc.path) ||
      conflict
    )
      return
    const file = base.current
    const deleted = drafts.get(doc.path)?.deleted
    if (
      disk.current.revision &&
      (deleted || disk.current.revision !== file.revision)
    ) {
      setConflict({ disk: disk.current, error: '' })
      return
    }
    if (!deleted && file.revision && node.plainText === file.content) return
    void submit(deleted ? '' : file.revision)
  }
  async function readConflictDisk(file: DefinitionDocument) {
    const readFrom = incoming.current
    const latest = await client.workflow.getDefinition(file.key)
    if (!active.current || !writable.current) return
    if (latest.path !== file.path || latest.readOnly)
      throw Error('The definition is no longer writable at this path.')
    if (incoming.current.revision === readFrom.revision) disk.current = latest
    return disk.current
  }
  async function submit(revision: string, shown?: DefinitionDocument) {
    const node = editor.current
    const { key, path: previousPath } = base.current
    if (
      !node ||
      !writable.current ||
      busy.current ||
      writes.has(previousPath) ||
      key.source.kind === 'site'
    )
      return
    const content = node.plainText
    const recreating = !revision && !!drafts.get(previousPath)?.deleted
    const settled = Promise.withResolvers<void>()
    const operation: NonNullable<typeof write.current> = {
      content,
      settled: settled.promise,
    }
    const before = incoming.current
    write.current = operation
    writes.set(previousPath, operation)
    remember(content, node.cursorOffset)
    editPublished.current = true
    browser.changed()
    busy.current = true
    setSaving(true)
    try {
      const validation = await client.workflow.validateDefinition({
        key,
        content,
      })
      if (!active.current && !drafts.has(previousPath)) return
      if (!writable.current) return
      if (!validation.valid) {
        if (active.current && node.plainText === content) {
          if (shown)
            setConflict({
              disk: shown,
              error:
                validation.diagnostics[0]?.message ?? 'The draft is invalid.',
            })
          else {
            browser.setSaveErrors(validation.diagnostics, { key, content })
            showProblems()
          }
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
      operation.result = next
      writes.delete(previousPath)
      const draft = drafts.get(previousPath)
      drafts.delete(previousPath)
      if (draft && draft.content !== next.content)
        drafts.set(next.path, {
          ...draft,
          newFile: undefined,
          baseFile: next,
          deleted: undefined,
          focused: undefined,
          baseContent: next.content,
          revision: next.revision,
        })
      base.current = next
      if (active.current && !node.isDestroyed) {
        if (incoming.current.revision === before.revision) disk.current = next
        setConflict(undefined)
        editPublished.current = true
        setDirty(node.plainText !== next.content)
      }
      browser.saved(next, previousPath)
    } catch (error) {
      if (!active.current) return
      const message = error instanceof Error ? error.message : String(error)
      const stale =
        (!!revision || recreating) &&
        error instanceof ApiError &&
        error.code === 'CONFLICT'
      if (stale) {
        let latest: DefinitionDocument | undefined
        try {
          latest = await readConflictDisk(base.current)
        } catch {
          // The draft remains recoverable even if the new revision cannot be read.
        }
        if (!active.current || !writable.current) return
        if (shown) {
          setConflict({
            disk: shown,
            stale: true,
            error: latest
              ? 'The disk changed again. Reload, or cancel and save again.'
              : 'The disk changed again. Its latest revision could not be read.',
          })
          return
        }
        if (latest) {
          setConflict({ disk: latest, error: '' })
          return
        }
      }
      if (shown)
        setConflict({
          disk: shown,
          error: message,
        })
      else {
        browser.setSaveErrors(
          [{ severity: 'error', code: 'SAVE_FAILED', message }],
          { key, content },
        )
        showProblems()
      }
    } finally {
      writes.delete(previousPath)
      settled.resolve()
      const draft = drafts.get(previousPath)
      if (
        draft?.revision &&
        !draft.deleted &&
        draft.content === draft.baseContent
      ) {
        drafts.delete(previousPath)
        browser.changed()
      }
      busy.current = false
      if (active.current) setSaving(false)
    }
  }
  async function reload() {
    const node = editor.current
    if (!node || !conflict || busy.current || !writable.current) return
    const shown = conflict
    const previous = base.current
    const content = node.plainText
    const before = incoming.current
    busy.current = true
    setSaving(true)
    try {
      const next = await client.workflow.getDefinition(previous.key)
      if (!active.current || !writable.current || node.isDestroyed) return
      if (node.plainText !== content)
        throw Error('The draft changed while reloading. Try Reload again.')
      if (
        next.path !== previous.path ||
        (incoming.current.revision !== before.revision &&
          incoming.current.revision !== next.revision)
      )
        throw Error('The disk changed while reloading. Try Reload again.')
      drafts.delete(previous.path)
      disk.current = next
      adopt(next)
      setConflict(undefined)
      browser.saved(next, previous.path)
    } catch (error) {
      if (active.current)
        setConflict({
          ...shown,
          error: error instanceof Error ? error.message : String(error),
        })
    } finally {
      busy.current = false
      if (active.current) setSaving(false)
    }
  }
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
      ...(wrapAvailable ? [{ shortcut: editorWrap, run: wrap.activate }] : []),
      ...(readOnly
        ? []
        : [
            { shortcut: editorSave, run: () => void save() },
            { shortcut: editorComplete, run: () => completion.show(true) },
            ...completion.bindings,
          ]),
    ],
    () => !conflict && !!editor.current?.focused,
  )
  function updateViewport() {
    updateWrapLayout()
    const node = editor.current
    const gutter = rail.current
    if (!node || !gutter || !node.width || !node.height) return
    const top = node.scrollY,
      count = node.lineCount
    const layout = `${node.wrapMode}:${node.width}:${textVersion.current}`
    const key = `${top}:${node.height}:${count}:${node.screenX}:${node.screenY}:${layout}`
    if (view.current === key) return
    view.current = key
    const width = String(count).length
    if (width !== digits) queueMicrotask(() => setDigits(width))
    if (node.wrapMode === 'none') {
      gutter.content = Array.from(
        { length: Math.max(0, Math.min(node.height, count - top)) },
        (_, i) => String(top + i + 1).padStart(width),
      ).join('\n')
      highlights.viewport(top, node.height)
    } else {
      // The native editor reports visual rows for the current viewport.
      // Source indices are absolute; the row indices within these arrays are not.
      const { lineSources, lineWraps } = node.editorView.getLineInfo()
      gutter.content = lineSources
        .map((line, i) =>
          lineWraps[i] === 0 ? String(line + 1).padStart(width) : '',
        )
        .join('\n')
      const first = lineSources[0]
      const last = lineSources.at(-1)
      if (first !== undefined && last !== undefined)
        highlights.viewport(first, last - first + 1)
    }
    queueMicrotask(completion.reposition)
  }
  const hasFiles = !!doc.revision && !browser.deletedOnDisk
  const title = `${readOnly ? `${cod.lock} ` : dirty ? '* ' : ''}${doc.key.id}/${doc.key.kind.toUpperCase()}.md`
  return (
    <>
      <box
        flexShrink={0}
        flexDirection="row"
        flexWrap="wrap"
        columnGap={1}
        justifyContent="flex-end"
      >
        <text
          height={1}
          flexGrow={1}
          flexShrink={0}
          flexBasis={Bun.stringWidth(title)}
          maxWidth="100%"
          minWidth={0}
          truncate
          wrapMode="none"
        >
          <strong>{title}</strong>
        </text>
        <box
          flexShrink={0}
          maxWidth="100%"
          flexDirection="row"
          flexWrap="wrap"
          columnGap={1}
          justifyContent="flex-end"
        >
          <WrapToggle
            id="definition-wrap"
            wrap={wrap}
            focusEditor={focus.handle.focus}
            onFocus={() => setFocusInfo(workflowFocus.wrapToggle)}
          />
          {hasFiles && (
            <Button
              id="definition-files"
              variant="ghost"
              paddingX={0}
              onFocus={() => setFocusInfo(workflowFocus.filesTrigger)}
              onPress={() => {
                completion.cancel()
                setFiles(true)
              }}
            >
              Files
            </Button>
          )}
          {!readOnly && (
            <Button
              icon={cod.save}
              variant="ghost"
              disabled={
                !dirty ||
                saving ||
                browser.attachingDraft ||
                writes.has(doc.path)
              }
              onPress={save}
            >
              {saving ? 'Saving...' : 'Save'}
            </Button>
          )}
          {!browser.observer && (
            <DropdownMenu open={actions} onOpenChange={setActions}>
              <DropdownMenuTrigger
                label="Definition actions"
                disabled={saving || writes.has(doc.path)}
              >
                {cod.ellipsis}
              </DropdownMenuTrigger>
              <DropdownMenuContent>
                {!!doc.revision && (
                  <DropdownMenuItem
                    onSelect={() => setAction({ kind: 'Duplicate' })}
                  >
                    Duplicate
                  </DropdownMenuItem>
                )}
                {!readOnly && (
                  <DropdownMenuItem
                    onSelect={() =>
                      setAction({
                        kind: 'Delete',
                        discard: doc.revision ? undefined : doc,
                      })
                    }
                  >
                    {doc.revision ? 'Delete' : 'Discard draft'}
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </box>
      </box>
      <WrapError wrap={wrap} />
      {(browser.deletedOnDisk || changedOnDisk) && (
        <text fg={theme.destructive} height={1} flexShrink={0} wrapMode="none">
          {browser.deletedOnDisk ? 'Deleted on disk' : 'Changed on disk'}
        </text>
      )}
      {files && (
        <CompanionDialog
          definition={doc}
          readOnly={readOnly || !hasFiles}
          close={() => setFiles(false)}
        />
      )}
      {!readOnly && conflict && (
        <DefinitionConflictDialog
          disk={conflict.disk}
          busy={saving}
          error={conflict.error}
          close={() => setConflict(undefined)}
          reload={() => void reload()}
          overwrite={
            conflict.stale
              ? undefined
              : () => void submit(conflict.disk.revision, conflict.disk)
          }
        />
      )}
      {action && (
        <DefinitionDialog
          action={action.kind}
          browser={
            action.discard ? { ...browser, document: action.discard } : browser
          }
          close={() => setAction(undefined)}
          done={(file) => {
            if (action.discard) {
              active.current = false
              browser.discard(action.discard)
            } else if (action.kind === 'Delete') {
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
          syntaxStyle={style}
          backgroundColor="#00000000"
          focusedBackgroundColor="#00000000"
          textColor={theme.foreground}
          focusedTextColor={theme.foreground}
          cursorColor={theme.foreground}
          onContentChange={() => {
            textVersion.current++
            const node = editor.current
            if (!node || !active.current || readOnly || replacing.current)
              return
            editPublished.current = false
            const removedDraft = remember(node.plainText, node.cursorOffset)
            const modified =
              !!drafts.get(doc.path)?.deleted ||
              !base.current.revision ||
              node.plainText !== base.current.content
            setDirty(modified)
            if (
              !modified &&
              (removedDraft || disk.current.revision !== base.current.revision)
            ) {
              editPublished.current = true
              browser.changed()
            }
            highlights.changed()
            completion.show(false)
          }}
          onCursorChange={() => {
            const node = editor.current
            if (!node || readOnly || replacing.current) return
            const draft = drafts.get(base.current.path)
            if (draft) draft.cursor = node.cursorOffset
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
