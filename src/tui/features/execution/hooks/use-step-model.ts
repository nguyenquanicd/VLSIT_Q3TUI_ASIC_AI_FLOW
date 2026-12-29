import { useLayoutEffect, useMemo, useState } from 'react'
import { useProject } from '@tui/features/project/lib/client'
import type { FlowKey } from '../../../../api/common'
import { ApiError } from '../../../../api/error'
import type {
  StepModelSelection,
  StepModelState,
  StepModelTarget,
} from '../../../../api/execution'

type ReloadStepModel = (preserveFocus?: boolean) => Promise<void>

export function sameStepSelection(
  a: StepModelSelection | null,
  b: StepModelSelection | null,
) {
  return a?.model === b?.model && a?.variant === b?.variant
}

function flowScope(flow?: FlowKey) {
  return flow
    ? JSON.stringify([
        flow.id,
        flow.source.kind,
        flow.source.kind === 'site' ? flow.source.siteId : null,
      ])
    : undefined
}

export function useStepModel(
  executionId: string | undefined,
  stepId: StepModelTarget['stepId'],
  flow: FlowKey,
  readOnly: boolean,
) {
  const client = useProject()
  const scope = flowScope(flow)
  const owner = useMemo(
    () => ({
      client,
      readOnly,
      scope,
      target: executionId ? { executionId, stepId } : undefined,
      current: undefined as StepModelState | undefined,
      reload: undefined as ReloadStepModel | undefined,
      saving: false,
      catalog: 0,
    }),
    [client, executionId, stepId, scope, readOnly],
  )
  const [read, setRead] = useState<{
    owner: typeof owner
    value?: StepModelState
    pending: boolean
    preserveFocus?: boolean
    error?: string
  }>()
  const [catalog, setCatalog] = useState(0)
  const [write, setWrite] = useState<{ owner: typeof owner; error: string }>()
  const [saving, setSaving] = useState<typeof owner>()
  const view = read?.owner === owner ? read : undefined
  const value = view?.value
  const model = value?.selection?.model ?? value?.capturedModel
  const editable = !!value?.editable && !owner.readOnly
  const [levels, setLevels] = useState<{
    owner: typeof owner
    model: string
    catalog: number
    version: number
    variants?: string[]
  }>()
  const reasoning =
    editable &&
    levels?.owner === owner &&
    levels.model === model &&
    levels.catalog === catalog
      ? levels
      : undefined

  useLayoutEffect(() => {
    const { client, target } = owner
    if (!target) return
    let request: AbortController | undefined
    let ended = false
    let online = client.connectionState === 'connected'
    let checkScope = false

    function invalidate(error?: string, preserveFocus = false) {
      request?.abort()
      owner.current = undefined
      setRead((previous) => ({
        owner,
        value: previous?.owner === owner ? previous.value : undefined,
        pending: !error,
        preserveFocus,
        error,
      }))
    }

    const load = async (preserveFocus = false) => {
      if (ended || !online) return
      invalidate(undefined, preserveFocus && !checkScope)
      const controller = new AbortController()
      request = controller
      const { signal } = controller
      try {
        // The tree and picker refresh independently. Do not re-enable the
        // old flow while the tree is still resolving a flow change.
        if (checkScope) {
          const snapshot = await client.getSnapshot({ signal })
          if (signal.aborted) return
          if (flowScope(snapshot.selectedFlow?.flow.key) !== owner.scope) {
            invalidate('STEP is no longer in the selected flow.')
            return
          }
          checkScope = false
        }
        const next = await client.execution.getStepModel(target, { signal })
        if (signal.aborted) return
        if (
          next.executionId !== target.executionId ||
          next.stepId !== target.stepId
        )
          throw Error('Unexpected model selection target')
        owner.current = next
        setRead({ owner, value: next, pending: false })
      } catch {
        if (!signal.aborted) invalidate('Unable to load step model selection.')
      }
    }

    function invalidateCatalog() {
      owner.catalog++
      setCatalog((version) => version + 1)
    }

    owner.reload = load
    if (online) void load()
    else invalidate('Step model selection unavailable while disconnected.')
    const stop = client.subscribe((event) => {
      if (event.type === 'session.ended') {
        ended = true
        invalidateCatalog()
        invalidate('Project session ended.')
      } else if (event.type === 'connection.changed') {
        online = event.state === 'connected'
        invalidateCatalog()
        if (online) {
          checkScope = true
          void load()
        } else
          invalidate('Step model selection unavailable while disconnected.')
      } else if (event.type === 'project.changed') {
        const scopeChanged =
          event.areas.includes('project') || event.areas.includes('workflow')
        if (scopeChanged) checkScope = true
        if (
          event.areas.includes('settings') ||
          event.areas.includes('connections')
        )
          invalidateCatalog()
        if (scopeChanged || event.areas.includes('settings')) {
          void load()
        } else if (event.areas.includes('execution')) {
          // Progress and selection updates share one invalidation. Keep the
          // existing tab stops, but clear the prior value's write authority.
          void load(true)
        }
      }
    })
    return () => {
      request?.abort()
      owner.current = undefined
      owner.reload = undefined
      stop()
    }
  }, [owner])

  const readError = view?.error
  useLayoutEffect(() => {
    const { target } = owner
    if (!editable || !model || !target || readError) return
    const controller = new AbortController()
    const { signal } = controller
    const version = owner.catalog
    const complete = (variants?: string[]) => {
      if (!signal.aborted && version === owner.catalog)
        setLevels({ owner, model, catalog, version, variants })
    }
    void client.execution
      .getStepModelVariants({ ...target, model }, { signal })
      .then(complete, () => complete())
    return () => controller.abort()
  }, [client, owner, editable, model, catalog, readError])

  function canEdit(base: StepModelState) {
    return (
      editable &&
      owner.current === base &&
      !owner.saving &&
      client.connectionState === 'connected'
    )
  }

  async function save(
    base: StepModelState,
    selection: StepModelSelection | null,
  ) {
    const { target, reload } = owner
    if (!target || !reload || !canEdit(base)) return
    const active = () => owner.reload === reload
    if (sameStepSelection(base.selection, selection)) return
    if (
      selection?.variant != null &&
      (!reasoning?.variants?.includes(selection.variant) ||
        selection.model !== model ||
        owner.catalog !== reasoning.version)
    )
      return
    owner.saving = true
    setSaving(owner)
    setWrite(undefined)
    try {
      await client.execution.setStepModel({
        ...target,
        selection,
        expected: base.selection,
      })
    } catch (error) {
      if (active())
        setWrite({
          owner,
          error:
            error instanceof ApiError && error.code === 'CONFLICT'
              ? 'Step model selection changed. Review the current values and try again.'
              : error instanceof Error
                ? error.message
                : 'Unable to save step model selection.',
        })
    } finally {
      if (active()) {
        await reload()
        if (active()) setSaving(undefined)
      }
      owner.saving = false
    }
  }

  return {
    value,
    model,
    editable,
    ready: editable && !view?.pending && !readError && saving !== owner,
    preserveFocus: !!view?.preserveFocus && saving !== owner,
    pending: !!executionId && (!view || view.pending),
    saving: saving === owner,
    readError,
    writeError: write?.owner === owner ? write.error : undefined,
    variants: reasoning?.variants,
    variantsFailed: !!reasoning && !reasoning.variants,
    canEdit,
    save,
    reload: () => owner.reload?.(),
  }
}
