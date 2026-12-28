import type { TextareaRenderable } from '@opentui/core'
import { useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import { useProject } from '@tui/features/project/lib/client'
import {
  createEditorWrapPreference,
  useProjectSwitch,
} from '@tui/features/project/lib/project-switch'
import type { ProjectClient } from '../../../../api/client'

const fixtures = new WeakMap<
  ProjectClient,
  ReturnType<typeof createEditorWrapPreference>
>()

export function useEditorWrap() {
  const owner = useProjectSwitch()
  const client = useProject()
  let preference = owner?.editorWrap ?? fixtures.get(client)
  if (!preference) {
    preference = createEditorWrapPreference()
    fixtures.set(client, preference)
  }
  const state = useSyncExternalStore(preference.subscribe, preference.get)
  return { ...state, activate: preference.activate }
}

export function revealWrapCursor(node: TextareaRenderable) {
  const view = node.editorView
  const { offsetX, offsetY, width, height } = view.getViewport()
  if (!width || !height) return
  const caret = node.visualCursor
  const adjust = (offset: number, position: number, size: number) =>
    Math.max(
      0,
      offset + Math.min(0, position) + Math.max(0, position - size + 1),
    )
  const x =
    node.wrapMode === 'none' ? adjust(offsetX, caret.visualCol, width) : 0
  const maxY = Math.max(0, view.getTotalVirtualLineCount() - height)
  const y = Math.min(maxY, adjust(offsetY, caret.visualRow, height))
  if (x !== offsetX || y !== offsetY) {
    view.setViewport(x, y, width, height, false)
    node.requestRender()
  }
}

export function useWrapLayout(
  getEditor: () => TextareaRenderable | null,
  enabled: boolean,
  ready = true,
) {
  const geometry = useRef('')
  useLayoutEffect(() => {
    const node = ready ? getEditor() : null
    if (!node) return
    const mode = enabled ? 'char' : 'none'
    if (node.wrapMode !== mode) {
      node.wrapMode = mode
      revealWrapCursor(node)
    }
  }, [getEditor, enabled, ready])
  // Use the laid-out viewport, including split-panel changes. Do not follow
  // the cursor during ordinary wheel scrolling.
  return () => {
    const node = getEditor()
    if (!node) return
    const key = `${node.width}:${node.height}`
    if (geometry.current === key) return
    geometry.current = key
    queueMicrotask(() => {
      if (!node.isDestroyed) revealWrapCursor(node)
    })
  }
}
