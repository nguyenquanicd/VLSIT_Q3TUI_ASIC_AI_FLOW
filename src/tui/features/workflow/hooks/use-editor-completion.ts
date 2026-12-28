import type { KeyEvent, TextareaRenderable } from '@opentui/core'
import { type RefObject, useEffect, useRef, useState } from 'react'
import { useProject } from '@tui/features/project/lib/client'
import { useOverlayFocus } from '@tui/hooks/use-focus-info'
import { treeNavigation } from '@tui/lib/keymap'
import type { DefinitionKind } from '../../../../api/workflow'
import type { Suggestions } from '../components/completion-popup'
import { workflowFocus } from '../lib/focus-info'
import { completionCatalog, resolveCompletion } from '../utils/completion-data'
import {
  type Completion,
  completions,
  completionWord,
  ranked,
} from '../utils/definition-completions'
import { editorIndentation } from '../utils/editor-indent'

function popupPosition(node: TextareaRenderable) {
  const { visualCol, visualRow } = node.visualCursor
  return { x: node.screenX + visualCol, y: node.screenY + visualRow }
}

export function useEditorCompletion(
  editor: RefObject<TextareaRenderable | null>,
  kind: DefinitionKind,
  readOnly: boolean,
  body: RefObject<number | undefined>,
  parse: (text: string) => Promise<unknown>,
) {
  const client = useProject()
  const [list, set] = useState<Suggestions>()
  const sources = useRef<ReturnType<typeof completionCatalog> | undefined>(
    undefined,
  )
  const epoch = useRef(0)
  const suppressed = useRef(true)
  const context = useRef<
    | {
        row: number
        count: number
        start: string
        result: Completion | Promise<Completion> | undefined
      }
    | undefined
  >(undefined)
  useEffect(
    () =>
      client.subscribe((event) => {
        if (
          event.type === 'connection.changed' ||
          (event.type === 'project.changed' &&
            event.areas.some(
              (area) => area === 'workflow' || area === 'settings',
            ))
        ) {
          epoch.current++
          context.current = undefined
          set(undefined)
          sources.current = undefined
        }
      }),
    [client],
  )
  useOverlayFocus(list ? workflowFocus.completion : null)
  useEffect(() => {
    const node = editor.current
    function reset() {
      epoch.current++
      set(undefined)
      context.current = undefined
    }
    node?.on('blur', reset)
    return () => {
      epoch.current++
      node?.off('blur', reset)
    }
  }, [editor])
  function close() {
    epoch.current++
    set(undefined)
  }
  function cancel() {
    suppressed.current = true
    context.current = undefined
    close()
  }
  function keyDown(key: KeyEvent) {
    if (key.defaultPrevented) return
    const node = editor.current
    if (
      node &&
      key.name === 'return' &&
      !key.ctrl &&
      !key.meta &&
      !key.shift &&
      !node.hasSelection()
    ) {
      cancel()
      const { row, col } = node.logicalCursor
      const line = node.editBuffer.getTextRangeByCoords(row, 0, row, col)
      const before =
        row > 0 && (!body.current || row < body.current)
          ? node.editBuffer.getTextRangeByCoords(0, 0, row, col)
          : ''
      const yaml =
        before.startsWith('---\n') && !/\n---[ \t]*(?:\n|$)/.test(before)
      const indent = editorIndentation(kind, line, yaml ? before : undefined)
      key.preventDefault()
      node.insertText(`\n${indent}`)
      if (
        yaml &&
        (/:\s*$/.test(line) ||
          indent.endsWith('- ') ||
          (/^\s*[\w.-]+:\s+\S/.test(line) && indent))
      )
        queueMicrotask(() => {
          if (editor.current?.focused) show(true)
        })
      return
    }
    suppressed.current = key.ctrl || key.meta || key.name === 'return'
    if (
      suppressed.current ||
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
      ].includes(key.name)
    )
      cancel()
  }
  function show(manual: boolean) {
    if (!manual && suppressed.current) return
    const ticket = ++epoch.current
    const node = editor.current
    if (!node?.focused || readOnly || node.hasSelection()) return close()
    const { row, col } = node.logicalCursor
    const offset = node.cursorOffset
    if (
      !row ||
      col > 1024 ||
      (row > 64 && body.current !== undefined && row > body.current)
    )
      return close()
    const line = node.editBuffer.getTextRangeByCoords(row, 0, row, col)
    if (
      !manual &&
      !(list && line === context.current?.start) &&
      !/[\w.$/-]$|(?:[:[,]|^\s*-)\s+$|\[$/.test(line)
    )
      return close()
    const prefix = line.match(completionWord.prefix)?.[0] ?? ''
    const start = line.slice(0, line.length - prefix.length)
    if (start.includes('#')) return close()
    let cached = context.current
    if (
      manual ||
      !cached ||
      cached.row !== row ||
      cached.start !== start ||
      cached.count !== node.lineCount
    ) {
      const before = node.editBuffer.getTextRangeByCoords(0, 0, row, 0)
      const after =
        row + 1 >= node.lineCount
          ? ''
          : node.editBuffer.getTextRangeByCoords(
              row + 1,
              0,
              node.lineCount - 1,
              0,
            )
      const request = completions(kind, before + start, after)
      let result: Completion | Promise<Completion> | undefined = request
      if (request && (request.reference || request.data)) {
        sources.current ??= completionCatalog(client, parse)
        const document = request.data
          ? ((before.slice(before.indexOf('\n') + 1) + after).split(
              /^---[ \t]*$/m,
              1,
            )[0] ?? '')
          : ''
        result = resolveCompletion(sources.current, kind, request, document)
      }
      cached = { row, count: node.lineCount, start, result }
      context.current = cached
    }
    if (cached.result instanceof Promise) {
      set(undefined)
      const pending = cached
      void cached.result.then(
        (result) => {
          pending.result = result
          display(result)
        },
        () => {
          if (ticket === epoch.current) close()
        },
      )
    } else display(cached.result)
    function display(result: Completion | undefined) {
      if (
        ticket !== epoch.current ||
        !node?.focused ||
        node.isDestroyed ||
        node.cursorOffset !== offset
      )
        return
      if (!result) return close()
      const options = ranked(result.options, prefix)
      if (!options.length || (!manual && options[0] === prefix)) return close()
      set({
        ...result,
        prefix,
        options,
        index: 0,
        ...popupPosition(node),
      })
    }
  }
  function reposition() {
    const node = editor.current
    if (!node?.focused || node.isDestroyed) return
    const position = popupPosition(node)
    set((previous) => {
      if (!previous) return previous
      return previous.x === position.x && previous.y === position.y
        ? previous
        : { ...previous, ...position }
    })
  }
  function accept(value: string) {
    const node = editor.current
    if (!node || !list) return
    cancel()
    const { row, col } = node.logicalCursor
    const after = node.editBuffer.getTextRangeByCoords(row, col, row + 1, 0)
    const suffix = after.match(completionWord.suffix)?.[0] ?? ''
    const start = col - list.prefix.length
    if (
      start < 0 ||
      node.editBuffer.getTextRangeByCoords(row, start, row, col) !== list.prefix
    )
      return
    const end =
      value.endsWith(':') && after.slice(suffix.length).startsWith(':')
        ? value.slice(0, -1)
        : value
    if (start !== col || suffix) {
      node.deleteRange(row, start, row, col + suffix.length)
      node.setCursor(row, start)
    }
    node.insertText(end + (end.endsWith(':') ? ' ' : ''))
  }
  function select(index: number) {
    set((prev) => (prev && prev.index !== index ? { ...prev, index } : prev))
  }
  function choose() {
    const item = list?.options[list.index]
    if (item) accept(item)
  }
  const bindings = list
    ? [
        {
          shortcut: treeNavigation.up,
          run: () =>
            select(
              (list.index + list.options.length - 1) % list.options.length,
            ),
        },
        {
          shortcut: treeNavigation.down,
          run: () => select((list.index + 1) % list.options.length),
        },
      ]
    : []
  return {
    list,
    choose,
    show,
    close,
    cancel,
    keyDown,
    reposition,
    select,
    accept,
    bindings,
  }
}
