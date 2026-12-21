import { useEffect, useRef, useState } from 'react'
import { useProject } from '@tui/features/project/lib/client'
import type { LogChunk, LogRead } from '../../../../api/tools'

const limit = 200

export function useToolLog(callId: string) {
  const client = useProject()
  const [live, setLive] = useState<LogChunk>()
  const [history, setHistory] = useState<LogChunk[]>()
  const [loading, setLoading] = useState(false)
  const [failed, setFailed] = useState(false)
  const [pageFailed, setPageFailed] = useState(false)
  const retry = useRef<() => void>(() => {})

  useEffect(() => {
    let active = true
    let reading = false
    let pending = false
    let tail: LogChunk | undefined
    async function refresh() {
      pending = true
      if (reading) return
      reading = true
      try {
        while (active && pending) {
          pending = false
          const chunk = await client.tools.readLog(
            callId,
            tail ? { after: tail.next } : { tail: limit },
          )
          if (!active) return
          if (!tail) tail = chunk
          else {
            if (chunk.next === tail.next) continue
            // Drain notices that cover several bounded responses.
            pending = true
            const text = tail.text + chunk.text
            const lines = text.split('\n')
            if (lines.at(-1) === '') lines.pop()
            if (lines.length > limit * 2) {
              // Positions are opaque. Rebase the window to keep a valid older cursor.
              tail = await client.tools.readLog(callId, { tail: limit })
              if (!active) return
            } else tail = { ...tail, text, next: chunk.next }
          }
          setLive(tail)
        }
        if (active) setFailed(false)
      } catch {
        if (active) setFailed(true)
      } finally {
        reading = false
      }
    }
    retry.current = refresh
    const unsubscribe = client.subscribe((event) => {
      if (
        (event.type === 'tools.log_available' && event.toolCallId === callId) ||
        (event.type === 'connection.changed' && event.state === 'connected')
      )
        void refresh()
    })
    void refresh()
    return () => {
      active = false
      unsubscribe()
    }
  }, [client, callId])

  const pages = history ?? (live ? [live] : [])
  const previous = pages[0]?.previous
  const next = pages.at(-1)?.next
  async function readPage(read: LogRead) {
    setLoading(true)
    setPageFailed(false)
    try {
      const chunk = await client.tools.readLog(callId, read)
      // Retain the adjacent page so the viewport can stay anchored to it.
      setHistory(
        read.before !== undefined
          ? [chunk, ...pages.slice(0, 1)]
          : [...pages.slice(-1), chunk],
      )
    } catch {
      setPageFailed(true)
    } finally {
      setLoading(false)
    }
  }
  return {
    pages,
    following: !history,
    loading,
    failed,
    pageFailed,
    retry: () => retry.current(),
    older: previous ? () => readPage({ before: previous }) : undefined,
    newer:
      next && next !== live?.next ? () => readPage({ after: next }) : undefined,
    latest: () => {
      setHistory(undefined)
      setPageFailed(false)
    },
  }
}
