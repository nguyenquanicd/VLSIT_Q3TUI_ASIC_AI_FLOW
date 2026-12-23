import { isDeepStrictEqual } from 'node:util'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { useProject } from '@tui/features/project/lib/client'
import type { ProjectClient } from '../../../../api/client'
import type {
  DefinitionDocument,
  DefinitionDraft,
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
  const opened = useRef<DefinitionDocument>(undefined)
  const navigation = useRef(0)
  useLayoutEffect(() => {
    // A new dependency catalog also supersedes an in-flight diagnostic jump.
    if (revision) navigation.current++
  }, [revision])
  const mutation = useRef(0)
  const lastRegistry = useRef(revision)
  const [items, setItems] = useState<DefinitionSummary[]>([])
  const latestItems = useRef(items)
  latestItems.current = items
  const [selected, select] = useState<DefinitionSummary>()
  const previous = useRef(selected)
  previous.current = selected
  const [document, setDocument] = useState<DefinitionDocument>()
  const [preview, setPreview] = useState<DefinitionPreview<DiagramData>>()
  const [drafts, setDrafts] = useState(() =>
    Array.from(editorDrafts(client).values()),
  )
  const basis = useMemo(
    () => ({
      client,
      document,
      revision,
      overlays:
        client.info.access === 'read_only'
          ? []
          : drafts.map(({ key, content }) => ({ key, content })),
    }),
    [client, document, drafts, revision],
  )
  const [previewBasis, setPreviewBasis] = useState<typeof basis>()
  const [saveErrors, setSaveErrors] = useState<{
    document: DefinitionDocument
    revision: typeof revision
    diagnostics: Diagnostic[]
    overlays: DefinitionDraft[]
  }>()
  const [previewFailure, setPreviewFailure] = useState<{
    basis: typeof basis
    message: string
  }>()
  const [diagramTarget, selectTarget] = useState<Target>()
  const previewCurrent =
    previewBasis?.revision === revision &&
    previewBasis?.document === document &&
    previewBasis?.client === client
  const currentSaveErrors =
    saveErrors?.document === document && saveErrors?.revision === revision
      ? saveErrors
      : undefined
  const target = previewCurrent ? diagramTarget : undefined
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
    const request = navigation.current
    const listVersion = mutation.current
    const refresh = revision !== lastRegistry.current
    lastRegistry.current = revision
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
        if (!active || listVersion !== mutation.current) return
        const current = retained?.key ?? snapshot?.selectedFlow?.flow.key
        list.push(
          ...newDocuments(client).filter((doc) => doc.key.kind === kind),
        )
        setItems(list)
        if (navigation.current !== request) return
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
        const match = list.find(
          ({ key }) =>
            key.id === current?.id &&
            key.source.kind === current.source.kind &&
            (key.source.kind !== 'site' ||
              (current.source.kind === 'site' &&
                key.source.siteId === current.source.siteId)),
        )
        if (match && retained && !(refresh && match.key.source.kind === 'site'))
          return
        select(match ?? list[0])
      } catch (e) {
        if (active && navigation.current === request) setError(String(e))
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
    setPreviewFailure(undefined)
    selectTarget(undefined)
    if (!selected) return
    let active = true
    setError('')
    setSaveErrors(undefined)
    const file = opened.current
    opened.current = undefined
    if (file && isDeepStrictEqual(file.key, selected.key)) {
      setDrafts(Array.from(editorDrafts(client).values()))
      setDocument(file)
      return
    }
    const local = newDocuments(client).find((doc) =>
      isDeepStrictEqual(doc.key, selected.key),
    )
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
    const { overlays } = basis
    const request =
      key.kind === 'flow'
        ? client.workflow.previewFlow({ flow: key, drafts: overlays })
        : key.kind === 'stage'
          ? client.workflow.previewStage({ stage: key, drafts: overlays })
          : client.workflow.previewStep({ step: key, drafts: overlays })
    setPreviewFailure(undefined)
    void request.then(
      (result) => {
        if (!active) return
        selectTarget(undefined)
        setPreview(result)
        setPreviewBasis(basis)
      },
      (e) => {
        if (active) {
          setPreview(undefined)
          selectTarget(undefined)
          setPreviewFailure({ basis, message: String(e) })
        }
      },
    )
    return () => {
      active = false
    }
  }, [client, document, basis])
  function changed() {
    setSaveErrors(undefined)
    setDrafts(Array.from(editorDrafts(client).values()))
  }
  function saved(next: DefinitionDocument, previousPath: string) {
    setDocument((current) => (current?.path === previousPath ? next : current))
    setItems((list) =>
      list.map((item) =>
        isDeepStrictEqual(item.key, next.key)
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
      mutation.current++
      navigation.current++
      setItems((list) => [...list, file])
      select(file)
    },
    removed(file: DefinitionDocument) {
      mutation.current++
      editorDrafts(client).delete(file.path)
      const remaining = latestItems.current.filter(
        (item) => !isDeepStrictEqual(item.key, file.key),
      )
      setItems((list) =>
        list.filter((item) => !isDeepStrictEqual(item.key, file.key)),
      )
      if (isDeepStrictEqual(previous.current?.key, file.key)) {
        navigation.current++
        select(remaining[0])
      }
    },
    changed,
    saved,
    setSaveErrors(diagnostics: Diagnostic[], submitted: DefinitionDraft) {
      if (document)
        setSaveErrors({
          document,
          revision,
          diagnostics,
          overlays: [submitted],
        })
    },
    diagnostics:
      currentSaveErrors?.diagnostics ??
      (previewBasis === basis ? (preview?.diagnostics ?? []) : []),
    diagnosticBasis: basis,
    diagnosticOverlays: currentSaveErrors?.overlays ?? basis.overlays,
    navigation,
    readOnly:
      client.info.access === 'read_only' ||
      document?.readOnly === true ||
      document?.key.source.kind === 'site',
    kind,
    setKind(next: DefinitionKind) {
      navigation.current++
      setKind(next)
    },
    items,
    selected:
      items.find((item) => isDeepStrictEqual(item.key, selected?.key)) ??
      selected,
    select(item: DefinitionSummary | undefined) {
      navigation.current++
      select(item)
    },
    openDefinition(file: DefinitionDocument) {
      opened.current = file
      navigation.current++
      setKind(file.key.kind)
      select(file)
    },
    document,
    error,
    loading,
    preview: previewCurrent ? preview : undefined,
    previewError: previewFailure?.basis === basis ? previewFailure.message : '',
    stageFile,
    target,
    selectTarget,
  }
}
