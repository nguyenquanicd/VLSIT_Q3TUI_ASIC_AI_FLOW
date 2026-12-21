import {
  CliRenderEvents,
  type EditBufferRenderable,
  type Renderable,
} from '@opentui/core'
import { useRenderer } from '@opentui/react'
import { useLayoutEffect, useRef } from 'react'
import { clipboard } from '../lib/clipboard'

export function useEditActions(open: boolean) {
  const renderer = useRenderer()
  const target = useRef<EditBufferRenderable | null>(null)
  useLayoutEffect(() => {
    function remember(node: Renderable | null) {
      if (!node) return
      for (
        let parent: Renderable | null = node;
        parent;
        parent = parent.parent
      ) {
        if (parent.id === 'shell-menu') return
      }
      target.current = renderer.currentFocusedEditor
    }
    remember(renderer.currentFocusedRenderable)
    renderer.on(CliRenderEvents.FOCUSED_RENDERABLE, remember)
    return () => {
      renderer.off(CliRenderEvents.FOCUSED_RENDERABLE, remember)
    }
  }, [renderer])
  const editor = target.current
  if (!open || !editor || editor.isDestroyed || !editor.focusable) return {}
  const selection = editor.getSelectedText()
  const restore = () =>
    queueMicrotask(() => {
      if (!editor.isDestroyed) editor.focus()
    })
  const copy = async (cut: boolean) => {
    restore()
    const written = await clipboard.writeText(selection)
    if (
      cut &&
      written &&
      !editor.isDestroyed &&
      editor.focused &&
      editor.getSelectedText() === selection
    )
      editor.deleteChar()
  }
  const paste = async () => {
    restore()
    const text = await clipboard.readText()
    if (text && !editor.isDestroyed && editor.focused) editor.insertText(text)
  }
  return {
    Undo: editor.editBuffer.canUndo()
      ? () => {
          editor.undo()
          restore()
        }
      : undefined,
    Redo: editor.editBuffer.canRedo()
      ? () => {
          editor.redo()
          restore()
        }
      : undefined,
    Cut: selection ? () => copy(true) : undefined,
    Copy: selection ? () => copy(false) : undefined,
    Paste: paste,
  }
}
