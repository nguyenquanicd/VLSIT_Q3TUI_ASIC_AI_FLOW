import type { Renderable } from '@opentui/core'
import { memo, type RefObject, useEffect, useMemo, useState } from 'react'
import { Button } from '@tui/components/ui/button'
import {
  ScrollArea,
  type ScrollAreaHandle,
} from '@tui/components/ui/scroll-area'
import { useProject } from '@tui/features/project/lib/client'
import { useTheme } from '@tui/lib/ui/theme/use-theme'
import type { OutputView as View } from '../../../../api/artifacts'
import type { StepRunId } from '../../../../api/common'
import type { RenderedSection } from '../hooks/use-feedback'
import type { ViewerReview } from '../hooks/use-output-review'
import type { OutputGroup } from '../hooks/use-step-inspect'
import { CodeViewer } from './code-viewer'
import { MarkdownViewer } from './markdown-viewer'
import { TableViewer } from './table-viewer'

type Sections = Extract<View, { kind: 'sections' }>['sections']['items']
type Rows = Extract<View, { kind: 'table' }>['rows']['items']

export const OutputView = memo(function OutputView({
  group,
  file,
  stepRunId,
  focusContent,
  inspectRef,
  width,
  review,
  scrollTo,
  bindSection,
}: {
  width: number
  inspectRef: RefObject<ScrollAreaHandle | null>
  review: ViewerReview
  scrollTo: (top: number) => void
  group: OutputGroup
  file: OutputGroup['files'][number]
  stepRunId: StepRunId
  focusContent: () => void
  bindSection: (node: Renderable, section: RenderedSection) => void
}) {
  const client = useProject()
  const theme = useTheme()
  const markdown =
    group.kind === 'sections' ||
    (group.kind === 'document' && /\.(md|markdown|mdown)$/i.test(file.path))
  const [binary, setBinary] = useState(file.binary)
  const [text, setText] = useState('')
  const [sections, setSections] = useState<Sections>([])
  const [rows, setRows] = useState<Rows>([])
  const [columns, setColumns] = useState<string[]>([])
  const [cursor, setCursor] = useState<string>()
  const [next, setNext] = useState<string>()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(false)
  useEffect(() => {
    let active = true
    async function load() {
      const request = { ...group.ref, path: file.path, cursor }
      if (file.binary) return
      if (markdown) {
        const parts: string[] = []
        const entries: Sections = []
        let position: string | undefined
        do {
          const pageRequest = { ...request, cursor: position }
          if (group.kind === 'sections') {
            const view = await client.artifacts.getOutputView({
              ...pageRequest,
              stepRunId,
            })
            if (view.kind !== 'sections')
              throw Error('Expected Markdown sections')
            entries.push(...view.sections.items)
            position = view.sections.nextCursor
          } else {
            const page = await client.artifacts.getFileContent(pageRequest)
            if (page.encoding === 'base64') {
              if (active) setBinary(true)
              return
            }
            parts.push(page.content)
            position = page.nextCursor
          }
        } while (active && position)
        if (active) {
          setSections(entries)
          setText(parts.join(''))
        }
        return
      }
      if (group.kind === 'document' || group.kind === 'files') {
        const page = await client.artifacts.getFileContent(request)
        if (!active) return
        if (page.encoding === 'base64') {
          setBinary(true)
          return
        }
        setText((previous) => previous + page.content)
        setNext(page.nextCursor)
        return
      }
      const view = await client.artifacts.getOutputView({
        ...request,
        stepRunId,
      })
      if (!active) return
      if (view.kind === 'table') {
        setColumns(view.columns)
        setRows((previous) => [...previous, ...view.rows.items])
        setNext(view.rows.nextCursor)
      } else setError(true)
    }
    void load()
      .catch(() => {
        if (active) setError(true)
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [client, file, group, stepRunId, cursor, markdown])

  const pending = review.pendingOnly
  const visibleRows = useMemo(
    () =>
      pending
        ? rows.filter((row) => review.items.get(row.id)?.confirmedAt === null)
        : rows,
    [rows, pending, review.items],
  )
  const selected = review.selected?.id
  useEffect(() => {
    if (
      !loading &&
      !error &&
      next &&
      ((selected && !rows.some((r) => r.id === selected)) ||
        (pending && !visibleRows.length))
    ) {
      setLoading(true)
      setCursor(next)
    }
  }, [selected, rows, next, loading, error, pending, visibleRows.length])
  if (markdown && !binary && !error && (sections.length || text))
    return (
      <MarkdownViewer
        source={text}
        width={width}
        sections={sections}
        review={review}
        inspectRef={inspectRef}
        bindSection={
          group.kind === 'sections'
            ? (node, section) =>
                bindSection(node, {
                  target: {
                    kind: 'output',
                    artifactId: group.ref.artifactId,
                    artifactRevision: group.ref.revision,
                    path: file.path,
                    item: {
                      itemId: section.id,
                      itemRevision: section.revision,
                    },
                  },
                  label: section.title,
                })
            : undefined
        }
      />
    )
  return (
    <ScrollArea
      ref={inspectRef}
      label="Outputs"
      focusRing={false}
      flexGrow={1}
      orientation={
        group.kind === 'files' || group.kind === 'table' ? 'both' : 'vertical'
      }
    >
      <box gap={1} flexShrink={0}>
        {binary ? (
          <text>Binary file.</text>
        ) : text && group.kind === 'files' ? (
          <CodeViewer path={file.path} source={text} />
        ) : text ? (
          <text id="output-document" selectable content={text} />
        ) : null}
        {columns.length > 0 && (
          <TableViewer
            columns={columns}
            rows={visibleRows}
            review={review}
            scrollTo={scrollTo}
          />
        )}
        {pending &&
          !loading &&
          !next &&
          !visibleRows.length &&
          !markdown &&
          !text && <text>No pending items in this file.</text>}
        {loading ? (
          <text fg={theme.mutedForeground}>Loading…</text>
        ) : error ? (
          <text fg={theme.destructive}>Unable to load output.</text>
        ) : next ? (
          <Button
            onPress={() => {
              focusContent()
              setLoading(true)
              setCursor(next)
            }}
          >
            Load more
          </Button>
        ) : !binary && !text && !sections.length && !rows.length ? (
          <text fg={theme.mutedForeground}>No output data.</text>
        ) : null}
      </box>
    </ScrollArea>
  )
})
