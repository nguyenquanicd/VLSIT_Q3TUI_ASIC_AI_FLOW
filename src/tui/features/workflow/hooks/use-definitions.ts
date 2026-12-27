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
import {
  type DiagramData,
  dependencyDiagram,
  type Target,
  targetId,
} from '../utils/dependency-diagram'
import {
  attachNewDraft,
  definitionWrites,
  editorDrafts,
  newDocuments,
} from '../utils/editor-drafts'

type CatalogItem = DefinitionSummary & { deletedOnDisk?: true }

function onDisk(item: CatalogItem) {
  return !item.deletedOnDisk && !('revision' in item && item.revision === '')
}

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
  const [revision, setRevision] = useState(0)
  const readVersion = useRef(0)
  const [kind, setKind] = useState<DefinitionKind>(initial?.kind ?? 'flow')
  const destination = useRef(initial)
  const opened = useRef<DefinitionDocument>(undefined)
  const navigation = useRef(0)
  const invalidate = useCallback(() => {
    navigation.current++
    setRevision(++readVersion.current)
  }, [])
  useEffect(
    () =>
      client.subscribe((event) => {
        if (
          event.type === 'project.changed' &&
          event.areas.includes('workflow')
        )
          invalidate()
      }),
    [client, invalidate],
  )
  const [items, setItems] = useState<CatalogItem[]>([])
  const latestItems = useRef(items)
  latestItems.current = items
  const [selected, select] = useState<DefinitionSummary>()
  const selectedRow = items.find((item) =>
    isDeepStrictEqual(item.key, selected?.key),
  )
  const listed = !!selectedRow && onDisk(selectedRow)
  const missing = !!selectedRow?.deletedOnDisk
  const previous = useRef(selected)
  previous.current = selected
  const [loaded, setDocument] = useState<{
    client: ProjectClient
    doc: DefinitionDocument
    revision: number
    deleted?: true
  }>()
  const document =
    loaded?.client === client &&
    isDeepStrictEqual(loaded.doc.key, selected?.key) &&
    selected?.key.kind === kind
      ? loaded.doc
      : undefined
  const documentCurrent = !!document && loaded?.revision === revision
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
  const [diagramSelection, setDiagramSelection] = useState<{
    path: string
    id: string
  }>()
  const visiblePreview =
    previewBasis?.client === client &&
    document &&
    previewBasis.document?.path === document.path &&
    isDeepStrictEqual(previewBasis.document.key, document.key)
      ? preview
      : undefined
  const diagram = useMemo(
    () =>
      visiblePreview?.resolved && dependencyDiagram(visiblePreview.resolved),
    [visiblePreview?.resolved],
  )
  const currentSaveErrors =
    saveErrors?.document === document && saveErrors?.revision === revision
      ? saveErrors
      : undefined
  const target =
    diagramSelection && diagramSelection.path === document?.path
      ? diagram?.targets?.find((item) => targetId(item) === diagramSelection.id)
      : undefined
  useLayoutEffect(() => {
    if (diagramSelection && previewBasis === basis && !target)
      setDiagramSelection(undefined)
  }, [diagramSelection, previewBasis, basis, target])
  const node = target?.node
  const [stageDetails, setStageDetails] = useState<{
    client: ProjectClient
    doc: DefinitionDocument
  }>()
  const stage = node && 'steps' in node ? node : undefined
  const stageFile =
    stageDetails?.client === client &&
    isDeepStrictEqual(stageDetails.doc.key, stage?.definition)
      ? stageDetails.doc
      : undefined
  const stageRevision = previewBasis?.revision
  useEffect(() => {
    if (!stage) return
    let active = true
    const live = () => active && stageRevision === readVersion.current
    void client.workflow.getDefinition(stage.definition).then(
      (doc) => {
        if (live()) setStageDetails({ client, doc })
      },
      () => {
        if (live()) setStageDetails(undefined)
      },
    )
    return () => {
      active = false
    }
  }, [client, stage, stageRevision])
  const [listError, setListError] = useState('')
  const [documentError, setDocumentError] = useState('')
  const [loading, setLoading] = useState(true)
  useEffect(() => {
    let active = true
    setLoading(true)
    const request = navigation.current
    const live = () => active && revision === readVersion.current
    const retained =
      previous.current?.key.kind === kind ? previous.current : undefined
    if (!retained) {
      setItems([])
      select(undefined)
    }
    setListError('')
    async function load() {
      try {
        const [list, snapshot] = await Promise.all([
          client.workflow.listDefinitions(kind),
          kind === 'flow' && !retained && !destination.current
            ? client.getSnapshot()
            : undefined,
        ])
        if (!live()) return
        const current = retained?.key ?? snapshot?.selectedFlow?.flow.key
        const rows: CatalogItem[] = [...list]
        for (const draft of editorDrafts(client).values()) {
          const file = draft.newFile ?? draft.baseFile
          if (
            !file ||
            file.key.kind !== kind ||
            list.some(({ key }) => isDeepStrictEqual(key, file.key))
          )
            continue
          if (draft.newFile) rows.push(draft.newFile)
          else {
            // A successful list is the authority for absence. Remember that
            // it was observed even if a writer recreates identical contents.
            draft.deleted = true
            rows.push({ ...file, deletedOnDisk: true })
          }
        }
        setItems(rows)
        if (navigation.current !== request) return
        const requested = destination.current
        destination.current = undefined
        if (requested?.kind === kind) {
          const match = rows.find(({ key }) =>
            isDeepStrictEqual(key, requested),
          )
          if (!match)
            setListError('The reported definition is no longer available.')
          select(match)
          return
        }
        const match = rows.find(
          ({ key }) =>
            key.id === current?.id &&
            key.source.kind === current.source.kind &&
            (key.source.kind !== 'site' ||
              (current.source.kind === 'site' &&
                key.source.siteId === current.source.siteId)),
        )
        if (match && retained) return
        select(match ?? rows[0])
      } catch (e) {
        if (live() && navigation.current === request) setListError(String(e))
      } finally {
        if (live()) setLoading(false)
      }
    }
    void load()
    return () => {
      active = false
    }
  }, [client, kind, revision])
  useLayoutEffect(() => {
    setDocumentError('')
    if (!selected || selected.key.kind !== kind) return
    let active = true
    const live = () => active && readVersion.current === revision
    function show(doc: DefinitionDocument, deleted?: true) {
      setDocument((old) =>
        old?.client === client &&
        old.deleted === deleted &&
        isDeepStrictEqual(old.doc, doc)
          ? old.revision === revision
            ? old
            : { ...old, revision }
          : { client, doc, revision, deleted },
      )
    }
    const current = editorDrafts(client)
    const recovery = Array.from(current.values()).find(
      (draft) => draft.deleted && isDeepStrictEqual(draft.key, selected.key),
    )
    const file = opened.current
    opened.current = undefined
    if (
      file &&
      isDeepStrictEqual(file.key, selected.key) &&
      !missing &&
      (file.revision || !listed)
    ) {
      setDrafts(Array.from(current.values()))
      show(file)
      return
    }
    if (missing && recovery?.baseFile) {
      setDrafts(Array.from(current.values()))
      show({ ...recovery.baseFile, revision: '' }, true)
      return
    }
    const local = newDocuments(client).find((doc) =>
      isDeepStrictEqual(doc.key, selected.key),
    )
    if (local && !listed) {
      setDrafts(Array.from(current.values()))
      show(local)
      return
    }
    const key = selected.key
    async function load() {
      try {
        let doc = await client.workflow.getDefinition(key)
        if (!live()) return
        const draftPath = local?.path ?? recovery?.baseFile?.path
        if (draftPath) {
          // This can be our own create echo. Wait for its response before
          // treating the returned disk file as a competing create.
          const pending = definitionWrites(current).get(draftPath)
          if (pending) {
            await pending.settled
            if (!live()) return
            doc = await client.workflow.getDefinition(key)
            if (!live()) return
          }
          if (local) attachNewDraft(current, local, doc)
        }
        setDrafts(Array.from(current.values()))
        show(doc)
      } catch (e) {
        if (live()) setDocumentError(String(e))
      }
    }
    void load()
    return () => {
      active = false
    }
  }, [client, selected, kind, revision, listed, missing])
  useEffect(() => {
    if (!document || !documentCurrent) return
    let active = true
    const live = () => active && readVersion.current === revision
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
        if (!live()) return
        setPreview(result)
        setPreviewBasis(basis)
      },
      (e) => {
        if (live()) {
          setPreview(undefined)
          setPreviewBasis(basis)
          setPreviewFailure({ basis, message: String(e) })
        }
      },
    )
    return () => {
      active = false
    }
  }, [client, document, documentCurrent, basis, revision])
  function changed() {
    setSaveErrors(undefined)
    setDrafts(Array.from(editorDrafts(client).values()))
  }
  function saved(next: DefinitionDocument, previousPath: string) {
    const canApply = revision === readVersion.current
    invalidate()
    if (canApply) {
      // A workflow notification received while the operation was pending may
      // already represent a later write. In that case trust the fresh read.
      const version = readVersion.current
      setDocument((current) =>
        current?.client === client && current.doc.path === previousPath
          ? { client, doc: next, revision: version }
          : current,
      )
      setItems((list) =>
        list.map((item) =>
          isDeepStrictEqual(item.key, next.key) ? next : item,
        ),
      )
    }
    changed()
  }
  function drop(file: DefinitionDocument, draftOnly: boolean) {
    invalidate()
    editorDrafts(client).delete(file.path)
    const keep = (item: CatalogItem) =>
      !isDeepStrictEqual(item.key, file.key) || (draftOnly && onDisk(item))
    setItems((list) => list.filter(keep))
    if (isDeepStrictEqual(previous.current?.key, file.key))
      select(
        latestItems.current.find(
          (item) => !isDeepStrictEqual(item.key, file.key),
        ),
      )
    changed()
  }
  return {
    ...registry,
    sites: registry.sites ?? [],
    added(file: DefinitionDocument) {
      invalidate()
      setItems((list) => {
        const match = (item: DefinitionSummary) =>
          isDeepStrictEqual(item.key, file.key)
        if (!list.some(match)) return [...list, file]
        return file.revision
          ? list.map((item) => (match(item) ? file : item))
          : list
      })
      select(file)
    },
    removed(file: DefinitionDocument) {
      drop(file, false)
    },
    discard(file: DefinitionDocument) {
      drop(file, true)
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
      setDiagramSelection(undefined)
      setKind(next)
    },
    items,
    selected: selectedRow ?? selected,
    select(item: DefinitionSummary | undefined) {
      if (isDeepStrictEqual(item?.key, selected?.key)) return
      navigation.current++
      setDiagramSelection(undefined)
      select(item)
    },
    openDefinition(file: DefinitionDocument) {
      if (!isDeepStrictEqual(file.key, selected?.key))
        setDiagramSelection(undefined)
      opened.current = file
      navigation.current++
      setKind(file.key.kind)
      select(file)
    },
    document,
    deletedOnDisk: !!document && loaded?.deleted === true,
    attachingDraft: !!document && !document.revision && listed,
    error: documentError || listError,
    loading,
    preview: visiblePreview,
    previewError: previewFailure?.basis === basis ? previewFailure.message : '',
    stageFile,
    diagram,
    target,
    selectTarget(target: Target) {
      if (document)
        setDiagramSelection({ path: document.path, id: targetId(target) })
    },
  }
}
