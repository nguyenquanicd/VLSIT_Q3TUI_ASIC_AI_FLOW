import { resolve } from 'node:path'
import type { SyntaxStyle, TextareaRenderable } from '@opentui/core'
import { type RefObject, useCallback, useLayoutEffect, useRef } from 'react'
import query from '../assets/yaml/highlights.scm' with { type: 'file' }
import yaml from '../assets/yaml/tree-sitter-yaml.wasm' with { type: 'file' }
import type { HighlightRequest, Token } from '../utils/highlight.worker'
import workerPath from '../utils/highlight.worker.ts' with { type: 'file' }

function scope(name: string) {
  if (name === 'constant.builtin') return 'null'
  if (name.includes('raw')) return 'string'
  for (const group of [
    'comment',
    'heading',
    'strong',
    'italic',
    'link',
    'property',
    'string',
    'number',
    'boolean',
    'punctuation',
  ]) {
    if (name.includes(group)) return group
  }
  return 'default'
}
export function useEditorHighlights(
  editor: RefObject<TextareaRenderable | null>,
  style: SyntaxStyle,
  onIdle: (source: string) => void,
) {
  const body = useRef<number | undefined>(undefined)
  const parser = useRef<Worker | undefined>(undefined)
  const requests = useRef(new Map<number, (value: unknown) => void>())
  const sequence = useRef(0)
  const idle = useRef(onIdle)
  useLayoutEffect(() => {
    idle.current = onIdle
  })
  const state = useRef<{
    changed: (notify?: boolean) => void
    viewport: (top: number, height: number) => void
  } | null>(null)
  useLayoutEffect(() => {
    const node = editor.current
    if (!node) return
    let version = 0,
      top = 0,
      height = node.height,
      dirty = false,
      busy = false,
      pending = false,
      disposed = false
    let source: string | undefined = node.plainText
    let timer: ReturnType<typeof setTimeout>
    let worker: Worker | undefined
    const startup = setTimeout(() => {
      if (disposed) return
      worker = new Worker(
        Bun.main.includes('$bunfs')
          ? '/$bunfs/root/src/tui/features/workflow/utils/highlight.worker.js'
          : resolve(import.meta.dir, workerPath),
      )
      parser.current = worker
      worker.onmessage = receive
      send()
    }, 100)
    function send() {
      if (disposed || dirty || !worker || !height) return
      if (busy) {
        pending = true
        return
      }
      busy = true
      pending = false
      worker.postMessage({
        version,
        top,
        height,
        source,
        yaml: resolve(import.meta.dir, yaml),
        query: resolve(import.meta.dir, query),
      } satisfies HighlightRequest)
      source = undefined
    }
    function receive({
      data,
    }: {
      data:
        | { version: number; body?: number; tokens?: Token[] }
        | { parseId: number; value: unknown }
    }) {
      if (disposed || !node || node.isDestroyed) return
      if ('parseId' in data) {
        requests.current.get(data.parseId)?.(data.value)
        requests.current.delete(data.parseId)
        return
      }
      busy = false
      if (version === data.version && data.tokens) {
        body.current = data.body
        node.clearAllHighlights()
        for (const t of data.tokens) {
          const name = scope(t.scope)
          const styleId = style.getStyleId(name)
          if (styleId !== null)
            node.addHighlight(t.row, {
              start: t.start,
              end: t.end,
              styleId,
              priority: t.scope === 'property' ? 10 : 1,
            })
        }
        node.requestRender()
      }
      if (pending) send()
    }
    state.current = {
      changed(notify = true) {
        version++
        dirty = true
        clearTimeout(timer)
        if (!notify) {
          body.current = undefined
          node.clearAllHighlights()
        }
        timer = setTimeout(() => {
          if (disposed || node.isDestroyed) return
          source = node.plainText
          if (notify) idle.current(source)
          dirty = false
          send()
        }, 180)
      },
      viewport(y, h) {
        if (top === y && height === h) return
        top = y
        height = h
        version++
        send()
      },
    }
    return () => {
      disposed = true
      clearTimeout(timer)
      state.current = null
      clearTimeout(startup)
      parser.current = undefined
      for (const resolve of requests.current.values()) resolve(undefined)
      requests.current.clear()
      worker?.terminate()
    }
  }, [editor, style])
  const parse = useCallback(async (text: string): Promise<unknown> => {
    const worker = parser.current
    if (!worker || text.length < 8192) {
      try {
        return Bun.YAML.parse(text)
      } catch {
        return undefined
      }
    }
    return new Promise((resolve) => {
      const parseId = ++sequence.current
      requests.current.set(parseId, resolve)
      worker.postMessage({ parseId, text })
    })
  }, [])
  return {
    body,
    parse,
    changed: (notify?: boolean) => state.current?.changed(notify),
    viewport: (top: number, height: number) =>
      state.current?.viewport(top, height),
  }
}
