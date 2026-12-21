import { isDeepStrictEqual } from 'node:util'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useProject } from '@tui/features/project/lib/client'
import type { ProjectClient } from '../../../../api/client'
import type {
  DefinitionDocument,
  DefinitionKey,
  DefinitionKind,
  DefinitionPreview,
  DefinitionSummary,
  Diagnostic,
  Site,
  SiteChange,
} from '../../../../api/workflow'
import type { DiagramData, Target } from '../utils/dependency-diagram'
import { editorDrafts, newDocuments } from '../utils/editor-drafts'
export function useSites(client: ProjectClient, enabled = true) {
  const [sites, setSites] = useState<Site[]>()
  const [siteError, setError] = useState('')
  const sequence = useRef(0)
  const reload = useCallback(async () => {
    const token = ++sequence.current
    try {
      const next = await client.workflow.listSites()
      if (token !== sequence.current) return
      setSites((old) => (isDeepStrictEqual(old, next) ? old : next))
      setError('')
    } catch (e) {
      if (token === sequence.current) {
        setError(String(e))
        setSites((old) => old ?? [])
      }
    }
  }, [client])
  useEffect(() => {
    if (!enabled) return
    void reload()
    const stop = client.subscribe((event) => {
      if (event.type === 'project.changed' && event.areas.includes('workflow'))
        void reload()
    })
    return () => {
      sequence.current++
      stop()
    }
  }, [client, reload, enabled])
  async function changeSites(changes: SiteChange[]) {
    const errors: string[] = []
    for (const change of changes) {
      try {
        await client.workflow.changeSite(change)
      } catch (e) {
        errors.push(`${change.id}: ${String(e)}`)
      }
    }
    await reload()
    if (errors.length) throw new Error(errors.join('\n'))
  }
  return {
    sites,
    siteError,
    changeSites,
    observer: client.info.access === 'read_only',
    loading: !sites,
  }
}
export function useDefinitions(initial?: DefinitionKey) {
  const client = useProject()
  const registry = useSites(client)
  const revision = registry.sites
  const [kind, setKind] = useState<DefinitionKind>(initial?.kind ?? 'flow')
  const destination = useRef(initial)
  const [items, setItems] = useState<DefinitionSummary[]>([])
  const [selected, select] = useState<DefinitionSummary>()
  const previous = useRef(selected)
  previous.current = selected
  const [document, setDocument] = useState<DefinitionDocument>()
  const [preview, setPreview] = useState<DefinitionPreview<DiagramData>>()
  const [drafts, setDrafts] = useState(() =>
    Array.from(editorDrafts(client).values()),
  )
  const [saveErrors, setSaveErrors] = useState<Diagnostic[]>([])
  const [previewError, setPreviewError] = useState('')
  const [target, selectTarget] = useState<Target>()
  const node = target?.node
  const [stageFile, setStageFile] = useState<DefinitionDocument>()
  const stage = node && 'steps' in node ? node : undefined
  useEffect(() => {
    let active = true
    setStageFile(undefined)
    if (stage)
      void client.workflow.getDefinition(stage.definition).then(
        (file) => {
          if (active) setStageFile(file)
        },
        () => {
          if (active) setStageFile(undefined)
        },
      )
    return () => {
      active = false
    }
  }, [client, stage])
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  useEffect(() => {
    let active = true
    setLoading(true)
    if (!revision) return
    const retained =
      previous.current?.key.kind === kind ? previous.current : undefined
    if (!retained) {
      setItems([])
      select(undefined)
    }
    setError('')
    async function load() {
      try {
        const [list, snapshot] = await Promise.all([
          client.workflow.listDefinitions(kind),
          kind === 'flow' && !destination.current
            ? client.getSnapshot()
            : undefined,
        ])
        if (!active) return
        const current = retained?.key ?? snapshot?.selectedFlow?.flow.key
        list.push(
          ...newDocuments(client).filter((doc) => doc.key.kind === kind),
        )
        setItems(list)
        const requested = destination.current
        destination.current = undefined
        if (requested?.kind === kind) {
          const match = list.find(({ key }) =>
            isDeepStrictEqual(key, requested),
          )
          if (!match)
            setError('The reported definition is no longer available.')
          select(match)
          return
        }
        select(
          list.find(
            ({ key }) =>
              key.id === current?.id &&
              key.source.kind === current.source.kind &&
              (key.source.kind !== 'site' ||
                (current.source.kind === 'site' &&
                  key.source.siteId === current.source.siteId)),
          ) ?? list[0],
        )
      } catch (e) {
        if (active) setError(String(e))
      } finally {
        if (active) setLoading(false)
      }
    }
    void load()
    return () => {
      active = false
    }
  }, [client, kind, revision])
  useEffect(() => {
    setDocument(undefined)
    setPreview(undefined)
    setPreviewError('')
    selectTarget(undefined)
    if (!selected) return
    let active = true
    setError('')
    setSaveErrors([])
    const local = newDocuments(client).find((doc) => doc.key === selected.key)
    if (local) {
      setDrafts(Array.from(editorDrafts(client).values()))
      setDocument(local)
      return
    }
    void client.workflow.getDefinition(selected.key).then(
      (doc) => {
        if (active) {
          setDrafts(Array.from(editorDrafts(client).values()))
          setDocument(doc)
        }
      },
      (e) => {
        if (active) setError(String(e))
      },
    )
    return () => {
      active = false
    }
  }, [client, selected])
  useEffect(() => {
    if (!document) return
    let active = true
    const key = document.key
    const overlays =
      client.info.access === 'read_only'
        ? []
        : drafts.map(({ key, content }) => ({ key, content }))
    const request =
      key.kind === 'flow'
        ? client.workflow.previewFlow({ flow: key, drafts: overlays })
        : key.kind === 'stage'
          ? client.workflow.previewStage({ stage: key, drafts: overlays })
          : client.workflow.previewStep({ step: key, drafts: overlays })
    setPreviewError('')
    void request.then(
      (result) => {
        if (!active) return
        selectTarget(undefined)
        setPreview(result)
      },
      (e) => {
        if (active) setPreviewError(String(e))
      },
    )
    return () => {
      active = false
    }
  }, [client, document, drafts])
  function changed() {
    setSaveErrors([])
    setDrafts(Array.from(editorDrafts(client).values()))
  }
  function saved(next: DefinitionDocument, previousPath: string) {
    setDocument((current) => (current?.path === previousPath ? next : current))
    setItems((list) =>
      list.map((item) =>
        item.key.kind === next.key.kind &&
        item.key.id === next.key.id &&
        item.key.source.kind === next.key.source.kind
          ? { ...item, displayName: next.displayName }
          : item,
      ),
    )
    changed()
  }
  return {
    ...registry,
    sites: revision ?? [],
    added(file: DefinitionDocument) {
      setItems((list) => [...list, file])
      select(file)
    },
    removed(file: DefinitionDocument) {
      editorDrafts(client).delete(file.path)
      const remaining = items.filter((item) => item.key !== selected?.key)
      setItems(remaining)
      select(remaining[0])
    },
    changed,
    saved,
    setSaveErrors,
    diagnostics: saveErrors.length ? saveErrors : (preview?.diagnostics ?? []),
    readOnly:
      client.info.access === 'read_only' ||
      document?.readOnly === true ||
      document?.key.source.kind === 'site',
    kind,
    setKind,
    items,
    selected: items.find((item) => item.key === selected?.key) ?? selected,
    select,
    document,
    error,
    loading,
    preview,
    previewError,
    stageFile,
    target,
    selectTarget,
  }
}
